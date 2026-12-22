//! Incremental file decoding shared by the native CLI and the browser worker.
//! Keep the resampler state across packets and recognition boundaries.
use crate::audio::{self, RATE};
use audioadapter_buffers::direct::InterleavedSlice;
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
    sinc_interpolator::{ScalarInterpolator, SincInterpolator},
};
use symphonia::core::{
    audio::{Audio, GenericAudioBufferRef},
    codecs::audio::{AudioDecoder, well_known::CODEC_ID_OPUS},
    formats::{FormatReader, TrackType, probe::Hint},
    io::{MediaSource, MediaSourceStream},
};

const CHUNK: usize = 4096;

#[cfg(any(target_arch = "wasm32", test))]
pub(crate) mod timeline;

const TAPS: usize = 128;
const PHASES: usize = 128;

enum Filter {
    Interpolate {
        resampler: Box<Async<f32>>,
        skip: usize,
    },
    Decimate {
        step: usize,
        taps: Box<[wide::f32x8; TAPS / 8]>,
    },
}

struct Converter {
    filter: Filter,
    buffered: Vec<f32>,
    source_rate: u64,
    input: u64,
    output: u64,
}

impl Converter {
    fn new(rate: u32) -> Result<Self, String> {
        // For integer downsampling (notably 48 -> 16 kHz) every output
        // falls on the same phase. Rubato has no WASM SIMD backend. Keep
        // its exact filter, phase and scalar summation order in eight lanes.
        let (filter, buffered) =
            if cfg!(target_arch = "wasm32") && (rate as usize).is_multiple_of(RATE) {
                Self::integer_filter(rate as usize / RATE)
            } else {
                Self::interpolated_filter(rate)?
            };
        Ok(Self {
            filter,
            buffered,
            source_rate: rate as u64,
            input: 0,
            output: 0,
        })
    }

    fn integer_filter(step: usize) -> (Filter, Vec<f32>) {
        let window = WindowFunction::Blackman2;
        let cutoff = rubato::calculate_cutoff::<f32>(TAPS, window) * (1. / step as f32);
        let table = ScalarInterpolator::<f32>::new(TAPS, PHASES, cutoff, window);
        let phase = table.get_sincs()[0].as_chunks::<8>().0;
        let taps = Box::new(std::array::from_fn(|i| wide::f32x8::from(phase[i])));
        // Initial source index is 1 - TAPS. Advance by one stride for
        // each discarded delay sample and once for the first output.
        let delay = TAPS / (2 * step);
        let left = TAPS - 1 - (delay + 1) * step;
        (Filter::Decimate { step, taps }, vec![0.; left])
    }

    fn interpolated_filter(rate: u32) -> Result<(Filter, Vec<f32>), String> {
        let params = SincInterpolationParameters::new(TAPS, WindowFunction::Blackman2)
            .oversampling_factor(PHASES)
            .interpolation(SincInterpolationType::Linear);
        let resampler = Async::new_sinc(
            RATE as f64 / rate as f64,
            1.,
            &params,
            CHUNK,
            1,
            FixedAsync::Input,
        )
        .map_err(|e| e.to_string())?;
        let skip = resampler.output_delay();
        Ok((
            Filter::Interpolate {
                resampler: Box::new(resampler),
                skip,
            },
            Vec::new(),
        ))
    }

