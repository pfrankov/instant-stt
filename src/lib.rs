//! Media, speaker analysis and multilingual speech for instant-stt.
#![forbid(unsafe_code)]
#![cfg(any(target_arch = "wasm32", test))]
pub mod audio;
mod cpu;
mod decoder;
mod fbank;
#[cfg(all(target_arch = "wasm32", feature = "giga"))]
mod giga;
#[cfg(feature = "gpu")]
mod gpu;
mod graph;
#[cfg(any(target_arch = "wasm32", test))]
mod speaker;
mod tzf;
mod weights;

use decoder::Decoder;
use fbank::Fbank;
use graph::Plan;
pub use tzf::model_name;
use weights::Weights;
struct Encoder {
    weights: Weights,
    template: Plan,
    #[cfg(feature = "gpu")]
    gpu: Option<gpu::Gpu>,
    #[cfg(feature = "gpu")]
    automatic: bool,
    fallback: Option<String>,
}

impl Encoder {
    async fn load(
        bytes: &[u8],
        language: &str,
        backend: &str,
        #[cfg(feature = "gpu")] startup: Option<Result<gpu::Program, String>>,
    ) -> Result<(Self, Decoder), String> {
        let (weights, decoder) = Weights::load(bytes, language).await?;
        let template = Plan::new(&weights.index, weights::MAX_TIME * 2);
        let mut fallback = None;
        #[cfg(feature = "gpu")]
        let gpu = if backend == "cpu" {
            None
        } else {
            match gpu::bounded(gpu::Gpu::new(&weights, &template, backend, startup)).await {
                Ok(gpu) => Some(gpu),
                Err(e) if backend == "auto" => {
                    fallback = Some(e);
                    None
                }
                Err(e) => return Err(e),
            }
        };
        #[cfg(not(feature = "gpu"))]
        match backend {
            "cpu" => (),
            "auto" => fallback = Some("CPU-only build".into()),
            _ => return Err("GPU support is not compiled in".into()),
        }
        Ok((
            Self {
                weights,
                template,
                fallback,
                #[cfg(feature = "gpu")]
                gpu,
                #[cfg(feature = "gpu")]
                automatic: backend == "auto",
            },
            decoder,
        ))
    }

    fn backend(&self) -> &str {
        #[cfg(feature = "gpu")]
        if let Some(gpu) = &self.gpu {
            return &gpu.name;
        }
        "CPU"
    }

    fn fallback(&self) -> Option<&str> {
        self.fallback.as_deref()
    }

    #[cfg(feature = "gpu")]
    fn gpu_result<T>(&mut self, result: Result<T, String>) -> Result<Option<T>, String> {
        match result {
            Ok(value) => Ok(Some(value)),
            Err(message) if self.automatic => {
                self.gpu = None;
                self.fallback = Some(message);
                Ok(None)
            }
            Err(message) => Err(message),
        }
    }

    async fn encode(
        &mut self,
        features: Vec<f32>,
        prefix: Option<&mut graph::Prefix>,
    ) -> Result<Vec<f32>, String> {
        let plan = self.template.window(features.len() / fbank::BINS);
        #[cfg(feature = "gpu")]
        let mut prefix = prefix;
        #[cfg(feature = "gpu")]
        if let Some(gpu) = self.gpu.as_mut() {
            let keep = prefix.as_mut().map(|p| {
                let rows = p.reusable(&features);
                // Only a completed pass leaves valid device activations.
                p.frames.clear();
                rows
            });
            let run = gpu::bounded(gpu.encode(&plan, &features, keep)).await;
            if let Some(ep) = self.gpu_result(run)? {
                if let Some(prefix) = prefix {
                    prefix.frames = features;
                }
                return Ok(ep);
            }
        }
        Ok(cpu::encode(&plan, &self.weights, features, prefix))
    }
}

#[cfg(target_arch = "wasm32")]
pub mod web;

pub mod media;

#[cfg(test)]
mod english_eval;
