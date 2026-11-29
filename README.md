# StemShift: AI Instrumental & Lyrics Studio (Chrome extension)

Make a karaoke or practice version of any song playing on YouTube, without leaving the browser.

1. **Capture**: click the StemShift icon on a YouTube video. The studio opens in Chrome's **side panel** right next to the video (**⤢ Expand** moves it, with your audio and edits, into its own tab). It rewinds the video, plays it, and records the tab's audio until it ends. Nothing is downloaded from YouTube. **Fast capture** plays the video at 1.5× or 2× with pitch correction off and slows the recording back down exactly, so a 4-minute song captures in 2–3 minutes.
2. **Separate the stems**: an **AI source-separation model** (UVR MDX-Net Inst HQ 4, run in the browser with ONNX Runtime Web on **WebGPU**) splits the song into an instrumental and a vocal stem automatically, with no frequencies to tune. A **Max quality** option runs the model twice and averages the results to cancel model noise. The original spectral centre-channel DSP is still there as an instant, tunable **Fast** engine.
3. **Mix**: each stem gets its own lane in the studio, with a waveform, a fader, and mute and solo buttons. Bring the vocal back in quietly as a guide for practice, or A/B against the original with one click.
4. **Reshape**: change the pitch (±12 semitones) and fine tune (±50 cents) without changing speed, and the speed (50–150%) without changing pitch. You can also set a target BPM. Bass, mids, treble and reverb are adjustable too. The original key and BPM are detected for you, and the new key and BPM update as you move the sliders.
5. **Lyrics**: **♪ Find lyrics** uses the video's own uploaded subtitles when it has them. Otherwise it looks the song up on [LRCLIB](https://lrclib.net), an open database of time-synced lyrics. Either way, the published timings are lined up with *this* recording using the separated vocal stem: a global offset search, then small per-line corrections. When only plain lyrics exist, Gemini times the known words to the vocals. If nothing is published, it falls back to AI transcription of the vocal stem. Then edit them by hand, or ask AI to clean explicit lines, strengthen rhymes, simplify, translate, or rewrite them on a theme. AI rewrites keep each line's syllable count so they still fit the melody. Lyrics highlight karaoke-style while the music plays.
6. **Export**: download a **1080p karaoke video (MP4)**: the mixer's audio with a music-reactive visual (drifting aurora colours, a neon wave ribbon and spectrum bars driven by the song's own frequencies) and the lyrics on screen with a gradient wipe in time with the music. It's encoded in the browser with WebCodecs (H.264 + AAC). You can also download the mix (WAV), the vocal stem (WAV) and the lyrics (`.lrc` timed to the new speed, or `.txt`), or save lyrics and settings to your Firestore library.

Built for **#BuildHybridAI 2026** (Web/Chrome platform) with **Firebase AI Logic hybrid inference**.

## Who it's for

* Singers and choirs who need a backing track in **their** key. A song written for a tenor can drop 3 semitones for a baritone.
* Musicians practising along at 80% speed, at the same pitch.
* Karaoke hosts and worship teams who need clean lyrics and an instrumental in minutes.
* Language learners and cover artists who want **singable** translations that fit the melody, not literal ones.

## How it uses Firebase AI Logic hybrid inference

All AI calls go through `firebase/ai` (`getGenerativeModel` with `HybridParams`) in [`src/ai.js`](src/ai.js). Each task is routed to the side that suits it, and the UI shows which side actually answered (`response.inferenceSource`) as a **⚡ Gemini Nano · on-device** or **☁ Gemini · cloud** badge.

| Task | Mode | Why |
|---|---|---|
| Lyric rewrites: clean, rhyme, simplify, translate, custom | `PREFER_ON_DEVICE` (user-selectable) | Short text, private (your lyrics stay on the machine), free and offline-capable. Falls back to cloud Gemini when Nano isn't available. |
| AI remix assistant ("slowed + reverb", "put it in G major") → structured settings | `PREFER_ON_DEVICE` | Small structured-output task. Gemini Nano gets a `responseConstraint` and the cloud gets a `responseJsonSchema` from the **same JSON schema**. |
| Timing known lyrics (LRCLIB words-only) to the vocals | `PREFER_IN_CLOUD` | Same audio limitation. Used only when published lyrics have no timestamps. |
| Lyric transcription from the vocal stem (fallback) | `PREFER_IN_CLOUD` | Firebase AI Logic doesn't take audio input on-device yet, so this one task goes to the cloud. Only the 16 kHz mono vocal stem is sent, not the full mix. |

Other hybrid details:

* **Mode switch** in the toolbar (Prefer on-device / Only on-device / Prefer cloud / Only cloud) changes routing live, which makes the hybrid behaviour easy to demo.
* **Gemini Nano status pill.** It shows ready, not downloaded or unavailable. Settings › *Download Gemini Nano* calls `initializeDeviceModel()` from a click (the user activation it needs) and shows download progress.
* **Structured output on both sides.** One JSON schema drives both paths. Rewrites always return exactly one line per input line, so the timestamps stay aligned.
* **Batching.** Rewrites are sent in batches of 24 lines to stay well inside Nano's 9,216-token window.

### Other Firebase products

