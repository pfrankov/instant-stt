//! Opt-in acoustic comparison using the actual Instant STT media decoder,
//! file windowing, feature extractor and token decoder. No speaker/ranking
//! or reference-dependent inference; the transcript is scored separately.
use super::*;
use std::{env, fs, time::{Duration, Instant}};

#[test]
#[ignore = "requires cached TinyASR model and audio, set TINYASR_EVAL_* variables"]
fn english_acoustic_evaluation() {
    let model = fs::read(env::var("TINYASR_EVAL_MODEL").unwrap()).unwrap();
    let language = env::var("TINYASR_EVAL_LANG").unwrap_or_else(|_| "en".into());
    let beam = env::var("TINYASR_EVAL_BEAM")
        .unwrap_or_else(|_| "1".into())
        .parse()
        .unwrap();
    let mut media = media::Recording::open(Box::new(
        fs::File::open(env::var("TINYASR_EVAL_AUDIO").unwrap()).unwrap(),
    ))
    .unwrap()
    .with_language(&language)
    .file_windows();
    let start = Instant::now();
    let (mut encoder, mut decoder) = pollster::block_on(Encoder::load(
        &model,
        &language,
        "cpu",
        #[cfg(feature = "gpu")]
        None,
    ))
    .unwrap();
    decoder.configure("", beam).unwrap();
    let acoustic_cold = start.elapsed();
    #[cfg(feature = "tiny")]
    let punctuation = env::var_os("TINYASR_EVAL_PNC").and_then(|_| decoder.take_pnc().unwrap());
    #[cfg(feature = "tiny")]
    let use_pnc = punctuation.is_some();
    #[cfg(not(feature = "tiny"))]
    let use_pnc = false;
    let cold = start.elapsed();
    let mut acoustic = Duration::ZERO;
    let mut formatting = Duration::ZERO;
    let mut samples = 0;
    let mut chunks = 0;
    let mut text = String::new();
    let bank = Fbank::new();
    while let Some(mut pcm) = media.next_chunk().unwrap() {
        samples += pcm.len();
        chunks += 1;
        let t = Instant::now();
        if beam != 1 { audio::lift_quiet_speech(&mut pcm); }
        let f = bank.features(&pcm);
        let ep = pollster::block_on(encoder.encode(f, None)).unwrap();
        let decoded = decoder.decode(&ep).unwrap();
        acoustic += t.elapsed();
        let mut row = decoded.text;
        #[cfg(feature = "tiny")]
        if let Some(model) = &punctuation {
            let t = Instant::now();
            row = model.restore(&row, false);
            formatting += t.elapsed();
        }
        if !row.is_empty() {
            if !text.is_empty() { text.push(' '); }
            text.push_str(&row);
        }
        if chunks % 50 == 0 { eprintln!("EVAL chunks={chunks} samples={samples}"); }
    }
    fs::write(env::var("TINYASR_EVAL_OUTPUT").unwrap(), text).unwrap();
    eprintln!("EVAL language={language} beam={beam} pnc={use_pnc} samples={samples} chunks={chunks} cold_ms={} acoustic_cold_ms={} acoustic_ms={} formatting_ms={} rtf_x={:.4}", cold.as_millis(), acoustic_cold.as_millis(), acoustic.as_millis(), formatting.as_millis(), samples as f64 / 16000. / (acoustic + formatting).as_secs_f64());
}
