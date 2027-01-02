//! The browser supplies bounded file reads
//! to Symphonia, which can seek to metadata without loading the whole file.
// The pinned wasm-bindgen release marks the JSPI binding syntax experimental.
#![allow(
    deprecated,
    reason = "wasm-bindgen JSPI bindings for the browser reader"
)]
use crate::speaker::analysis::{Engine as VoiceEngine, Observations};
use crate::{
    Decoder, Encoder, Fbank,
    media::{Recording, timeline::Timeline},
};
use std::io::{self, Read, Seek, SeekFrom};
use symphonia::core::io::MediaSource;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct SpeakerEngine(VoiceEngine);

#[wasm_bindgen]
pub struct PreparedSpeakers {
    backend: String,
    #[cfg(feature = "gpu")]
    program: Result<crate::gpu::Program, String>,
}

#[wasm_bindgen]
impl SpeakerEngine {
    pub async fn prepare_gpu(backend: String) -> PreparedSpeakers {
        #[cfg(feature = "gpu")]
        let program = crate::gpu::bounded(crate::gpu::Program::speaker(&backend)).await;
        PreparedSpeakers {
            backend,
            #[cfg(feature = "gpu")]
            program,
        }
    }

    pub async fn load(
        segmentation: Vec<u8>,
        embedding: Vec<u8>,
        backend: String,
        prepared: Option<PreparedSpeakers>,
    ) -> Result<Self, JsError> {
        if prepared.as_ref().is_some_and(|p| p.backend != backend) {
            return Err(JsError::new("Mismatched speaker backend"));
        }
        VoiceEngine::new(
            &segmentation,
            &embedding,
            &backend,
            #[cfg(feature = "gpu")]
            prepared.map(|p| p.program),
        )
        .await
        .map(Self)
        .map_err(|e| JsError::new(&e))
    }
    #[wasm_bindgen(getter)]
    pub fn backend(&self) -> String {
        self.0.backend().into()
    }
    #[wasm_bindgen(getter)]
    pub fn fallback(&self) -> Option<String> {
        self.0.fallback.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn capacity(&self) -> usize {
        self.0.capacity()
    }

    pub async fn analyze(&mut self, pcm: Vec<f32>, last: usize) -> Result<SpeakerWindows, JsError> {
        self.0
            .analyze(&pcm, last)
            .await
            .map(SpeakerWindows)
            .map_err(|e| JsError::new(&e))
    }
}

#[wasm_bindgen]
pub struct SpeakerWindows(Observations);
#[wasm_bindgen]
impl SpeakerWindows {
    pub fn take_activity(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.0.activity)
    }
    pub fn take_support(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.0.support)
    }
    pub fn into_vectors(self) -> Vec<f32> {
        self.0.vectors
    }
}

// Only the TinyASR worker exports these bindings. Both workers share the
// media and speaker APIs, so unused speech code can be dropped by the linker.
#[cfg_attr(feature = "tiny", wasm_bindgen)]
pub struct PreparedSpeech {
    backend: String,
    #[cfg(feature = "gpu")]
    program: Result<crate::gpu::Program, String>,
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
impl PreparedSpeech {
    #[cfg_attr(feature = "tiny", wasm_bindgen(getter))]
    pub fn available(&self) -> bool {
        #[cfg(feature = "gpu")]
        return self.program.is_ok();
        #[cfg(not(feature = "gpu"))]
        false
    }
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
pub struct Multilingual {
    encoder: Encoder,
    prefix: Option<crate::graph::Prefix>,
    decoder: Option<Decoder>,
    #[cfg(feature = "gpu")]
    pending: Vec<Features>,
}

// Keep both intermediate buffers in WASM memory. The main JS worker only
// owns handles, and can decode a previous result during the next GPU pass.
#[wasm_bindgen]
pub struct Features {
    samples: usize,
    frames: Vec<f32>,
    levels: Vec<u8>,
}

impl Features {
    // A language prior can produce text even for digitally silent padding.
    // Only bypass inference if every filter-bank cell is at its exact floor.
    fn silent(&self) -> bool {
        self.frames.iter().all(|&v| v == f32::EPSILON.ln())
    }
}

// Transfer features between WASM instances for audio preparation and
// parallel CPU inference. The single-worker path keeps them in place.
#[wasm_bindgen]
impl Features {
    #[wasm_bindgen(getter)]
    pub fn samples(&self) -> usize {
        self.samples
    }

