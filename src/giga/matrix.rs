//! Pack 16 adjacent outputs into a panel. Expand one K strip per group of
//! four-bit scales and reuse that strip for every time step.
use crate::cpu::project;
use wide::{f32x4, u32x4};
type Panel = [f32x4; 4];

enum Values {
    Q4 {
        words: Vec<[u32x4; 4]>,
        scales: Vec<Panel>,
        group: usize,
    },
    Dense(Vec<Panel>),
}
pub(super) struct Matrix {
    k: usize,
    n: usize,
    values: Values,
}

impl Matrix {
    pub fn new(k: usize, n: usize, values: &[f32], reverse: bool) -> Self {
        assert_eq!(k * n, values.len());
        assert!(n.is_multiple_of(16));
        let mut panels = Vec::with_capacity(k * n / 16);
        for out in (0..n).step_by(16) {
            for i in 0..k {
                panels.push(std::array::from_fn(|v| {
                    f32x4::from(std::array::from_fn(|c| {
                        let col = out + v * 4 + c;
                        values[if reverse { i * n + col } else { col * k + i }]
                    }))
                }));
            }
        }
        Self {
            k,
            n,
            values: Values::Dense(panels),
        }
    }

    pub fn packed(n: usize, k: usize, group: usize, bytes: &[u8], scale: &[f32]) -> Self {
        assert_eq!(k * n, bytes.len() * 2);
        assert_eq!(scale.len() * group, k * n);
        assert!(n.is_multiple_of(16) && group.is_multiple_of(8) && k.is_multiple_of(group));
        let codes = bytes.as_chunks::<4>().0;
        let mut words = Vec::with_capacity(k * n / 128);
        let mut scales = Vec::with_capacity(k * n / group / 16);
        for out in (0..n).step_by(16) {
            for j in 0..k / group {
                scales.push(std::array::from_fn(|v| {
                    f32x4::from(std::array::from_fn(|c| {
                        scale[(out + 4 * v + c) * (k / group) + j]
                    }))
                }));
            }
            for j in 0..k / 8 {
                words.push(std::array::from_fn(|v| {
                    u32x4::from(std::array::from_fn(|c| {
                        u32::from_le_bytes(codes[(out + 4 * v + c) * (k / 8) + j])
                    }))
                }));
            }
        }
        Self {
            k,
            n,
            values: Values::Q4 {
                words,
                scales,
                group,
            },
        }
    }

    pub fn run(&self, x: &[f32], bias: Option<&[f32]>) -> Vec<f32> {
        let (n, k) = (self.n, self.k);
        let mut dst = vec![0.; x.len() / k * n];
        let mut buffer = Vec::<Panel>::new();
        if matches!(self.values, Values::Q4 { .. }) {
            buffer.resize(k, [f32x4::ZERO; 4]);
        }
        for (panel, start) in (0..n).step_by(16).enumerate() {
            let b = match bias {
                Some(values) => std::array::from_fn(|j| {
                    f32x4::from(
                        <[f32; 4]>::try_from(&values[start + j * 4..start + j * 4 + 4]).unwrap(),
                    )
                }),
                None => [f32x4::ZERO; 4],
            };
            let strip = match &self.values {
                Values::Dense(panels) => &panels[panel * k..(panel + 1) * k],
                Values::Q4 {
                    words,
                    scales,
                    group,
                } => {
                    let packed = &words[panel * k / 8..(panel + 1) * k / 8];
                    let coeff = &scales[panel * k / group..(panel + 1) * k / group];
                    for ((rows, q), s) in buffer
                        .chunks_exact_mut(*group)
                        .zip(packed.chunks_exact(group / 8))
                        .zip(coeff)
                    {
                        for (block, raw) in rows.as_chunks_mut::<8>().0.iter_mut().zip(q) {
                            for (i, item) in block.iter_mut().enumerate() {
                                for j in 0..4 {
                                    // Encode the nibble as the low mantissa bits of 2^23.
                                    let bits = ((raw[j] >> (i as u32 * 4)) & u32x4::splat(15))
                                        | u32x4::splat(0x4b000000);
                                    let v: f32x4 = bytemuck::cast(bits);
                                    item[j] = (v - 8388616.0) * s[j];
                                }
                            }
                        }
                    }
                    &buffer[..]
                }
            };
            project(x, k, strip, b, &mut dst[start..], n);
        }
        dst
    }
}
