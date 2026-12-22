//! RNN-T predictor for CPU transcription, word alternatives and beam review.
use super::sigmoid;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
const H: usize = 320;
const G: usize = H * 4;
const BLANK: usize = 1024;
const VOCAB: usize = 1025;
const MAX_LABELS: usize = 10;
// Store 32 consecutive output channels together. This layout gives the
// WASM SIMD and native vectorizers independent partial sums without a
// horizontal reduction. The blank row is padded out to a whole tile.
const TILE: usize = 32;
const WIDTH: usize = VOCAB.next_multiple_of(TILE);
struct Dense {
    data: Vec<f32>,
}
impl Dense {
    fn from(data: &[f32]) -> Self {
        let mut this = Self {
            data: data.to_vec(),
        };
        this.prepare();
        this
    }
    fn prepare(&mut self) {
        let rows = self.data.len() / H;
        let mut tiles = vec![0.; rows.next_multiple_of(TILE) * H];
        for r in 0..rows {
            let base = (r / TILE) * TILE * H + r % TILE;
            for k in 0..H {
                tiles[base + k * TILE] = self.data[r * H + k];
            }
        }
        self.data = tiles;
    }

    #[inline]
    fn add<const SPARSE: bool>(&self, x: &[f32], y: &mut [f32]) {
        for (tile, target) in self
            .data
            .chunks_exact(TILE * H)
            .zip(y.chunks_exact_mut(TILE))
        {
            let mut acc = [0f32; TILE];
            acc.copy_from_slice(target);
            for (&v, row) in x.iter().zip(tile.chunks_exact(TILE)) {
                if SPARSE && v <= 0. {
                    continue;
                }
                for j in 0..TILE {
                    acc[j] += row[j] * v;
                }
            }
            target.copy_from_slice(&acc);
        }
    }
}

#[derive(Clone)]
struct State {
    prefix: usize,
    h: [f32; H],
    c: [f32; H],
    p: [f32; H],
}
impl State {
    fn zero() -> Self {
        Self {
            prefix: 0,
            h: [0.; H],
            c: [0.; H],
            p: [0.; H],
        }
    }
}

#[wasm_bindgen]
pub struct GigaDecoder {
    hints: Vec<u32>,
    embeddings: Vec<f32>,
    ih: Dense,
    hh: Dense,
    biases: Vec<f32>,
    pred: Dense,
    pred_bias: Vec<f32>,
    logits: Dense,
    logit_bias: [f32; WIDTH],
    input: Vec<Option<Box<[f32; G]>>>,
    state: Rc<State>,
    alternatives: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Label {
    id: u16,
    frame: u16,
    other: u16,
    margin: u8,
}
fn push_result(labels: &[Label], out: &mut Vec<u32>) {
    for item in labels {
        out.push(((item.frame as u32) << 10) | (item.id as u32));
        out.push(((item.margin as u32) << 10) | (item.other as u32));
    }
}

struct Hypothesis {
    score: f32,
    state: Rc<State>,
    labels: Vec<Label>,
    hash: u64,
}
struct Choice {
    score: f32,
    source: usize,
    token: Label,
}

fn margin(delta: f32) -> u8 {
    (delta * 8.).round().clamp(0., 127.) as u8
}

// The transcript can reach the same token prefix by emitting one frame
// earlier or later. Sum alignment mass, retaining the stronger timestamps.
fn merge(saved: &mut Vec<Hypothesis>, candidate: Hypothesis) {
    for old in saved.iter_mut() {
        if old.hash != candidate.hash
            || old.labels.len() != candidate.labels.len()
            || !old
                .labels
                .iter()
                .zip(&candidate.labels)
                .all(|(a, b)| a.id == b.id)
        {
            continue;
        }
        let (a, b) = (old.score, candidate.score);
        let combined = a.max(b) + (-(a - b).abs()).exp().ln_1p();
        if b > a {
            *old = candidate;
        }
        old.score = combined;
        return;
    }
    saved.push(candidate);
}

impl GigaDecoder {
    fn hint(&self, state: usize, id: usize) -> u32 {
        if self.hints.is_empty() {
            return 0;
        }
        let find = |k: usize| {
            let tail = self.hints.get(k..k + 2)?;
            let list = self.hints.get(tail[0] as usize..tail[1] as usize)?;
            let index = list
                .binary_search_by_key(&(id as u32), |value| value & 1023)
                .ok()?;
            Some(list[index] >> 10)
        };
        find(state).or_else(|| find(0)).unwrap_or(0)
    }

