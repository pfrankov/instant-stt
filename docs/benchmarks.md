# Measuring Instant Voice to Text

The WER above a sample transcript reflects the words currently shown. A book is used only for scoring. The recording builds its own word history as it runs. The personal dictionary is excluded from the book examples. Uploaded files do not have an attached reference, even if their names match a book.

Click WER to show a **separate native CUDA benchmark**. It is fixed across browsers and does not predict this browser's speed.

## Native comparison

All four models processed the same 3,600 seconds per language on an RTX 4090, with no prompt, speaker analysis or saved vocabulary. Timing starts with decoded 16 kHz mono PCM and ends at the transcript. Each cell shows the median of three warmed measurements and WER. [Individual measurements and hashes](cuda.csv).

| Model | Russian | English |
|---|---:|---:|
| GigaAM v4 INT4 · CUDA | **810 ms · 4,445×** · 2.35% | **808 ms · 4,458×** · 2.49% |
| Parakeet TDT v3 · NeMo | 5.06 s · 4.75% | 4.67 s · 2.40% |
| GigaAM v4 · PyTorch | 5.45 s · **2.00%** | 7.35 s · 3.36% |
| Whisper large-v3-turbo · whisper.cpp | 88.00 s · 3.63% | 69.53 s · **2.31%** |

The INT4 row uses the [bilingual checkpoint](../models/README.md) with the native CUDA implementation, batch four, GPU RNN-T prediction and FP16 projections expanded at load. The other rows retain the original native runs on the same PCM. The [PyTorch model](https://huggingface.co/ai-sage/GigaAM-v4/tree/9fe3ebf50c9e0cce5eed60d546938632238b6a96) used its own long-form segmentation. The rows compare complete implementations. Quantization alone does not explain their speed difference.

## Browser checks

Build the site, then run `EVIDENCE=.cache/results node tests/browser.mjs`. Add `--public` to check Pages. The check opens each real example, saves its timestamped text, runs **Improve**, scores the revised text and restores the original. The displayed rate is audio duration divided by active speech processing time. It excludes downloading weights, media decoding, speaker clustering and export.

WER is word edit distance divided by reference word count. The [scorer](../web/wer.js) applies NFKC normalization, lowercases the text, treats `ё` as `е` and compares runs of letters and numbers. Russian has 7,603 reference words and English has 9,315. The benchmark test checks both references, hashes and medians. [Audio and reference provenance](../NOTICE.md#one-hour-recordings).