    fn push(&mut self, x: &[f32], dst: &mut Vec<f32>, finish: bool) -> Result<(), String> {
        self.input += x.len() as u64;
        self.buffered.extend_from_slice(x);
        let expected = (self.input * RATE as u64 + self.source_rate / 2) / self.source_rate;
        let (resampler, skip) = match &mut self.filter {
            Filter::Interpolate { resampler, skip } => (resampler, skip),
            Filter::Decimate { step, taps } => {
                let remaining = (expected - self.output) as usize;
                if finish && remaining > 0 {
                    self.buffered.resize((remaining - 1) * *step + TAPS, 0.);
                }
                let before = dst.len();
                // Independent output samples can use the same filter load.
                // Keep the 16 multiply-adds in order within every lane.
                let count = (self.buffered.len().saturating_sub(TAPS - 1))
                    .div_ceil(*step)
                    .min(remaining);
                dst.reserve(count);
                let window = |i: usize| {
                    self.buffered[i * *step..]
                        .first_chunk::<TAPS>()
                        .unwrap()
                        .as_chunks::<8>()
                        .0
                };
                for i in (0..count / 4 * 4).step_by(4) {
                    let src = [window(i), window(i + 1), window(i + 2), window(i + 3)];
                    let mut acc = [wide::f32x8::ZERO; 4];
                    for (j, &tap) in taps.iter().enumerate() {
                        for k in 0..4 {
                            acc[k] += wide::f32x8::from(src[k][j]) * tap;
                        }
                    }
                    dst.extend_from_slice(&acc.map(|v| v.to_array().into_iter().sum()));
                }
                for i in count / 4 * 4..count {
                    let mut acc = wide::f32x8::ZERO;
                    for (&block, &tap) in window(i).iter().zip(taps.iter()) {
                        acc += wide::f32x8::from(block) * tap;
                    }
                    dst.push(acc.to_array().into_iter().sum());
                }
                let n = dst.len() - before;
                self.buffered.drain(..n * *step);
                self.output += n as u64;
                return Ok(());
            }
        };
        // At EOF a partial block plus one zero block covers filter latency.
        let full = self.buffered.len() / CHUNK;
        let blocks = full + if finish { 2 } else { 0 };
        let mut used = 0;
        for _ in 0..blocks {
            if finish && self.output >= expected {
                break;
            }
            let len = (self.buffered.len() - used).min(CHUNK);
            let input = InterleavedSlice::new(&self.buffered[used..used + len], 1, len)
                .map_err(|e| e.to_string())?;
            let index = Indexing::new().partial_len(len);
            let y = resampler
                .process(&input, Some(&index))
                .map_err(|e| e.to_string())?
                .take_data();
            let start = (*skip).min(y.len());
            *skip -= start;
            let count = (y.len() - start).min(expected.saturating_sub(self.output) as usize);
            dst.extend_from_slice(&y[start..start + count]);
            self.output += count as u64;
            used += len;
        }
        self.buffered.drain(..used);
        if finish && self.output != expected {
            return Err("Incomplete resampling".into());
        }
        Ok(())
    }
}

pub struct Recording {
    boundary: audio::Boundary,
    turns: Vec<[u32; 2]>,
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track: u32,
    opus_skip: Option<usize>,
    pub duration: Option<f64>,
    rate: Option<u32>,
    converter: Option<Converter>,
    samples: Vec<f32>,
    pending: Vec<f32>,
    eof: bool,
    read: u64,
}

impl Recording {
    pub fn open(source: Box<dyn MediaSource>) -> Result<Self, String> {
        let stream = MediaSourceStream::new(source, Default::default());
        let format = symphonia::default::get_probe()
            .probe(&Hint::new(), stream, Default::default(), Default::default())
            .map_err(|e| format!("Audio format: {e}"))?;
        let track = format
            .default_track(TrackType::Audio)
            .ok_or("No audio track")?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or("Unsupported audio codec")?;
        let opus = params.codec == CODEC_ID_OPUS;
        let delay = if opus {
            track.delay.unwrap_or_default()
        } else {
            0
        };
        let decoder: Box<dyn AudioDecoder> = if opus {
            // Decode SILK/CELT directly at the rate consumed by the filter bank.
            // Avoid an intermediate 48 kHz stream and a second resampling pass.
            let mut options = params.clone();
            options.with_sample_rate(RATE as u32);
            Box::new(
                symphonia_opus::OpusDecoder::try_new(&options, &Default::default())
                    .map_err(|e| format!("Audio codec: {e}"))?,
            )
        } else {
            symphonia::default::get_codecs()
                .make_audio_decoder(params, &Default::default())
                .map_err(|e| format!("Audio codec: {e}"))?
        };
        let duration = track
            .time_base
            .zip(track.duration)
            .and_then(|(tb, d)| tb.calc_duration(d))
            .map(|d| d.as_secs_f64() - f64::from(delay) / 48_000.)
            .filter(|s| *s > 0.);
        Ok(Self {
            boundary: audio::Boundary::STANDARD,
            turns: Vec::new(),
            track: track.id,
            opus_skip: opus.then_some((delay as usize + 1) / 3),
            format,
            decoder,
            duration,
            rate: None,
            converter: None,
            samples: Vec::new(),
            pending: Vec::new(),
            eof: false,
            read: 0,
        })
    }

