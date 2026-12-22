use std::f32::consts::TAU;
const FFT: usize = 320;
const BINS: usize = FFT / 2 + 1;
const MELS: usize = 64;
const STRIDE: usize = 160;
const FRAMES: usize = 3200;

struct Filter {
    index: usize,
    weights: Vec<f32>,
}

pub(super) struct Spectrum {
    window: Vec<f32>,
    bank: Vec<f32>,
    filters: Vec<Filter>,
    tw: [(f32, f32); FFT],
    mix: [[(f32, f32); 4]; BINS],
    permutation: [usize; 64],
    pcm: Vec<f32>,
    features: Vec<f32>,
}

impl Spectrum {
    fn new() -> Self {
        let tw = std::array::from_fn(|k| {
            let (s, c) = (-TAU * k as f32 / FFT as f32).sin_cos();
            (c, s)
        });
        Self {
            window: vec![0.; FFT],
            bank: vec![0.; BINS * MELS],
            filters: Vec::new(),
            tw,
            mix: std::array::from_fn(|k| std::array::from_fn(|r| tw[k * (r + 1) % FFT])),
            permutation: std::array::from_fn(|i: usize| i.reverse_bits() >> (usize::BITS - 6)),
            pcm: vec![0.; FRAMES * STRIDE + STRIDE],
            features: vec![0.; FRAMES * MELS],
        }
    }

    fn prepare(&mut self) {
        self.filters.clear();
        for row in self.bank.chunks_exact(BINS) {
            let index = row.iter().position(|&x| x != 0.).unwrap_or(0);
            let end = row.iter().rposition(|&x| x != 0.).map_or(index, |x| x + 1);
            self.filters.push(Filter {
                index,
                weights: row[index..end].to_vec(),
            });
        }
    }

    // Exact 320-point DFT factored into five radix-2 transforms of length
    // 64 followed by a radix-5 merge for the nonnegative frequencies.
    fn run(&mut self, n: usize) {
        let mut re = [0f32; FFT];
        let mut im = [0f32; FFT];
        let mut power = [0f32; BINS];
        for t in 0..n {
            let pcm = &self.pcm[t * STRIDE..t * STRIDE + FFT];
            im.fill(0.);
            for r in 0..5 {
                let start = r * 64;
                for (j, &k) in self.permutation.iter().enumerate() {
                    let i = r + 5 * k;
                    re[start + j] = pcm[i] * self.window[i];
                }
            }
            for half in [1, 2, 4, 8, 16, 32] {
                let step = FFT / (2 * half);
                for start in (0..FFT).step_by(2 * half) {
                    for k in 0..half {
                        let i = start + k;
                        let j = i + half;
                        let (c, s) = self.tw[k * step];
                        let a = re[j] * c - im[j] * s;
                        let b = re[j] * s + im[j] * c;
                        re[j] = re[i] - a;
                        im[j] = im[i] - b;
                        re[i] += a;
                        im[i] += b;
                    }
                }
            }
            for (k, y) in power.iter_mut().enumerate() {
                let i = k % 64;
                let (mut a, mut b) = (re[i], im[i]);
                for r in 0..4 {
                    let j = i + (r + 1) * 64;
                    let (c, s) = self.mix[k][r];
                    a += re[j] * c - im[j] * s;
                    b += re[j] * s + im[j] * c;
                }
                *y = a * a + b * b;
            }
            for (m, filter) in self.filters.iter().enumerate() {
                let v = power[filter.index..]
                    .iter()
                    .zip(&filter.weights)
                    .map(|(v, w)| v * w)
                    .sum::<f32>();
                self.features[t * MELS + m] = v.clamp(1e-9, 1e9).ln();
            }
        }
    }
}

impl Spectrum {
    pub(super) fn with_filters(window: Vec<f32>, mel: Vec<f32>) -> Self {
        let mut this = Self::new();
        this.window = window;
        this.bank = mel;
        this.prepare();
        this
    }
    pub(super) fn features(&mut self, samples: &[f32]) -> Vec<f32> {
        let n = samples.len() / STRIDE - 1;
        self.pcm[..samples.len()].copy_from_slice(samples);
        self.run(n);
        self.features[..n * MELS].to_vec()
    }
}
