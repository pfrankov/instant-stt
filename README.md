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

The home screen shows the selected model and the size of the remaining download. Click **Download now** to prepare it, or start with a recording. The app chooses the speech engine before requesting any weights.

| Device or mode | English and Russian | English download | Russian download |
|---|---|---:|---:|
| Phone, tablet, CPU mode or limited GPU | TinyASR | 65.53 MB | 64.22 MB |
| Computer with a suitable WebGPU device | GigaAM v4 INT4 | 79.97 MB | 80.63 MB |

The totals include speaker detection and the language’s word list. TinyASR uses a dedicated English model and a shared Russian–Ukrainian model. GigaAM shares one English–Russian checkpoint. Switching languages downloads only the missing files; already saved speaker models are reused. **Improve** reuses the selected engine and weights. Semantic search downloads its model on demand.

The [device check](web/acceleration.js) looks for a hardware WebGPU adapter, half precision and the buffer and workgroup limits required by the encoder. This includes supported Macs using Metal through WebGPU. TinyASR can use WebGPU or WebAssembly SIMD on CPU. The other 92 languages and regional variants use multilingual speech models on all devices. [Model details](models/README.md) · [Sources and licenses](NOTICE.md)

Both speaker models come from the same site as the app. If a transfer is interrupted, only that file is retried once during the current transcription. A verified model already saved in your browser is reused.

**WAV, MP3, M4A, FLAC, Ogg Opus, MP4 and MOV** are supported. For MP4 and MOV, use AAC audio. Microphone access requires a secure origin and permission from the browser.

## License

The app and its TinyASR engine use the [Apache License 2.0](LICENSE).
See [third-party licenses and credits](NOTICE.md) for the model weights, word lists, recordings and fonts.

## Usage statistics on the public demo

The GitHub Pages app sends a small set of usage events to PostHog EU. Open **Models & privacy** in the footer to turn off **Share usage statistics**. The app also respects Global Privacy Control and Do Not Track. The portable HTML files, local builds and self-hosted copies do not send usage events.

The reports count page views, referring sites by category, selected controls and transcription starts, completions, cancellations and failures. They distinguish recording and UI languages, device class, input method, initial and improved passes, CPU or WebGPU, audio length range and processing speed. Speed uses the same active model time as the on-screen multiplier. A random tab ID groups events within a visit. Counts of distinct visits are estimates of usage, not an exact count of people.

[The event sender](web/analytics.js) accepts only known labels. For the two X launch links it records `utm_source=x`, `utm_medium=social`, `utm_campaign=instant_stt_launch` and `utm_content` of `zero_bytes` or `read_this_mono`. It never sends the query string, other parameters, referring URLs, audio, file names, transcripts, search queries, dictionary entries or raw keystrokes. Session replay, person profiles and geography enrichment are disabled. The PostHog project discards client IP addresses.

The X report counts browsers per post. Each browser stores three yes/no flags per post in local storage for the first visit, initial transcription start and first successful completion. These events carry `first_for_post=true`. A cancelled attempt counts as a start. Repeats and **Improve** do not add conversions. Turning off statistics clears the flags. Separate devices, private browsing and clearing storage can count a person again. The reports exclude automated tests.

## Run locally

| Build | Portable HTML | Site and sources | Start after unzipping |
|---|---|---|---|
| Automatic | [HTML](https://pfrankov.github.io/instant-stt/instant-stt.html) | [ZIP](https://pfrankov.github.io/instant-stt/instant-stt.zip) | `node scripts/serve.mjs` |
| Lite · TinyASR only | [HTML](https://pfrankov.github.io/instant-stt/instant-stt-lite.html) | [ZIP](https://pfrankov.github.io/instant-stt/instant-stt-lite.zip) | `node scripts/serve.mjs --lite` |

**Single file.** Save the HTML link to disk and open it in a browser with WebAssembly JSPI. Both examples are built in. While online, select the recording language and processing mode, then click **Download now**. To save the search model too, open **Models** and click **Download** next to **Semantic search**. Use the same file, mode and browser profile offline.

**Local site.** Unzip the archive and run the command above inside `instant-stt` with Node.js 22 or later. Both archives include speaker detection and their English, Russian and Ukrainian speech weights. [Verify the downloads](https://pfrankov.github.io/instant-stt/SHA256SUMS.txt).

To build from source, use Node.js 24, stable Rust with rustup, curl and a browser with WebAssembly JSPI. Chrome is used in the browser checks. All commands run from this repository's root.

```sh
rustup target add wasm32-unknown-unknown
npm ci
npm run build
npm start
```

Open the printed localhost address. The build verifies the [speech](models/README.md) and [speaker](NOTICE.md#speaker-models) models and caches them under `.cache/`. The automatic site in `dist/` serves separate WASM modules and workers. A recording loads only the selected pair.

Run `npm run build:lite` and `npm run start:lite` to serve `dist-lite/`. This build skips GigaAM entirely. The corresponding single-file commands are `npm run standalone` and `npm run standalone:lite`. Both write to `target/`.

## Verify

```sh
npm test
cargo test --locked
node tests/browser.mjs --smoke
node tests/browser.mjs --lite --smoke
node tests/model-selection.mjs
node tests/analytics-browser.mjs
node tests/browser.mjs
node tests/browser.mjs --mobile
node tests/streams.mjs
node tests/microphone.mjs
node tests/first-voices.mjs
node tests/recording-permissions.mjs
node tests/device-audio.mjs
```

The smoke test uses CPU transcription and interrupts one speaker download locally. The selection test controls the reported GPU capabilities and verifies actual model downloads and cache reuse. The full browser tests use hardware WebGPU. The mobile test uses a phone browser profile. Its timings reflect the host computer. The last five commands require FFmpeg. Pass `--public` to the browser, streams, microphone or device audio test to check Pages.

The device audio test plays one reader through Chrome’s test microphone and the other through a separate local tab. It checks live speaker labels, tab closure and the transcript after reloading the mixed WAV. Run `node tests/device-audio.mjs --public --warm` to measure a recording with saved models. Omit `--warm` to include the first download. [Verification scenarios in Russian](docs/scenarios.ru.md).

The analytics browser test runs the real CPU worker with a local test endpoint. It verifies the event payloads, keyboard activation, file inputs, cancellations and opt-out. Public performance tests use the privacy signal to avoid counting benchmark runs.

Pushes to `main` rebuild, test and publish the site, both HTML files, ZIPs and checksums through [GitHub Actions](.github/workflows/pages.yml).

The Pages deployment adds the public `POSTHOG_PROJECT_TOKEN` repository variable only after the downloads are packaged. The token must be an ingestion token prefixed with `phc_`. Never put a personal or secret API key in the web client.