    fn advance(&mut self, prior: &State, id: usize) -> Rc<State> {
        let mut gates = [0.; G];
        let lookup = self.input[id].get_or_insert_with(|| {
            let mut row = Box::new([0.; G]);
            row.copy_from_slice(&self.biases);
            if id != BLANK {
                self.ih
                    .add::<false>(&self.embeddings[id * H..id * H + H], &mut *row);
            }
            row
        });
        gates.copy_from_slice(&**lookup);
        if id != BLANK {
            self.hh.add::<false>(&prior.h, &mut gates);
        }
        let mut next = State::zero();
        if id != BLANK {
            next.prefix = (self.hint(prior.prefix, id) & 16383) as usize;
        }
        for j in 0..H {
            let c =
                prior.c[j] * sigmoid(gates[H + j]) + sigmoid(gates[j]) * gates[H * 2 + j].tanh();
            next.c[j] = c;
            next.h[j] = c.tanh() * sigmoid(gates[H * 3 + j]);
        }
        next.p.copy_from_slice(&self.pred_bias);
        self.pred.add::<false>(&next.h, &mut next.p);
        Rc::new(next)
    }

    fn joint(&self, state: &State, vector: &[f32], y: &mut [f32; WIDTH]) {
        let mut x = [0.; H];
        for j in 0..H {
            x[j] = vector[j] + state.p[j];
        }
        y.copy_from_slice(&self.logit_bias);
        self.logits.add::<true>(&x, y);
    }

    fn greedy(&mut self, features: &[f32]) -> Vec<Label> {
        let mut labels = vec![];
        let mut y = [0.; WIDTH];
        for (t, v) in features.chunks_exact(H).enumerate() {
            for _ in 0..MAX_LABELS {
                self.joint(&self.state, v, &mut y);
                let mut first = 0;
                let mut next = 1;
                if y[1] > y[0] {
                    first = 1;
                    next = 0;
                }
                for i in 2..BLANK {
                    if y[i] > y[first] {
                        next = first;
                        first = i;
                    } else if y[i] > y[next] {
                        next = i;
                    }
                }
                if y[first] < y[BLANK] {
                    break;
                }
                let bonus = |id| (self.hint(self.state.prefix, id) >> 14) as f32;
                if bonus(next) - bonus(first) > 32. * (y[first] - y[next]) {
                    std::mem::swap(&mut next, &mut first);
                }
                labels.push(Label {
                    id: first as u16,
                    frame: t as u16,
                    other: next as u16,
                    margin: margin(y[first] - y[next]),
                });
                self.state = self.advance(&self.state.clone(), first);
            }
        }
        labels
    }

