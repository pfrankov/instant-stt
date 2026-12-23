//! Single-window CPU executor for the same G4 tensors and frame grid as WGSL.
//! Weights are supplied by the digest-checked loader in the inference worker.
mod matrix;
mod prediction;
mod spectrum;

use crate::{cpu::apply4, weights::softmax};
use matrix::Matrix;
use spectrum::Spectrum;
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;
use wide::f32x4;

#[wasm_bindgen]
pub struct GigaEncoder {
    tables: BTreeMap<String, Vec<f32>>,
    matrices: BTreeMap<String, Matrix>,
    mel: Spectrum,
    rotations: Vec<(f32, f32)>,
}

#[wasm_bindgen]
impl GigaEncoder {
    #[wasm_bindgen(constructor)]
    pub fn new(window: Vec<f32>, filters: Vec<f32>) -> GigaEncoder {
        let rotations = (0..625)
            .flat_map(|t| {
                (0..16).map(move |i| {
                    let phase = (t as f64) * 10000f64.powf(-(i as f64) / 16.);
                    let (s, c) = phase.sin_cos();
                    (s as f32, c as f32)
                })
            })
            .collect();
        GigaEncoder {
            tables: BTreeMap::new(),
            matrices: BTreeMap::new(),
            mel: Spectrum::with_filters(window, filters),
            rotations,
        }
    }
    pub fn constant(&mut self, name: String, values: Vec<f32>) {
        self.tables.insert(name, values);
    }
    pub fn dense(&mut self, name: String, n: usize, k: usize, values: &[f32]) {
        if name.ends_with(".proj") {
            self.matrices
                .insert(name.clone() + ".T", Matrix::new(n, k, values, true));
        }
        self.matrices.insert(name, Matrix::new(k, n, values, false));
    }
    pub fn packed(
        &mut self,
        name: String,
        n: usize,
        k: usize,
        group: usize,
        bytes: &[u8],
        scales: &[f32],
    ) {
        self.matrices
            .insert(name, Matrix::packed(n, k, group, bytes, scales));
    }

    pub fn project(&mut self, pcm: &[f32]) -> Result<Vec<f32>, JsError> {
        if pcm.len() < 320
            || pcm.len() > 2501 * 160
            || !pcm.len().is_multiple_of(160)
            || !crate::audio::finite(pcm)
        {
            return Err(JsError::new("Invalid PCM length"));
        }
        let mel = self.mel.features(pcm);
        let mut x = self.front(&mel);
        for (stage, blocks) in [4, 11, 4].into_iter().enumerate() {
            let key = format!("s{stage}.");
            let dim = if stage == 1 { 1024 } else { 768 };
            let before = x.len();
            if stage == 1 && !x.len().is_multiple_of(1536) {
                x.resize(before + 768, 0.);
            }
            let projected = self.linear(&x, &(key.clone() + "proj"));
            let skip = &self.tables[&(key.clone() + "skip")];
            let mut sum = projected.iter().map(|v| v * skip[0]).collect::<Vec<_>>();
            let input = self.tables[&(key.clone() + "input")][0];
            let mut h = projected;
            for v in &mut h {
                *v *= input;
            }
            for index in 0..blocks {
                let prefix = format!("{key}{index}.");
                let base = h.clone();
                let norm = normalize(
                    &h,
                    dim,
                    1e-6,
                    Some(&self.tables[&(prefix.clone() + "qnorm")]),
                );
                let qk = self.linear(&norm, &(prefix.clone() + "qk"));
                self.ff(&mut h, &prefix, "");
                let vg = self.linear(&h, &(prefix.clone() + "vg"));
                let att = attention(&qk, &vg, dim, &self.rotations);
                add(&mut h, &self.linear(&att, &(prefix.clone() + "att")));
                if stage != 1 {
                    let g = self.linear(&h, &(prefix.clone() + "ci"));
                    let y = self.depth(&g, &prefix, dim);
                    add(&mut h, &self.linear(&y, &(prefix.clone() + "co")));
                    self.ff(&mut h, &prefix, "2");
                }
                for (v, &old) in h.iter_mut().zip(&base) {
                    *v = old + 0.25 * (*v - old);
                }
                h = normalize(&h, dim, 1e-6, Some(&self.tables[&(prefix + "rms")]));
                let scale = skip[index + 1];
                for (acc, item) in sum.iter_mut().zip(&h) {
                    *acc += *item * scale;
                }
            }
            add(&mut x, &self.linear(&sum, &(key + "proj.T")));
            x.truncate(before);
        }
        let norm = &self.tables["norm"];
        let mut result = normalize(&x, 768, norm[1] * norm[1], None);
        for v in &mut result {
            *v *= norm[0];
        }
        let output = self.linear(&result, "d.enc");
        if !crate::audio::finite(&output) {
            return Err(JsError::new("Invalid GigaAM projection"));
        }
        Ok(output)
    }
}

