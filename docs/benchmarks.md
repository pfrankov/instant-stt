# Measuring Instant Voice to Text

## Browser demo

![Instant Voice to Text transcribes White Nights, finds two speakers, jumps to the second voice at 28:18 and saves a timestamped transcript.](https://github.com/user-attachments/assets/48a9a089-e500-49e1-b689-ff05b42a8157)

The [video with sound](https://github.com/pfrankov/instant-stt#instant-voice-to-text) shows a single first pass in Chrome 159 on Windows with WebGPU on a GeForce RTX 4090. The English models (79.97 MB) were already cached. The video keeps the full processing interval at normal speed.

The first words appeared **0.38 s** after the click. The app showed both speakers at **4.12 s** and the score at **4.17 s**. Active speech recognition took **2.63 s** for 3,600 seconds of audio, or **1,369× real time**. The exported TXT had 205 word errors against 9,315 reference words (**2.20% WER**).

[White Nights on LibriVox](../NOTICE.md#one-hour-recordings) was read by Jennifer Anne Shivel and Bill Boerst. The video uses [Cosmic Glow by Andrewkn](https://freesound.org/people/Andrewkn/sounds/391438/) (CC0).

## Scoring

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