    /// Set the pause detector before decoding the first packet.
    pub fn with_language(mut self, language: &str) -> Self {
        self.boundary = audio::Boundary::for_language(language);
        self
    }

    fn packet(&mut self) -> Result<(), String> {
        let Some(packet) = self.format.next_packet().map_err(|e| e.to_string())? else {
            self.eof = true;
            if let Some(c) = &mut self.converter {
                c.push(&[], &mut self.pending, true)?;
            }
            return Ok(());
        };
        if packet.track_id != self.track {
            return Ok(());
        }
        let buf = self.decoder.decode(&packet).map_err(|e| e.to_string())?;
        let (rate, channels) = (buf.spec().rate(), buf.spec().channels().count());
        if !(8_000..=96_000).contains(&rate) || !(1..=2).contains(&channels) {
            return Err("Expected mono or stereo audio at 8–96 kHz".into());
        }
        if self.rate.is_none() {
            self.rate = Some(rate);
            if rate as usize != RATE {
                self.converter = Some(Converter::new(rate)?);
            }
        }
        if self.rate != Some(rate) {
            return Err("Sample rate changed mid-recording".into());
        }
        let frames = buf.frames();
        // Opus and AAC already expose planar f32. Borrow mono packets
        // directly and mix stereo planes without an interleaved copy.
        let mono = if let GenericAudioBufferRef::F32(buf) = buf {
            let left = buf.plane(0).ok_or("Missing audio channel")?;
            if channels == 1 {
                left
            } else {
                let right = buf.plane(1).ok_or("Missing audio channel")?;
                self.samples.clear();
                self.samples
                    .extend(left.iter().zip(right).map(|(a, b)| 0.5 * (a + b)));
                &self.samples
            }
        } else {
            self.samples.resize(buf.samples_interleaved(), 0.);
            buf.copy_to_slice_interleaved(&mut self.samples);
            if channels == 2 {
                for j in 0..frames {
                    self.samples[j] = 0.5 * (self.samples[2 * j] + self.samples[2 * j + 1]);
                }
            }
            &self.samples[..frames]
        };
        if !audio::finite(mono) {
            return Err("Non-finite audio samples".into());
        }
        let mono = if let Some(skip) = self.opus_skip.as_mut() {
            // Ogg Opus signals priming and trailing padding at 48 kHz.
            // symphonia-opus 0.1.3 returns the entire decoded packet.
            // The Ogg demuxer places pre-skip on the track (which can
            // span several packets) and end padding on the last packet.
            let end = (packet.trim_end.get() + 1) / 3;
            if end > frames as u64 {
                return Err("Invalid Opus padding".into());
            }
            let valid = frames - end as usize;
            let start = valid.min(*skip);
            *skip -= start;
            &mono[start..valid]
        } else {
            mono
        };
        match &mut self.converter {
            Some(c) => c.push(mono, &mut self.pending, false)?,
            None => self.pending.extend_from_slice(mono),
        }
        Ok(())
    }

