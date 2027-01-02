# Sources and licensing

instant-stt is distributed under the [Apache License 2.0](LICENSE).
Third-party models, data and other components retain the terms listed below.
This is an independent application derived from [Pavel Frankov's original browser app and multilingual engine](https://github.com/pfrankov/tinyasr-gpu/tree/2c09164fa82a1f4d982386d607ae66af60fe6073).
The modified sources are available at [pfrankov/instant-stt](https://github.com/pfrankov/instant-stt).

## GigaAM v4

For Russian and English on supported desktop GPUs, the automatic build uses a four-bit E2E RNN-T adaptation of [GigaAM v4](https://huggingface.co/ai-sage/GigaAM-v4/tree/9fe3ebf50c9e0cce5eed60d546938632238b6a96).
The original notice also accompanies the checkpoint and the automatic standalone build.

The compact checkpoint uses the Russian and English training audio from
[Google FLEURS](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data),
[Conneau et al., 2022](https://arxiv.org/abs/2205.12446), licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), and separate
[LibriVox recordings](models/recordings.tsv) marked as public domain.
We used resampled and Opus-encoded excerpts for calibration and distillation.
We also used annotated training speech from Google FLEURS and
[LibriSpeech train-other-500](https://www.openslr.org/12/) by Vassil Panayotov,
Guoguo Chen, Daniel Povey and Sanjeev Khudanpur, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The [data revision](https://huggingface.co/datasets/openslr/librispeech_asr/tree/71cacbfb7e2354c4226d01e70d77d5fca3d04ba1/other/train.500)
identifies the original audio and transcripts. We resampled clips, simulated
low-rate Opus, tokenized the transcripts and aligned them with the audio.
We excluded the test readers and books from the LibriSpeech training subset.
The checkpoint contains neither recordings nor a dictionary of their words.

MIT License

Copyright (c) 2026 Giga

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## TinyASR multilingual speech models

The Rust and WebAssembly engines use the Zipformer2 and Zapformer checkpoints
from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr/tree/1aeee83863b9fd795a8b994965d379735dfdab67).
The [upstream license](https://github.com/dkaraush/tinyasr/blob/1aeee83863b9fd795a8b994965d379735dfdab67/README.md#license)
covers the library and the files in its models directory under Apache 2.0. The automatic and
Lite sites distribute unchanged copies of `en.tzf.gz` and `en-ru-uk.tzf.gz` under
content-addressed filenames. The browser requests the selected file on demand.
The embedded TZF8 punctuation/capitalization model uses the official `tinyasr`
0.2.0 Rust crate under Apache 2.0.

TinyASR was trained primarily on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3)
by ESPnet ([CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)).
See the dataset card for individual recording credits. [kotib.ai](https://kotib.ai/)
contributed data collection and evaluation for the Uzbek model. Upstream uses
[Silero VAD](https://github.com/snakers4/silero-vad) under MIT.

On 2026-12-16 we adapted the [filter bank](https://github.com/dkaraush/tinyasr/blob/fe093cb214523821999dc66caca0a5ba0d87c07e/src/fbank.rs)
for four-frame SIMD processing. The checkpoint parser, language masking,
decoder, position bases and computation graphs draw on the upstream
[model](https://github.com/dkaraush/tinyasr/blob/fe093cb214523821999dc66caca0a5ba0d87c07e/src/model.rs)
and [Zapformer](https://github.com/dkaraush/tinyasr/blob/fe093cb214523821999dc66caca0a5ba0d87c07e/src/zapformer.rs)
implementations, adapted for packed weights, WGSL and WASM. The optional
word timing in the browser uses the upstream [emission timing convention](https://github.com/dkaraush/tinyasr/blob/fe093cb214523821999dc66caca0a5ba0d87c07e/src/text.rs)
with a 40 ms frame and a 320 ms lag adjustment. Word boundaries and offsets
are computed separately for each language using Intl.Segmenter.

The speech, speaker and search weights are fetched as separate, verified assets.
See [the multilingual manifest](https://github.com/pfrankov/instant-stt/blob/main/models/languages.json)
and [the GigaAM model notes](https://github.com/pfrankov/instant-stt/blob/main/models/README.md).

## Word ranking

The language-specific Bloom filters use frequency data from Robyn Speer's
[wordfreq 3.1.1](https://pypi.org/project/wordfreq/3.1.1/). The separate
data files are distributed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
They include data from OpenSubtitles and the freely available SUBTLEX lists
by Marc Brysbaert and colleagues. See [full credits and changes](https://github.com/pfrankov/instant-stt/blob/main/ranking/README.md).

We fitted the comparison coefficients on alternative readings of the
Russian, English and Ukrainian training splits of [Google FLEURS](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data),
[Conneau et al., 2022](https://arxiv.org/abs/2205.12446), licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The browser receives
four rounded coefficients. No training audio or transcript is bundled.

## Speaker models

Instant Voice to Text downloads the following files when preparing models
or processing a valid recording for the first time. The SDK loads them for
joint transcription, a standalone speaker run or explicit preparation.
The [manifest](https://github.com/pfrankov/instant-stt/blob/main/web/voice-models.js)
pins the revisions, sizes and SHA-256 digests. The build verifies the two
unchanged checkpoints and places them in `dist/models/`. The browser loads
them from the app's origin on demand. The Rust and WGSL code implements
the inference graphs directly.

- Voice activity and local speaker tracks use the MIT-licensed
  [ONNX Community export](https://huggingface.co/onnx-community/pyannote-segmentation-3.0/tree/733a93b6473d019a773298e08cefa686894b1854/onnx)
  of [pyannote segmentation 3.0](https://huggingface.co/pyannote/segmentation-3.0)
  by Hervé Bredin and contributors. The file is `onnx/model.onnx`, 5,986,908 bytes.
  See the included [MIT license](models/PYANNOTE-LICENSE).
- Speaker embeddings use [TitaNet-S Optimized and Tuned](https://huggingface.co/notaneimu/titanet-s-optimized-onnx/tree/283246c06875a204ea6cc47d39576a4c090bbe75),
  `titanet-s-tuned.onnx`, 23,844,247 bytes. ONNX rewrites and fine-tuning
  copyright 2026 notaneimu. Derived from [NVIDIA NeMo TitaNet-S 1.19.0](https://catalog.ngc.nvidia.com/orgs/nvidia/nemo/models/titanet_small),
  copyright NVIDIA Corporation and contributors. See the included
  [NOTICE](models/TITANET-NOTICE) and [Apache License 2.0](models/TITANET-LICENSE).

## Transcript search

On the first eligible query or an explicit offline save, the app downloads
one static embedding table and its WordPiece vocabulary from Hugging Face
for the recording language. The [manifest](https://github.com/pfrankov/instant-stt/blob/main/web/search-models.js)
pins each revision, byte length and SHA-256 hash. The app reads the data
files directly. It does not load executable code from model repositories.

- Russian uses [StaRSE by BorisTM](https://huggingface.co/BorisTM/starse/tree/631d686dfb773e745f234b7cff6b95636db35626),
  a binary sign table with per-token norms, under [Apache 2.0](https://huggingface.co/BorisTM/starse/blob/631d686dfb773e745f234b7cff6b95636db35626/LICENSE.txt).
- English uses Minish's [blink-8M-int8](https://huggingface.co/minishlab/blink-8M-int8/tree/77b76fc18377f652b55eced0e361fe17f72ea71d),
  released under the [MIT license](https://huggingface.co/minishlab/blink-8M-int8).
- Other supported languages use [Univo's 128-dimensional INT8 version](https://huggingface.co/univo-models/static-similarity-mrl-multilingual-int8-128/tree/ee7c2cb71e6948246b2bf45ef47083d215d69f2a)
  of [Sentence Transformers' multilingual static similarity model](https://huggingface.co/sentence-transformers/static-similarity-mrl-multilingual-v1),
  under [Apache 2.0](https://huggingface.co/univo-models/static-similarity-mrl-multilingual-int8-128/blob/ee7c2cb71e6948246b2bf45ef47083d215d69f2a/LICENSE).

## One-hour recordings

LibriVox
[releases its recordings into the public domain in the US](https://librivox.org/pages/public-domain/)
and notes that their status can vary elsewhere.

- `web/example.opus` is a continuous hour from Ivan Goncharov’s
  [*Обыкновенная история*](https://librivox.org/obyknovennaya-istorya-by-ivan-goncharov/)
  read in Russian by tovarisch. The cut spans 00:00:09.300–01:00:09.300 of
  [Part Two, Chapter IV](https://archive.org/download/obyknovennayaistorya_1912_librivox/obyknovennayaistoriya_10_goncharov_128kb.mp3).
- `web/example-en.opus` uses Fyodor Dostoevsky’s *White Nights* in [the English translation by Constance Garnett](https://librivox.org/white-nights-other-stories-by-fyodor-dostoyevsky/).
  We joined 00:00:39.000–00:28:55.800 of [First Night](https://archive.org/download/white_nights_1012_librivox/whitenights_01_dostoyevsky.mp3)
  read by Jennifer Anne Shivel and 00:00:28.800–00:32:12.000 of [Second Night](https://archive.org/download/white_nights_1012_librivox/whitenights_02_dostoyevsky.mp3)
  read by Bill Boerst. The cuts omit the introductions and credits.

Each clip contains 57,600,000 mono PCM16 samples at 16 kHz before Opus
encoding (voice, VBR, 60 ms packets, three-second Ogg pages). The target bit rate
is 5.6 kbit/s for Russian and 6 kbit/s for English. The website fetches only the selected clip on request. The standalone
HTML embeds both clips. The player derives its waveform from 100 ms blocks of
decoded audio. The SDK contains neither recording.

To reproduce the clips and verify SHA-256 of the sources and outputs, use
FFmpeg 9.0.2, libopus 1.6.1 and Python 3.12.

```sh
python3 scripts/verify_demo.py --language ru obyknovennayaistoriya_10_goncharov_128kb.mp3
python3 scripts/verify_demo.py --language en whitenights_01_dostoyevsky.mp3 whitenights_02_dostoyevsky.mp3
```

### Reference words for the two demos

The files `web/example.wer.json` and `web/example-en.wer.json` contain a vocabulary
and word indices for the public-domain prose read in each clip. The references
use the following editions.

- Ivan Goncharov, *Обыкновенная история*, [Part Two, Chapter IV](https://ilibrary.ru/text/5381/p.10/index.html)
  from Alexey Komarov’s Internet Library. The excerpt starts after the introduction
  and ends at the sentence ending in «отца Лизы». The reader expands «и т. п.»
  at 25:11. The reference spells out the phrase and retains the book’s proper names.
- English translation by Constance Garnett, *White Nights and Other Stories*,
  [electronic edition 36034](https://www.gutenberg.org/ebooks/36034).
  The reference excludes the ebook header, footer and editorial material.

The [reference builder](https://github.com/pfrankov/instant-stt/blob/main/scripts/demo_references.py)
uses the same normalization as the corpus scorer. It removes footnotes and
keeps the words between the audio cuts. Only the WER worker reads these
sequences. They supply no terms to the speech decoder or personal dictionary.
To verify the exact source snapshots and generated files from the repository root,
run these commands with Python 3.12 or later.

```sh
mkdir -p .cache/demo
curl -fsSL https://ilibrary.ru/text/5381/p.10/index.html -o .cache/demo/ru.html
curl -fsSL https://www.gutenberg.org/cache/epub/36034/pg36034.txt -o .cache/demo/en.txt
python3 -B scripts/demo_references.py .cache/demo --check
```

## Test fixtures

`tests/fixtures/ru.wav` is from [Google FLEURS, Russian development set](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd/data/ru_ru),
[Conneau et al., 2022](https://arxiv.org/abs/2205.12446), licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Source file `dev/8613300018964988460.wav`, sentence 1607. Original SHA-256
`35191bb584e6bcb3ae4f26f7bd5449d8d570c044608c930a998206ad21c0e7f5`.
Converted from float WAV to 16-bit PCM, preserving all 86,400 mono samples
at 16 kHz. This test fixture is excluded from the web distribution.

## Interface font

Onest variable font, Latin and Cyrillic subsets. Copyright 2021 The Onest
Project Authors (https://github.com/simpals/onest). Distributed under the
SIL Open Font License 1.1, from
[Fontsource Onest 5.3.2](https://www.npmjs.com/package/@fontsource-variable/onest/v/5.3.2).
The website includes `fonts/OFL.txt` alongside the fonts. The standalone
HTML includes the same notice.

`tests/fixtures/en.opus` contains the first 12 seconds of the same public-domain English demonstration recording described above, copied without re-encoding for browser model smoke tests.
