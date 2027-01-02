# Measuring Instant Voice to Text

## Browser demo

![Instant Voice to Text on a MacBook Pro with M4 Pro transcribes White Nights at 377× real time, then jumps to the second reader at 28:18.](https://github.com/user-attachments/assets/17c187fb-fb28-4d74-89a9-8b4e47e2093b)

The [video with sound](https://github.com/pfrankov/instant-stt#instant-voice-to-text) and GIF show the median of three recorded first passes on a MacBook Pro with an Apple M4 Pro, 16 GPU cores and 24 GB of unified memory. Model times were 9.51, 9.55 and 9.66 seconds. The RTX 4090 timings come from the original Windows recording. Both machines used the same hour of *White Nights* in Chrome 159 with WebGPU and cached English models (79.97 MB).

The [speed multiplier](../README.md#instant-voice-to-text) uses active recognition time. The timings below start when the user clicks **Transcribe sample** and end when each result first appears on screen.

| Timing | M4 Pro | RTX 4090 |
|---|---:|---:|
| First words | 0.31 s | 0.38 s |
| Both speakers | 10.41 s | 4.12 s |
| WER shown | 10.44 s | 4.17 s |

The exported transcripts matched word for word and had identical timestamps. They differed by two commas. Each had 205 word errors against 9,315 reference words (**2.20% WER**).

[White Nights on LibriVox](../NOTICE.md#one-hour-recordings) was read by Jennifer Anne Shivel and Bill Boerst. The video uses [Cosmic Glow by Andrewkn](https://freesound.org/people/Andrewkn/sounds/391438/) (CC0).

## TinyASR English update

The new English-only TinyASR 0.2.0 model makes **52.5% fewer word errors** on this same hour of *White Nights*. The Lite app was tested in Chrome 159 on the M4 Pro, using WebGPU, greedy decoding, cached models, and no language-model ranking or speaker analysis. The speed is the median of three alternating warmed runs, including punctuation and casing for the new model.

| Model | WER | Word errors | Speed |
|---|---:|---:|---:|
| Previous EN/RU/UK | 4.72% | 440 | **1024×** |
| TinyASR 0.2.0 English | **2.24%** | **209** | 459× |

Disabling only the punctuation/casing pass in a separate diagnostic increased the new model to 641× with unchanged WER. Formatting accounts for about 28% of the new active recognition time. The native acoustic-only CPU path produced the same word-error counts. The new English checkpoint restores punctuation and casing as well. Russian and Ukrainian still use the same checkpoint; the desktop Auto/GigaAM route is unchanged. [Measurements and hashes](tinyasr-english.json).

### Faster English formatting

The same English model now distributes punctuation and casing across a bounded pool of CPU workers as the GPU processes the next windows. The first paragraph, live transcription, acoustic computation, and Improve's word ranking and boundary checks are unchanged.

On the M4 Pro, the median of three alternating warmed runs of English recognition with punctuation and casing (without ranking or speaker analysis) rose from **484× to 608×**. In a separate pair using the real app's ranking and speaker analysis, Fast rose from 417× to 551× and Improve from 344× to 392×. On the RTX 4090, three paired runs with an already warmed worker gave these median speeds:

| Mode | Before | With pool | WER |
|---|---:|---:|---:|
| Fast | 452× | **1666×** | 2.21% |
| Fast (same worker, second file) | 460× | **1952×** | 2.21% |
| Improve | 368× | **644×** | 2.14% |

Fast made 206 word errors and Improve made 199 on both devices; all text, timestamped cues and speaker turns matched within each mode and device. [Measurements](tinyasr-english-pnc-pool.json).

Run `npm run build:lite && node tests/pnc-browser.mjs --lite` on a WebGPU desktop to verify the cached worker, pool reuse, both app modes and worker cleanup.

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

Run `npm run build` and then `EVIDENCE=.cache/timings node tests/browser.mjs --benchmark` on an idle machine. For each book the test warms the model once, then runs three first passes with speaker detection. It checks WER against each exported TXT and prints the median model time, time to first text and time to the displayed score. The last two measure DOM updates from the sample click. Use `--public` to measure the deployed site. Keep Chrome, the computer and its power mode the same when comparing builds.

Build the site, then run `EVIDENCE=.cache/results node tests/browser.mjs`. Add `--public` to check Pages. The check opens each real example, saves its timestamped text, runs **Improve**, scores the revised text and restores the original. The displayed rate is audio duration divided by active speech processing time. It excludes downloading weights, media decoding, speaker clustering and export.

WER is word edit distance divided by reference word count. The [scorer](../web/wer.js) applies NFKC normalization, lowercases the text, treats `ё` as `е` and compares runs of letters and numbers. Russian has 7,603 reference words and English has 9,315. The benchmark test checks both references, hashes and medians. [Audio and reference provenance](../NOTICE.md#one-hour-recordings).
