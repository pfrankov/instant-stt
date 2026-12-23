# Instant Voice to Text

[Open the app](https://pfrankov.github.io/instant-stt/) · [How recognition works](#recognition) · [Run locally](#run-locally) · [Benchmarks](docs/benchmarks.md)

Drop an audio or video file onto the page, [record your microphone and device audio](#record-a-conversation) or try one of the two one-hour books. Processing runs on your device. Your recording, transcript, corrections and searches stay in the browser.

https://github.com/user-attachments/assets/e1c7fad0-e86f-4b28-b142-43137c62c42e

The video shows the MacBook Pro run at its original speed. The first words appeared **0.31 seconds** after the click. Both speakers and the word error rate were on screen by **10.44 seconds**. [Watch the GIF and see the full timings](docs/benchmarks.md#browser-demo).

Both computers transcribed the same hour of *White Nights* in Chrome with WebGPU and cached models. Speed is audio length divided by model time.

| Metric | M4 Pro | RTX 4090 |
|---|---:|---:|
| Model time | 9.55 s | 2.63 s |
| Speed | **377×** | **1,369×** |
| WER | 2.20% | 2.20% |

- Watch the conversation appear as people speak. When you stop, keep the transcript and save the WAV.
- Review multiple speakers, rename them and correct individual turns. A single voice reads as one document.
- Click a timestamp to listen, double-click a word to edit it and use **Improve** for another pass. Your manual edits stay in place.
- Search by text or meaning. Copy or save the transcript as TXT with timestamps.

## Record a conversation

Click **Record** and allow microphone access. On supported browsers, the sharing dialog opens at the same time. For a single tab, choose that tab and enable audio sharing. For sound from across the device, select the entire screen and enable **Share system audio** if offered. Available sources depend on your browser and operating system. Cancel the chooser to use just the microphone.

The [browser requires a video track](https://www.w3.org/TR/screen-capture/#dom-mediadevices-getdisplaymedia) to request device audio. The app stops that track immediately. Only sound enters the live transcript, speaker detection and the 16 kHz mono WAV. You can add or disconnect device audio during a recording. **Pause** pauses both inputs.

## Recognition

The recording selector covers **94 languages and regional variants**. English and Russian share one [GigaAM v4 INT4 package](models/README.md) of 49.81 MB. The other 92 choices use their own multilingual speech packages. Only the selected model is requested. [Sources and licenses](NOTICE.md).

The first pass uses WebGPU for the spectrogram, encoder and RNN-T decoder on supported devices. Automatic mode can run the same model on CPU with WebAssembly SIMD. On **Improve**, GigaAM re-encodes the file and searches up to five token histories. On GPU systems the encoder works on the next pair of windows while the CPU scores the current hypotheses. No new weights are required.

The first model download is **80.63 MB for Russian** or **79.97 MB for English**, including speaker detection and a word frequency table. Switching between the two languages reuses the same speech model. The app starts preparing weights when you drag in a file, open the picker, start recording or choose a sample. It verifies downloads before caching them. Semantic search downloads its model only on demand.

Both speaker models come from the same site as the app. If a transfer is interrupted, only that file is retried once during the current transcription. A verified model already saved in your browser is reused.

**WAV, MP3, M4A, FLAC, Ogg Opus, MP4 and MOV** are supported. For MP4 and MOV, use AAC audio. Microphone access requires a secure origin and permission from the browser.

## Run locally

For microphone and device audio together, use the [web app](https://pfrankov.github.io/instant-stt/) or build from source.

**Single HTML file.** [Download instant-stt.html](https://github.com/pfrankov/instant-stt/releases/download/v0.2.0/instant-stt.html) and open it in Chrome. Both examples are built in. While online, choose a recording language and click **Download now**. To save the search model too, open **Models and sample audio**. Reopen the same file in the same browser profile for offline use.

**Local site.** Download the [site and sources](https://github.com/pfrankov/instant-stt/releases/download/v0.2.0/instant-stt-compact.zip), unzip it and run `node scripts/serve.mjs` inside `instant-stt` with Node.js 22 or later. The archive includes the English and Russian speech model. Other models are fetched on first use.

To build from source, use Node.js 24, stable Rust with rustup, curl and a browser with WebAssembly JSPI. Chrome is used in the browser checks. All commands run from this repository's root.

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run build
npm start
```

Open the printed localhost address. The build verifies the [speech model](https://github.com/pfrankov/instant-stt/releases/tag/gigaam-v4-compact-1) and [speaker models](NOTICE.md#speaker-models), caches them under `.cache/` and copies them into `dist/models/`. The web server serves `dist/`. Model inference needs no backend, Python installation, API key or browser extension.

Run `npm run standalone` to build `target/instant-stt.html`. Then run `node tests/browser.mjs --standalone --smoke` to verify that a saved model transcribes and reviews a file on CPU after a disconnected reload.

## Verify

```sh
npm test
cargo test --locked
node tests/browser.mjs --smoke
node tests/browser.mjs
node tests/streams.mjs
node tests/microphone.mjs
node tests/first-voices.mjs
node tests/recording-permissions.mjs
node tests/device-audio.mjs
```

The smoke test uses CPU transcription and interrupts one speaker download locally. The full browser tests use hardware WebGPU. The last five commands require FFmpeg. Pass `--public` to the browser, streams, microphone or device audio test to check Pages.

The device audio test plays one reader through Chrome’s test microphone and the other through a separate local tab. It checks live speaker labels, tab closure and the transcript after reloading the mixed WAV. Run `node tests/device-audio.mjs --public --warm` to measure a recording with saved models. Omit `--warm` to include the first download. [Verification scenarios in Russian](docs/scenarios.ru.md).

Pushes to `main` rebuild, test and publish the site through [GitHub Actions](.github/workflows/pages.yml). The model archive remains a separate asset.