* **App Check** (required). Extension pages can't load reCAPTCHA under the MV3 content security policy, so this build uses the App Check **debug provider** (debug tokens are accepted for hackathon submissions). The token can be pasted into the Settings dialog, where it is stored in `chrome.storage.local` and never committed.
* **Remote Config**: `cloud_model` and `max_transcribe_minutes`, so the cloud fallback model can be changed without publishing a new extension.
* **Authentication** (anonymous) + **Firestore**: the *Library* stores each user's lyrics and remix settings (never audio) under `users/{uid}/remixes`. See [`firestore.rules`](firestore.rules).

## Setup

Requirements: Node 20+, and desktop Chrome 139+ for on-device AI.

```bash
npm install
cp src/firebase-config.example.js src/firebase-config.js   # then fill it in
npm run build
```

Then go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select `dist/`.

### Firebase project

1. In the Firebase console, create a project and register a **Web app**. Copy its config into `src/firebase-config.js`.
2. Go to **AI Services › AI Logic › Get started** and choose the **Gemini Developer API**.
3. Go to **App Check › Apps › your web app**. Under the overflow menu choose **Manage debug tokens**, then add a token. Paste the same token into StemShift's ⚙ Settings, or into `appCheckDebugToken`. If you leave both empty, the SDK generates a token and prints it in the studio page's DevTools console for you to register.
4. *(Optional)* **Authentication › Sign-in method**: enable **Anonymous**. Create a **Firestore** database and deploy `firestore.rules`.
5. *(Optional)* **Remote Config**: add `cloud_model` (string) and `max_transcribe_minutes` (number).

### On-device Gemini Nano

Turn on `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, restart Chrome, then click **⚙ › Download Gemini Nano** in the studio. Until the model is ready, `PREFER_ON_DEVICE` requests quietly use the cloud.

## Architecture

```
toolbar click ──► background.js ──► opens studio.html?source=<tabId>
studio.js ──get-stream-id──► background (chrome.tabCapture.getMediaStreamId)
          ──getUserMedia(tab)──► AudioWorklet recorder (capture-worklet.js)
          ──► content.js on YouTube: restart & play, "ended" → auto stop
studio.js ──► sep-worker.js (module Worker)
              onnxruntime-web (WebGPU, WASM fallback) + UVR MDX-Net Inst HQ 4 (ONNX)
              mdx.js       5120-point STFT chunks ↔ model tensors, overlap/trim, compensation
              model fetched once from Hugging Face, SHA-256 checked, kept in Cache Storage
studio.js ──► dsp-worker.js (Web Worker)
              separate.js  fast engine: STFT centre-channel separation (L+iR packed FFT)
              stretch.js   WSOLA time-stretch + Catmull-Rom resample → pitch/tempo
              analyze.js   spectral-flux autocorrelation BPM, Krumhansl key
              wav.js       WAV encode, 16 kHz mono for transcription
studio.js ──► Web Audio mixer: two stem lanes → shelf/peak EQ → convolution reverb;
              the same chain in an OfflineAudioContext renders exports
studio.js ──► karaoke.js: per-frame FFT → canvas scene + lyrics → WebCodecs VideoEncoder/AudioEncoder → mp4-muxer
studio.js ──► ai.js (Firebase AI Logic hybrid + App Check + Remote Config + Auth/Firestore)
```

The DSP is dependency-free JavaScript. `npm test` runs synthetic-signal checks:

```
PASS  vocal removed        440Hz ratio 0.000
PASS  panned guitar kept   330Hz ratio 1.000
PASS  bass kept            80Hz ratio 1.000
PASS  pitch +3 st          got 523 Hz (want 523)
PASS  tempo 0.8 keeps pitch
PASS  bpm                  got 128.2
PASS  key                  got A minor
```

On three MUSDB-style clips, the MDX-Net engine raised instrumental SI-SDR above the raw mix in every case and recovered the vocal stem at 6–12 dB SI-SDR.

## Honest limitations

* The AI engine needs a one-time 59 MB model download, after which it works offline. On the integrated laptop GPU it was tested on, a song takes about 1.5× its own length to separate (a 2-minute track took about 3 minutes); a discrete GPU is faster. Without WebGPU it falls back to single-threaded WASM, which is far slower; use the Fast engine there. Very wet reverb tails and doubled backing vocals can leave faint traces, as with any separation model.
* Fast capture at 1.5× or 2× drops detail above about 14.7 kHz or 11 kHz respectively. Use 1× for the cleanest result.
* The separation model (UVR MDX-Net Inst HQ 4, from the Ultimate Vocal Remover project) is downloaded at runtime and isn't part of this repository.
* Audio input isn't supported on-device by Firebase AI Logic yet, so transcription needs the cloud.
* Lyrics lookup sends only the song title, artist and length to LRCLIB, never audio. YouTube subtitles are read from the bound tab: StemShift briefly toggles CC so the player fetches them with its own token, then restores your CC setting. Only uploader-provided subtitles are used, not auto-generated ones.
* Use it for personal practice, karaoke and study, and respect the rights of the music's owners and YouTube's terms.

## License

Apache 2.0. See [LICENSE](LICENSE).