    pub fn take_levels(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.levels)
    }

    pub fn into_frames(self) -> Vec<f32> {
        self.frames
    }

    pub fn from_parts(samples: usize, frames: Vec<f32>, levels: Vec<u8>) -> Result<Self, JsError> {
        if !(crate::audio::MIN_SAMPLES..=crate::audio::MAX_WINDOW).contains(&samples)
            || frames.len() != Fbank::num_frames(samples) * crate::fbank::BINS
            || levels.len() != samples.div_ceil(crate::audio::RATE / 10)
            || !crate::audio::finite(&frames)
        {
            return Err(JsError::new("Invalid feature block"));
        }
        Ok(Self {
            samples,
            frames,
            levels,
        })
    }
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
pub struct Encoding {
    #[cfg_attr(feature = "tiny", wasm_bindgen(readonly))]
    pub samples: usize,
    projection: Vec<f32>,
    levels: Vec<u8>,
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
impl Encoding {
    pub fn into_projection(self) -> Vec<f32> {
        self.projection
    }

    #[cfg_attr(feature = "tiny", wasm_bindgen(getter))]
    pub fn levels(&self) -> Vec<u8> {
        self.levels.clone()
    }
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
pub struct TokenDecoder {
    model: Decoder,
    frames: Vec<u16>,
    margins: Vec<u8>,
    rivals: Vec<Candidate>,
    substitutions: Vec<u16>,
    history: Option<crate::decoder::History>,
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
impl TokenDecoder {
    pub fn set_live(&mut self, enabled: bool) {
        self.history = enabled.then(Default::default);
    }

    pub fn configure(&mut self, dictionary: &str, beam: u32) -> Result<(), JsError> {
        self.model.configure(dictionary, beam).map_err(JsError::new)
    }

    // A formatter worker needs only the embedded punctuation section,
    // not the acoustic weights or the decoder.
    #[cfg(feature = "tiny")]
    pub fn copy_pnc(&self) -> Option<Vec<u8>> {
        self.model.copy_pnc()
    }

    #[cfg(feature = "tiny")]
    pub fn discard_pnc(&mut self) {
        self.model.discard_pnc();
    }

    // Move the formatter to its own handle. While a GPU batch has the
    // encoder and decoder borrowed, the previous batch's text can still
    // be formatted without a recursive WASM borrow or another model copy.
    #[cfg(feature = "tiny")]
    pub fn take_pnc(&mut self) -> Result<Option<Punctuator>, JsError> {
        self.model.take_pnc().map(|model| model.map(Punctuator)).map_err(JsError::new)
    }

    pub fn decode(&mut self, encoded: Encoding) -> Result<String, JsError> {
        if encoded.projection.is_empty() {
            self.frames.clear();
            self.margins.clear();
            self.rivals.clear();
            self.substitutions.clear();
            return Ok(String::new());
        }
        self.decode_projection(encoded.projection)
    }

    pub fn decode_projection(&mut self, projection: Vec<f32>) -> Result<String, JsError> {
        self.rivals.clear();
        self.substitutions.clear();
        let result = self
            .model
            .decode_with_history(&projection, self.history.as_mut())
            .map_err(JsError::new)?;
        self.frames = result.frames;
        self.margins = result.margins;
        self.rivals = candidates(result.rivals);
        self.substitutions = result.substitutions;
        Ok(result.text)
    }

    pub fn take_frames(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.frames)
    }

    pub fn take_margins(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.margins)
    }

    pub fn take_substitutions(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.substitutions)
    }

    pub fn take_candidates(&mut self) -> Vec<Candidate> {
        std::mem::take(&mut self.rivals)
    }

    /// Read-only hypotheses for one short excerpt. Keep the projection in
    /// WASM and leave the normal speech decoder and its dictionary in place.
    pub fn alternatives(
        &mut self,
        encoded: Encoding,
        first: usize,
        last: usize,
    ) -> Result<Vec<Reading>, JsError> {
        if encoded.projection.is_empty() {
            return Ok(Vec::new());
        }
        let end = last.min(encoded.projection.len() / crate::decoder::D);
        if first >= end {
            return Err(JsError::new("Invalid word frame interval"));
        }
        let range = first * crate::decoder::D..end * crate::decoder::D;
        Ok(self
            .model
            .alternatives(&encoded.projection[range])
            .map_err(JsError::new)?
            .into_iter()
            .map(|(p, gap)| Reading {
                text: p.text,
                frames: p.frames,
                gap,
            })
            .collect())
    }
}

#[cfg(feature = "tiny")]
#[wasm_bindgen]
pub struct Punctuator(crate::decoder::Punctuation);

#[cfg(feature = "tiny")]
#[wasm_bindgen]
impl Punctuator {
    pub fn load(data: &[u8]) -> Result<Punctuator, JsError> {
        crate::decoder::Punctuation::load(data).map(Self).map_err(JsError::new)
    }

