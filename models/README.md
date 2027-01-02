# Speech checkpoints

## TinyASR

The [multilingual catalogue](languages.json) covers all 94 language choices. The English `en.tzf.gz` is the new TinyASR 0.2.0 Zapformer checkpoint (35,370,459 bytes compressed, 39,890,767 bytes unpacked), including its own punctuation and capitalization model. The English choice uses the model's US dialect. Russian and Ukrainian keep using `en-ru-uk.tzf.gz` (33,400,935 bytes compressed, 38,257,705 bytes unpacked). The build verifies both hashes and publishes both archives next to the application. Lite uses TinyASR on all devices; the automatic runtime uses it on phones, tablets, CPU and computers without suitable WebGPU support. GigaAM remains the automatic desktop choice for English and Russian.

## GigaAM v4

On compatible desktop GPUs, English and Russian share one GigaAM v4 E2E RNN-T checkpoint. The speech archive is 49,811,373 bytes. Download the [versioned model release](https://github.com/pfrankov/instant-stt/releases/tag/gigaam-v4-compact-1). The [manifest](gigaam.json) pins the byte count and SHA-256 for both the transfer and the unpacked checkpoint.

The upstream [model and tokenizer](https://huggingface.co/ai-sage/GigaAM-v4/tree/9fe3ebf50c9e0cce5eed60d546938632238b6a96) are distributed under the [MIT license](GIGAAM-LICENSE). The SHA-256 of the source `model.safetensors` is `2c38690c38edbd9dfc2190f1a2dacdcfbea2a692078457fc145a6034c031840a`. Only the E2E head is used.

## Weight layout

The encoder uses narrower feed-forward layers and mixed precision. Of the 189,668,124 scalar values in the tensor map, 183,918,592 use four-bit codes. A group of up to 1,024 weights shares a half-precision scale. Each learned input scale also applies to the corresponding column. WebGPU and the CPU apply that scale to the activation before multiplying. The more sensitive projections use eight-bit codes. Biases, normalizers and filters use floating point.

## Transfer and verification

The `IVTLAN15` container holds one byte-coded rANS panel per quantized matrix. Two four-bit codes share a byte, lower nibble first. The metadata stream starts with the `GIGA4Q01` checkpoint header, followed by separate low and high bytes of the remaining parameters. DEFLATE compresses that stream. [The decoder](../web/giga/archive.js) restores the model byte for byte in a worker. The verified unpacked file occupies 98,931,888 bytes. The service caches it for both languages. **Improve** uses the same weights.

## Calibration

We used training audio to estimate the sensitivity of each block and allocate hidden units and precision. Calibration combines acoustic features and token probabilities from frozen GigaAM teachers with human transcriptions from the training partitions of FLEURS and LibriSpeech. We aligned the text to speech with an RNN-T forward-backward computation. The training data included clean speech and low-bitrate Opus. The [source notes](../NOTICE.md) identify the recordings and licenses. The two demonstration recordings, their transcripts and all evaluation splits were excluded from fitting. We used development results to compare variants. Multiple candidates were checked on the test sets.