fn sigmoid(x: f32) -> f32 {
    1. / (1. + (-x).exp())
}

fn activate(v: &mut [f32]) {
    apply4(v, |x| x / ((-x).exp() + 1.));
}
fn add(x: &mut [f32], y: &[f32]) {
    debug_assert_eq!(x.len(), y.len());
    for (v, b) in x.iter_mut().zip(y) {
        *v += *b;
    }
}
fn normalize(x: &[f32], d: usize, eps: f32, scale: Option<&[f32]>) -> Vec<f32> {
    let mut y = x.to_vec();
    for row in y.chunks_exact_mut(d) {
        let mut sum = f32x4::ZERO;
        for &v in row.as_chunks::<4>().0 {
            let t = f32x4::from(v);
            sum += t * t;
        }
        let inv = (sum.reduce_add() / d as f32 + eps).sqrt().recip();
        if let Some(scale) = scale {
            for (v, s) in row.iter_mut().zip(scale) {
                *v = (*v * inv) * s;
            }
        } else {
            for v in row {
                *v *= inv;
            }
        }
    }
    y
}

impl GigaEncoder {
    fn linear(&self, x: &[f32], name: &str) -> Vec<f32> {
        let mut prepared;
        let input = if let Some(gain) = self.tables.get(&format!("{name}.smooth")) {
            assert!(!gain.is_empty() && x.len().is_multiple_of(gain.len()));
            prepared = x.to_vec();
            for frame in prepared.chunks_exact_mut(gain.len()) {
                for (v, s) in frame.iter_mut().zip(gain) {
                    *v *= *s;
                }
            }
            prepared.as_slice()
        } else {
            x
        };
        self.matrices[name].run(
            input,
            self.tables.get(&format!("{name}.b")).map(Vec::as_slice),
        )
    }
    fn ff(&self, x: &mut [f32], prefix: &str, which: &str) {
        let mut y = self.linear(x, &format!("{prefix}ff{which}"));
        activate(&mut y);
        add(x, &self.linear(&y, &format!("{prefix}fo{which}")));
    }

    // Causal temporal padding for conv1 and the depthwise ConvNeXt filter.
    fn local(&self, x: &[f32], key: &str, freq: usize, channels: usize, out: usize) -> Vec<f32> {
        let bias = &self.tables[&format!("{key}.b")];
        let kernel = &self.tables[key];
        let mut result = vec![0.; x.len() / channels * out];
        for (i, row) in result.chunks_exact_mut(out).enumerate() {
            row.copy_from_slice(bias);
            let f = i % freq;
            for dt in 0..3 {
                if i / freq + dt < 2 {
                    continue;
                }
                for df in 0..3 {
                    if f + df == 0 || f + df > freq {
                        continue;
                    }
                    let start = (i + df - 1 - (2 - dt) * freq) * channels;
                    for c in 0..out {
                        row[c] += x[start + c % channels] * kernel[c * 9 + dt * 3 + df];
                    }
                }
            }
        }
        result
    }
    fn front(&self, x: &[f32]) -> Vec<f32> {
        let mut y = self.local(x, "f.c1", 64, 1, 16);
        activate(&mut y);
        for (key, f, c) in [("f.c2", 64, 16), ("f.c3", 31, 32)] {
            let t = y.len() / (f * c);
            let cols = (f - 1) / 2;
            let mut frames = vec![0.; t.div_ceil(2) * cols * 9 * c];
            for (i, patch) in frames.chunks_exact_mut(9 * c).enumerate() {
                let row = i / cols * 2;
                for tap in 0..3 {
                    if row + tap == 0 || row + tap > t {
                        continue;
                    }
                    let start = ((row + tap - 1) * f + i % cols * 2) * c;
                    patch[tap * 3 * c..(tap + 1) * 3 * c].copy_from_slice(&y[start..start + 3 * c]);
                }
            }
            y = self.linear(&frames, key);
            activate(&mut y);
        }
        let mut features = self.linear(&self.local(&y, "f.dw", 15, 64, 64), "f.p1");
        activate(&mut features);
        add(&mut y, &self.linear(&features, "f.p2"));
        self.linear(&y, "f.out")
    }

