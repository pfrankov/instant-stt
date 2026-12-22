# Speech checkpoints

The Russian and English transcriber uses a single bilingual GigaAM v4 E2E RNN-T checkpoint. The compact archive is a [versioned release asset](https://github.com/pfrankov/instant-stt/releases/tag/gigaam-v4-int4-1). Both the archive and the decompressed bytes must match [the manifest](gigaam.json). No weights are embedded in application code.

The upstream [model and tokenizer](https://huggingface.co/ai-sage/GigaAM-v4/tree/9fe3ebf50c9e0cce5eed60d546938632238b6a96) are distributed under the [MIT license](GIGAAM-LICENSE). The SHA-256 of the source `model.safetensors` is `2c38690c38edbd9dfc2190f1a2dacdcfbea2a692078457fc145a6034c031840a`. Only the E2E head is used.

The `s1024` profile retains 230,711,296 of 236,337,948 parameter values at four bits. Each group of up to 1,024 weights shares a half-precision scale. Sensitive matrices use eight bits. Small biases, normalizers and filters use floating point. The lower nibble is first. The first 65,536 bytes contain the `GIGA4Q01` signature, a little-endian JSON length and the tensor map with tokenizer pieces. The license is embedded in the header.

Calibration uses acoustic second moments from 48 eight-second crops of each Russian and English [FLEURS development split](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data), without transcripts. The demonstration recordings and test split did not enter calibration. The release freezes the exact rounded values.