    // Use a fresh demuxer for a local word check. Seek before the interval
    // to prime the codec and resampler, then trim on the 16 kHz clock.
    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn excerpt(mut self, start: f64, end: f64) -> Result<Vec<f32>, String> {
        use symphonia::core::{
            formats::{SeekMode, SeekTo},
            units::Time,
        };
        if !start.is_finite()
            || !end.is_finite()
            || start < 0.
            || end <= start
            || ((end - start) * RATE as f64).round() > self.boundary.limit as f64
        {
            return Err("Invalid review interval".into());
        }
        let rate = RATE as f64;
        let mut skip = (start * rate).round() as usize;
        if start > 1. {
            let track = self
                .format
                .tracks()
                .iter()
                .find(|t| t.id == self.track)
                .ok_or("Missing audio track")?;
            let tb = track.time_base.ok_or("Missing time base")?;
            let origin = tb
                .calc_time(track.start_ts)
                .ok_or("Invalid audio start")?
                .as_secs_f64();
            let time = Time::try_from_secs_f64(origin + start - 0.5).ok_or("Invalid seek time")?;
            let pos = self
                .format
                .seek(
                    SeekMode::Coarse,
                    SeekTo::Time {
                        time,
                        track_id: Some(self.track),
                    },
                )
                .map_err(|e| e.to_string())?;
            let actual = tb
                .calc_time(pos.actual_ts)
                .ok_or("Invalid audio timestamp")?
                .as_secs_f64()
                - origin;
            if !(0.0..=2.).contains(&(start - actual)) {
                return Err("No nearby audio seek point".into());
            }
            skip = ((start - actual) * rate).round() as usize;
        }
        let n = ((end - start) * rate).round() as usize;
        while !self.eof && self.pending.len() < skip + n {
            self.packet()?;
        }
        if self.pending.len() < skip + audio::MIN_SAMPLES || n < audio::MIN_SAMPLES {
            return Err("Insufficient audio for review".into());
        }
        self.pending.truncate(skip + n);
        self.pending.drain(..skip);
        Ok(self.pending)
    }

    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn file_windows(mut self) -> Self {
        self.boundary = self.boundary.file();
        self
    }

    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn refine(&mut self, hints: &[u32]) -> Result<(), &'static str> {
        let (turns, tail) = hints.as_chunks::<2>();
        if self.read != 0 || !tail.is_empty() || !hints.is_sorted() {
            return Err("Invalid speaker change intervals");
        }
        self.turns = turns.to_vec();
        self.boundary.limit = audio::REVIEW_WINDOW;
        Ok(())
    }

    pub fn next_chunk(&mut self) -> Result<Option<Vec<f32>>, String> {
        // Two seconds of look-ahead protect the last utterance even for
        // compressed formats whose duration is not known until EOF.
        while !self.eof && self.pending.len() < self.boundary.limit + 2 * RATE {
            self.packet()?;
        }
        if self.pending.is_empty() && self.read > 0 {
            return Ok(None);
        }
        let n = self.boundary.cut_near_turns(
            &self.pending,
            self.pending.len(),
            self.read,
            &self.turns,
        )?;
        self.read += n as u64;
        Ok(Some(self.pending.drain(..n).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn review_seeks_to_the_requested_audio_instead_of_the_first_window() {
        for (data, start) in [
            (include_bytes!("../tests/fixtures/ru.wav").as_slice(), 2.25),
            (include_bytes!("../web/example.opus").as_slice(), 28.43),
        ] {
            let open = || Recording::open(Box::new(Cursor::new(data))).unwrap();
            let mut stream = open();
            let from = (start * RATE as f64).round() as usize;
            let mut audio = Vec::new();
            while audio.len() < from + RATE {
                audio.extend(stream.next_chunk().unwrap().unwrap());
            }
            let clip = open().excerpt(start, start + 1.).unwrap();
            assert_eq!(clip.len(), RATE);
            let expected = &audio[from..from + RATE];
            let energy: f32 = expected.iter().map(|x| x * x).sum();
            let error: f32 = expected
                .iter()
                .zip(clip)
                .map(|(a, b)| (a - b).powi(2))
                .sum();
            assert!(
                energy > 0. && error / energy < 0.02,
                "t={start} residual={}",
                error / energy
            );
            assert!(open().excerpt(start, start + 16.1).is_err());
            assert!(open().excerpt(-1., 1.).is_err());
            assert!(open().excerpt(f64::NAN, 1.).is_err());
        }
    }

    #[test]
    fn browser_file_limits_include_the_whole_review_window() {
        let open = || {
            Recording::open(Box::new(Cursor::new(
                include_bytes!("../web/example.opus").as_slice(),
            )))
            .unwrap()
            .file_windows()
        };
        assert_eq!(open().excerpt(0., 20.).unwrap().len(), 20 * RATE);
        assert!(open().excerpt(0., 20.1).is_err());
        let mut improved = open();
        assert!(improved.refine(&[12]).is_err());
        assert!(improved.refine(&[90, 72]).is_err());
        improved.refine(&[230, 241]).unwrap();
        assert_eq!(improved.boundary.limit, 24 * RATE);
        improved.next_chunk().unwrap();
        assert!(improved.refine(&[]).is_err());
    }

    #[test]
    fn stereo_input_survives_packet_and_window_boundaries() {
        for rate in [8000u32, 16000, 44100, 48000, 96000] {
            let frames = rate as usize / 2 + 71;
            let spec = hound::WavSpec {
                channels: 2,
                sample_rate: rate,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            };
            let mut bytes = Cursor::new(Vec::new());
            let mut out = hound::WavWriter::new(&mut bytes, spec).unwrap();
            for _ in 0..frames {
                out.write_sample(16384i16).unwrap();
                out.write_sample(0i16).unwrap();
            }
            out.finalize().unwrap();
            bytes.set_position(0);
            let mut file = Recording::open(Box::new(bytes)).unwrap();
            let x = file.next_chunk().unwrap().unwrap();
            assert_eq!(x.len(), (frames * RATE + rate as usize / 2) / rate as usize);
            assert!((x[x.len() / 2] - 0.25).abs() < 0.001);
            assert!(file.next_chunk().unwrap().is_none());
        }
    }

    #[test]
    fn wasm_decimator_matches_polyphase_sinc_across_packet_boundaries() {
        let signal = (0..96239)
            .map(|i| (i as f32 * 0.27).sin() + (i as f32 * 1.39).cos() * 0.4)
            .collect::<Vec<_>>();
        for step in 2..=6 {
            let rate = (RATE * step) as u32;
            for len in [1, 43, 257, CHUNK, signal.len()] {
                let convert = |(filter, buffered), packet| {
                    let mut converter = Converter {
                        filter,
                        buffered,
                        source_rate: rate as u64,
                        input: 0,
                        output: 0,
                    };
                    let mut samples = vec![];
                    for x in signal[..len].chunks(packet) {
                        converter.push(x, &mut samples, false).unwrap();
                    }
                    converter.push(&[], &mut samples, true).unwrap();
                    samples
                };
                let reference = convert(Converter::interpolated_filter(rate).unwrap(), 1024);
                let actual = convert(Converter::integer_filter(step), 733);
                assert_eq!(actual.len(), reference.len());
                for (a, b) in actual.iter().zip(reference) {
                    assert!(
                        (a - b).abs() < 0.000002,
                        "rate={rate}, len={len}, {a} vs {b}"
                    );
                }
            }
        }
    }

    #[test]
    fn resampling_does_not_depend_on_packet_boundaries() {
        let input = (0..96008)
            .map(|i| ((i as f32) * 0.05).sin())
            .collect::<Vec<_>>();
        let convert = |size| {
            let mut c = Converter::new(44100).unwrap();
            let mut output = vec![];
            for block in input.chunks(size) {
                c.push(block, &mut output, false).unwrap();
            }
            c.push(&[], &mut output, true).unwrap();
            output
        };
        assert_eq!(convert(731), convert(8192));
    }
}