    pub fn restore(&self, text: &str, end_of_utterance: bool) -> String {
        self.0.restore(text, end_of_utterance)
    }
}

#[cfg_attr(feature = "tiny", wasm_bindgen(getter_with_clone))]
pub struct Reading {
    pub text: String,
    pub frames: Vec<u16>,
    pub gap: f32,
}

#[cfg_attr(feature = "tiny", wasm_bindgen(getter_with_clone))]
pub struct Candidate {
    pub text: String,
    pub frames: Vec<u16>,
    pub margins: Vec<u8>,
    pub gap: f32,
}

fn candidates(paths: Vec<(f32, crate::decoder::Decoded)>) -> Vec<Candidate> {
    paths
        .into_iter()
        .map(|(gap, p)| Candidate {
            text: p.text,
            frames: p.frames,
            margins: p.margins,
            gap,
        })
        .collect()
}

#[cfg_attr(feature = "tiny", wasm_bindgen(getter_with_clone))]
pub struct Segment {
    pub samples: usize,
    pub levels: Vec<u8>,
    pub text: String,
    pub frames: Vec<u16>,
    pub margins: Vec<u8>,
    rivals: Vec<Candidate>,
    substitutions: Vec<u16>,
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
impl Segment {
    pub fn take_substitutions(&mut self) -> Vec<u16> {
        std::mem::take(&mut self.substitutions)
    }

    pub fn take_candidates(&mut self) -> Vec<Candidate> {
        std::mem::take(&mut self.rivals)
    }
}

#[cfg_attr(feature = "tiny", wasm_bindgen)]
impl Multilingual {
    // A failed attempt is consumed by the usual backend selection logic.
    // Auto can use the CPU. A strict WebGPU request reports the error.
    pub async fn prepare_gpu(backend: String) -> PreparedSpeech {
        #[cfg(feature = "gpu")]
        let program = crate::gpu::bounded(crate::gpu::Program::speech(&backend, None)).await;
        PreparedSpeech {
            backend,
            #[cfg(feature = "gpu")]
            program,
        }
    }

    pub async fn load(
        model: Vec<u8>,
        language: String,
        backend: String,
        prepared: Option<PreparedSpeech>,
    ) -> Result<Multilingual, JsError> {
        if prepared.as_ref().is_some_and(|p| p.backend != backend) {
            return Err(JsError::new("Mismatched speech backend"));
        }
        Encoder::load(
            &model,
            &language,
            &backend,
            #[cfg(feature = "gpu")]
            prepared.map(|p| p.program),
        )
        .await
        .map(|(encoder, decoder)| Self {
            encoder,
            prefix: None,
            decoder: Some(decoder),
            #[cfg(feature = "gpu")]
            pending: Vec::new(),
        })
        .map_err(|e| JsError::new(&e))
    }

    #[cfg_attr(feature = "tiny", wasm_bindgen(getter))]
    pub fn backend(&self) -> String {
        self.encoder.backend().into()
    }

    #[cfg_attr(feature = "tiny", wasm_bindgen(getter))]
    pub fn fallback(&self) -> Option<String> {
        self.encoder.fallback().map(String::from)
    }

    pub fn take_decoder(&mut self) -> Result<TokenDecoder, JsError> {
        self.decoder
            .take()
            .map(|model| TokenDecoder {
                model,
                frames: Vec::new(),
                margins: Vec::new(),
                rivals: Vec::new(),
                substitutions: Vec::new(),
                history: None,
            })
            .ok_or_else(|| JsError::new("Decoder already in use"))
    }

    #[cfg(feature = "gpu")]
    pub async fn prepare_search(
        &mut self,
        decoder: &TokenDecoder,
        limit: usize,
    ) -> Result<usize, JsError> {
        let Some(gpu) = self.encoder.gpu.as_mut() else {
            return Ok(1);
        };
        let run = crate::gpu::bounded(gpu.prepare_search(&decoder.model, limit)).await;
        Ok(self
            .encoder
            .gpu_result(run)
            .map_err(|e| JsError::new(&e))?
            .unwrap_or(1))
    }