    fn search(&mut self, features: &[f32], width: usize, review: bool) -> Vec<Label> {
        let mut live = vec![Hypothesis {
            score: 0.,
            state: self.state.clone(),
            labels: vec![],
            hash: 0,
        }];
        let mut saved = Vec::with_capacity(width * MAX_LABELS);
        let mut choices: Vec<Choice> = Vec::with_capacity(width * width);
        let mut y = [0.; WIDTH];
        // Keep the beam narrow on clean speech. A second label at the
        // same frame competes with all completed blank paths.
        let prune = if review { 6. } else { 3. };
        for (t, v) in features.chunks_exact(H).enumerate() {
            let mut top = f32::NEG_INFINITY;
            for depth in 0..=MAX_LABELS {
                choices.clear();
                for (i, hyp) in live.iter_mut().enumerate() {
                    self.joint(&hyp.state, v, &mut y);
                    let mut best = 0;
                    let mut second = 1;
                    if y[1] > y[0] {
                        best = 1;
                        second = 0;
                    }
                    for k in 2..BLANK {
                        if y[k] > y[best] {
                            second = best;
                            best = k;
                        } else if y[k] > y[second] {
                            second = k;
                        }
                    }
                    let peak = y[best].max(y[BLANK]);
                    let gap = y[best] - y[second];
                    let blank = y[BLANK];
                    let mut z = 0.;
                    for &u in &y[..VOCAB] {
                        if u > peak - 16. {
                            z += (u - peak).exp();
                        }
                    }
                    let base = hyp.score - peak - z.ln();
                    hyp.score = base + blank;
                    top = top.max(hyp.score);
                    if depth == MAX_LABELS || base + y[best] < top - prune {
                        continue;
                    }
                    let cutoff = (top - prune).max(base + peak - prune);
                    let mut id = best;
                    for k in 0..width {
                        if base + y[id] < cutoff {
                            break;
                        }
                        choices.push(Choice {
                            score: base
                                + y[id]
                                + (self.hint(hyp.state.prefix, id) >> 14) as f32 / 32.,
                            source: i,
                            token: Label {
                                id: id as u16,
                                frame: t as u16,
                                other: if k == 0 { second } else { best } as u16,
                                margin: if k == 0 { margin(gap) } else { 0 },
                            },
                        });
                        if gap > prune || k + 1 == width {
                            break;
                        }
                        y[id] = f32::NEG_INFINITY;
                        if k == 0 {
                            id = second;
                        } else {
                            for j in 0..BLANK {
                                if y[j] > y[id] {
                                    id = j;
                                }
                            }
                        }
                    }
                }
                choices.retain(|c| c.score >= top - prune);
                choices.sort_unstable_by(|a, b| b.score.total_cmp(&a.score));
                choices.truncate(width);
                let mut following = Vec::with_capacity(choices.len());
                for choice in &choices {
                    let prev = &live[choice.source];
                    let mut labels = prev.labels.clone();
                    labels.push(choice.token);
                    let id = choice.token.id;
                    let state = self.advance(&prev.state, id as usize);
                    let hash = prev.hash.wrapping_mul(1025).wrapping_add(id as u64 + 1);
                    following.push(Hypothesis {
                        labels,
                        state,
                        score: choice.score,
                        hash,
                    });
                }
                for hyp in live.drain(..) {
                    if hyp.score >= top - prune {
                        merge(&mut saved, hyp);
                    }
                }
                if following.is_empty() {
                    break;
                }
                live = following;
            }
            saved.sort_unstable_by(|a, b| b.score.total_cmp(&a.score));
            let cutoff = saved[0].score - prune;
            saved.truncate(width);
            saved.retain(|h| h.score >= cutoff);
            std::mem::swap(&mut live, &mut saved);
        }
        let mut best = live.into_iter();
        let first = best.next().unwrap();
        self.state = first.state;
        if review {
            for other in best {
                self.alternatives.push((other.labels.len() as u32) * 2);
                self.alternatives
                    .push((first.score - other.score).to_bits());
                push_result(&other.labels, &mut self.alternatives);
            }
        }
        first.labels
    }
}

#[wasm_bindgen]
impl GigaDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(data: &[f32]) -> Result<GigaDecoder, JsError> {
        let mut data = data;
        let mut take = |n| {
            data.split_off(..n)
                .ok_or_else(|| JsError::new("Missing predictor parameter"))
        };
        let embeddings = take(VOCAB * H)?.to_vec();
        let ih = Dense::from(take(G * H)?);
        let hh = Dense::from(take(G * H)?);
        let biases = take(G)?.to_vec();
        let pred = Dense::from(take(H * H)?);
        let pred_bias = take(H)?.to_vec();
        let logits = Dense::from(take(H * VOCAB)?);
        let mut logit_bias = [0.; WIDTH];
        logit_bias[..VOCAB].copy_from_slice(take(VOCAB)?);
        if !data.is_empty() {
            return Err(JsError::new("Extra predictor parameter"));
        }
        Ok(Self {
            hints: Vec::new(),
            embeddings,
            ih,
            hh,
            biases,
            pred,
            pred_bias,
            logits,
            logit_bias,
            input: vec![None; VOCAB],
            state: Rc::new(State::zero()),
            alternatives: vec![],
        })
    }

    pub fn configure(&mut self, hints: Vec<u32>) {
        self.hints = hints;
    }
    pub fn decode(
        &mut self,
        x: &[f32],
        reset: bool,
        beam: usize,
        review: bool,
    ) -> Result<Vec<u32>, JsError> {
        if x.is_empty()
            || !x.len().is_multiple_of(H)
            || x.len() > H * 4096
            || !(1..=5).contains(&beam)
            || !crate::audio::finite(x)
        {
            return Err(JsError::new("Invalid prediction input"));
        }
        if reset {
            self.state = self.advance(&State::zero(), BLANK);
        }
        self.alternatives.clear();
        let labels = if beam == 1 {
            self.greedy(x)
        } else {
            self.search(x, beam, review)
        };
        let mut output = Vec::with_capacity(2 * labels.len());
        push_result(&labels, &mut output);
        Ok(output)
    }
    // A new draft must preserve the committed recurrent state.
    pub fn draft(&mut self, x: &[f32]) -> Result<Vec<u32>, JsError> {
        let saved = self.state.clone();
        let preview = self.decode(x, true, 1, false);
        self.state = saved;
        preview
    }

    pub fn take_paths(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.alternatives)
    }
}