    fn depth(&self, g: &[f32], name: &str, d: usize) -> Vec<f32> {
        let n = g.len() / (2 * d);
        let weights = &self.tables[&format!("{name}dw")];
        let bias = &self.tables[&format!("{name}dw.b")];
        let mean = &self.tables[&format!("{name}mean")];
        let mut avg = vec![0.; d];
        for row in g.chunks_exact(2 * d) {
            add(&mut avg, &row[..d]);
        }
        for (v, w) in avg.iter_mut().zip(mean) {
            *v = (*v / n as f32) * w;
        }
        let mut out = vec![0.; n * d];
        for (t, row) in out.chunks_exact_mut(d).enumerate() {
            row.copy_from_slice(bias);
            for tap in 0..5 {
                if t + tap < 2 || t + tap >= n + 2 {
                    continue;
                }
                let a = (t + tap - 2) * 2 * d;
                for i in 0..d {
                    row[i] += g[a + i] * weights[i * 5 + tap];
                }
            }
            for i in 0..d {
                row[i] = (row[i] + avg[i]) * sigmoid(g[t * 2 * d + d + i]);
            }
        }
        activate(&mut out);
        out
    }
}

// Only one attention head's working set is live. Both rotary projections
// use even/odd pairs. Source keys and gated values are shared across queries.
fn attention(qk: &[f32], vg: &[f32], d: usize, rot: &[(f32, f32)]) -> Vec<f32> {
    let n = qk.len() / d;
    let h = d / 2;
    let mut out = vec![0.; n * h];
    let mut queries = vec![[f32x4::ZERO; 8]; n];
    let mut keys = queries.clone();
    let mut values = queries.clone();
    let mut scores = vec![0.; n];
    for col in (0..h).step_by(32) {
        for t in 0..n {
            let a = t * d + col;
            let b = t * 3 * h + col;
            for j in 0..8 {
                let rotate = |k: usize| {
                    let mut v = [0.; 4];
                    for i in 0..2 {
                        let (s, c) = rot[t * 16 + 2 * j + i];
                        let p = k + 4 * j + 2 * i;
                        v[2 * i] = c * qk[p] - s * qk[p + 1];
                        v[2 * i + 1] = s * qk[p] + c * qk[p + 1];
                    }
                    f32x4::from(v)
                };
                queries[t][j] = rotate(a);
                keys[t][j] = rotate(a + h);
                values[t][j] = f32x4::from(std::array::from_fn(|k| {
                    let idx = b + 4 * j + k;
                    vg[idx] * sigmoid(vg[idx + h])
                }));
            }
        }
        for t in 0..n {
            for (value, key) in scores.iter_mut().zip(&keys) {
                let mut total = f32x4::ZERO;
                for j in 0..8 {
                    total += queries[t][j] * key[j];
                }
                *value = total.reduce_add() * 0.1767767;
            }
            softmax(&mut scores);
            let mut sum = [f32x4::ZERO; 8];
            for (value, score) in values.iter().zip(&scores) {
                for j in 0..8 {
                    sum[j] += value[j] * *score;
                }
            }
            for j in 0..8 {
                let dst = t * h + col + 4 * j;
                for (i, v) in sum[j].to_array().into_iter().enumerate() {
                    out[dst + i] = v * sigmoid(vg[t * 3 * h + d + col + 4 * j + i]);
                }
            }
        }
    }
    out
}