    #[cfg(feature = "gpu")]
    pub async fn recognize(
        &mut self,
        windows: Vec<Features>,
        decoder: &TokenDecoder,
    ) -> Result<Option<Vec<Segment>>, JsError> {
        let engine = &mut self.encoder;
        let gpu = engine
            .gpu
            .as_mut()
            .ok_or_else(|| JsError::new("GPU unavailable"))?;
        let inputs: Vec<_> = windows
            .iter()
            .filter(|w| !w.silent())
            .map(|w| w.frames.as_slice())
            .collect();
        let run = if inputs.is_empty() && !windows.is_empty() {
            Ok(Vec::new())
        } else {
            // A direct WASM caller may alternate batches and live windows.
            // The file batch overwrites the device's saved front-end rows.
            if let Some(prefix) = &mut self.prefix {
                prefix.frames.clear();
            }
            crate::gpu::bounded(gpu.recognize(&engine.template, &decoder.model, &inputs)).await
        };
        let Some(results) = engine.gpu_result(run).map_err(|e| JsError::new(&e))? else {
            // Give the worker back the original windows. It can now stream
            // each CPU result immediately instead of blocking on the batch.
            self.pending = windows;
            return Ok(None);
        };
        if results.len() != inputs.len() {
            return Err(JsError::new("Missing token output"));
        }
        let mut results = results.into_iter();
        Ok(Some(
            windows
                .into_iter()
                .map(|window| {
                    let result = if window.silent() {
                        Default::default()
                    } else {
                        results.next().unwrap()
                    };
                    Segment {
                        samples: window.samples,
                        levels: window.levels,
                        text: result.text,
                        frames: result.frames,
                        margins: result.margins,
                        rivals: candidates(result.rivals),
                        substitutions: result.substitutions,
                    }
                })
                .collect(),
        ))
    }

    #[cfg(feature = "gpu")]
    pub fn take_pending(&mut self) -> Vec<Features> {
        std::mem::take(&mut self.pending)
    }

    // Scope the prefix to a single microphone take, even on a warm worker.
    pub fn set_live(&mut self, enabled: bool) {
        self.prefix = enabled.then(crate::graph::Prefix::default);
    }

    pub async fn encode(&mut self, window: Features) -> Result<Encoding, JsError> {
        let projection = if window.silent() {
            Vec::new()
        } else {
            self.encoder
                .encode(window.frames, self.prefix.as_mut())
                .await
                .map_err(|e| JsError::new(&e))?
        };
        Ok(Encoding {
            samples: window.samples,
            levels: window.levels,
            projection,
        })
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "{ read(start: number, end: number): Promise<Uint8Array> }")]
    pub type FileReader;
    #[wasm_bindgen(method, catch, suspending)]
    fn read(this: &FileReader, start: f64, end: f64) -> Result<js_sys::Uint8Array, JsValue>;
}

struct BlobSource {
    reader: FileReader,
    pos: u64,
    len: u64,
}

impl MediaSource for BlobSource {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

impl Seek for BlobSource {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        self.pos = match to {
            SeekFrom::Start(p) => Some(p),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => self.len.checked_add_signed(d),
        }
        .ok_or_else(|| io::Error::other("Invalid file offset"))?;
        Ok(self.pos)
    }
}

impl Read for BlobSource {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.len || buf.is_empty() {
            return Ok(0);
        }
        let end = (self.pos + buf.len().min(512 * 1024) as u64).min(self.len);
        let bytes = self
            .reader
            .read(self.pos as f64, end as f64)
            .map_err(|_| io::Error::other("Could not read the audio file"))?;
        let n = (end - self.pos) as usize;
        if bytes.length() as usize != n {
            return Err(io::Error::other("Incomplete audio read"));
        }
        bytes.copy_to(&mut buf[..n]);
        self.pos = end;
        Ok(n)
    }
}

#[wasm_bindgen]
pub struct AudioFile(Recording, FeatureExtractor, Option<Timeline>);

#[wasm_bindgen]
impl AudioFile {
    #[wasm_bindgen(jspi)]
    pub fn open(
        reader: FileReader,
        len: f64,
        language: Option<String>,
        beam: Option<u8>,
    ) -> Result<Self, JsError> {
        let src = BlobSource {
            reader,
            len: len as u64,
            pos: 0,
        };
        Recording::open(Box::new(src))
            .map(|stream| {
                Self(
                    stream
                        .with_language(language.as_deref().unwrap_or_default())
                        .file_windows(),
                    FeatureExtractor::create(false, beam),
                    None,
                )
            })
            .map_err(|e| JsError::new(&e))
    }
    #[wasm_bindgen(getter)]
    pub fn duration(&self) -> Option<f64> {
        self.0.duration
    }

    /// Pairs of source offsets and lengths on the 16 kHz presentation clock.
    pub fn set_timeline(&mut self, edits: &[i32]) -> Result<(), JsError> {
        let plan = Timeline::new(edits).map_err(JsError::new)?;
        self.0.duration = Some(plan.duration());
        self.2 = Some(plan);
        Ok(())
    }

    /// Ordered, disjoint ranges of 20 ms ticks on the presentation clock.
    pub fn refine(&mut self, hints: &[u32]) -> Result<(), JsError> {
        self.0.refine(hints).map_err(JsError::new)
    }

    #[wasm_bindgen(jspi)]
    pub fn next_window(&mut self) -> Result<Option<Features>, JsError> {
        Ok(self.next_pcm()?.map(|pcm| self.1.make(pcm)))
    }

    #[wasm_bindgen(jspi)]
    pub fn excerpt(mut self, start: f64, end: f64) -> Result<Features, JsError> {
        if self.2.is_some() {
            return Err(JsError::new("Use the presentation audio for review"));
        }
        let pcm = self.0.excerpt(start, end).map_err(|e| JsError::new(&e))?;
        Ok(self.1.make(pcm))
    }

    #[wasm_bindgen(jspi)]
    pub fn pcm_excerpt(self, start: f64, end: f64) -> Result<Vec<f32>, JsError> {
        if self.2.is_some() {
            return Err(JsError::new("Use the presentation audio for review"));
        }
        self.0.excerpt(start, end).map_err(|e| JsError::new(&e))
    }

    #[wasm_bindgen(jspi)]
    pub fn next_pcm(&mut self) -> Result<Option<Vec<f32>>, JsError> {
        match &mut self.2 {
            Some(plan) => plan.next_chunk(&mut self.0),
            None => self.0.next_chunk(),
        }
        .map_err(|e| JsError::new(&e))
    }
}

#[wasm_bindgen]
pub struct FeatureExtractor {
    bank: Fbank,
    cache: Option<crate::fbank::FrameCache>,
    refine: bool,
}

#[wasm_bindgen]
impl FeatureExtractor {
    pub fn create(live: bool, beam: Option<u8>) -> Self {
        Self {
            bank: Fbank::new(),
            cache: live.then(Default::default),
            // FrameCache compares the post-gain PCM. If extending a quiet
            // draft changes the gain, its affected frames are recomputed.
            refine: matches!(beam, Some(4 | 5)),
        }
    }

    /// Match the file decoder's low-energy boundary on a growing PCM window.
    pub fn cut(pcm: &[f32], language: Option<String>, draft: bool) -> Result<usize, JsError> {
        let boundary =
            crate::audio::Boundary::for_language(language.as_deref().unwrap_or_default());
        let window = if draft {
            boundary.draft(pcm.len())
        } else {
            boundary.file()
        };
        window.cut(pcm, pcm.len()).map_err(JsError::new)
    }

    pub fn extract(&mut self, x: Vec<f32>) -> Result<Features, JsError> {
        if !(crate::audio::MIN_SAMPLES..=crate::audio::MAX_WINDOW).contains(&x.len())
            || !crate::audio::finite(&x)
        {
            return Err(JsError::new("Invalid PCM window"));
        }
        Ok(self.make(x))
    }
}

impl FeatureExtractor {
    fn make(&mut self, mut x: Vec<f32>) -> Features {
        // Use the original 100 ms levels for playback navigation. Cuts,
        // speaker analysis and exported audio all use the original PCM.
        let levels = x
            .chunks(crate::audio::RATE / 10)
            .map(|block| {
                let power = block.iter().map(|s| s * s).sum::<f32>() / block.len() as f32;
                (power.sqrt().sqrt() * 375.).round() as u8
            })
            .collect();
        if self.refine {
            crate::audio::lift_quiet_speech(&mut x);
        }
        Features {
            samples: x.len(),
            levels,
            frames: match &mut self.cache {
                Some(cache) => cache.update(&self.bank, x).to_vec(),
                None => self.bank.features(&x),
            },
        }
    }
}
