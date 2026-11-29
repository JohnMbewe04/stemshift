# #BuildHybridAI 2026: submission kit

**Deadline:** Nov 30, 2026, 5:00 PM EST. **Platform:** Web (Chrome), Chrome extension.

## Checklist (from the official requirements)

- [ ] Public GitHub/GitLab repo with this code, and an **Apache-2.0 LICENSE shown in the repo's About section** (add "Apache-2.0" as the license there).
- [ ] Firebase AI Logic is imported and called at runtime: `src/ai.js` (`getAI`, `getGenerativeModel` with `InferenceMode`, `generateContent`, `initializeDeviceModel`).
- [ ] App Check on (debug token). Never commit the token: `src/firebase-config.js` is git-ignored.
- [ ] Demo video, **3 minutes or less**, public on YouTube, in English. It must show the extension running in Chrome.
- [ ] Text description (draft below): how Firebase AI Logic is used, features, value proposition.
- [ ] Platform selected: **Web (Chrome)**.
- [ ] Optional: a judging link. Zip `dist/` and attach it to a GitHub release, or publish an unlisted Chrome Web Store item.

## Demo video script (about 2:45)

| Time | Show | Say |
|---|---|---|
| 0:00 | A YouTube song playing | "You want to sing this, but in your key, at your pace, with lyrics you can actually use. StemShift does it inside Chrome." |
| 0:15 | Click the icon; the studio opens; pick 2× and "Capture from start"; the meter moves | "One click binds the studio to the tab. Fast capture records it at double speed and slows it back down exactly. Nothing is downloaded." |
| 0:40 | "Separating on WebGPU"; the stem lanes fill in; solo vocals, then instrumental; A/B original | "A neural separation model runs right in the browser on the GPU. No frequencies to tune: you get a clean instrumental and a vocal stem." |
| 1:00 | Detected key and BPM; Pitch -3; Speed 85%; key label changes | "Key and tempo are detected. Drop it three semitones for a baritone and slow it down. Pitch and speed are independent." |
| 1:20 | Type "slowed + reverb, in A minor" into the AI remix assistant; **⚡ on-device** badge | "The remix assistant runs on Gemini Nano on-device through Firebase AI Logic, using structured JSON output." |
| 1:40 | ♪ Find lyrics; source line "from LRCLIB, lined up with the vocals"; karaoke highlight | "StemShift finds the real lyrics, from the video's subtitles or LRCLIB, and lines them up with the isolated vocals. If a song isn't published anywhere, Gemini transcribes the vocal stem in the cloud." |
| 2:05 | Select lines → "Clean explicit"; syllable counts 8/8; then Translate → Spanish | "Editing lyrics is private and runs on-device. Rewrites keep the syllable count so they still fit the melody." |
| 2:25 | Switch mode to "Only cloud" and run one rewrite; the badge flips to cloud | "One SDK, one code path. The model runs locally when it's there and in the cloud when it isn't." |
| 2:35 | Export the karaoke MP4 and play a few seconds of it | "Export a karaoke video with the lyrics on screen, or WAV and .lrc. Practice-ready in minutes." |

## Description draft

**StemShift** turns any song playing on YouTube into a practice-ready backing track with editable lyrics, inside a Chrome extension.

**What it does**
- Captures a YouTube tab's audio (in real time or 2× faster) and splits it into instrumental and vocal stems with a neural separation model (UVR MDX-Net) running locally on WebGPU via ONNX Runtime Web. A studio mixer gives each stem a lane with a fader, mute and solo.
- Detects the key and BPM. Pitch (semitones and cents) and speed change independently, with EQ and reverb on top.
- Finds the real lyrics (the video's own subtitles, else LRCLIB's open lyrics database) and auto-aligns them to the isolated vocal stem; falls back to transcribing the vocal stem with Gemini. Lyrics can be edited by hand or with AI (clean explicit content, stronger rhymes, simpler words, singable translation, themed rewrites) while keeping each line's syllable count.
- Exports a 1080p karaoke MP4 with a music-reactive visual and lyrics highlighted in time, encoded in-browser with WebCodecs, the mix as WAV, the vocal stem, and `.lrc` lyrics re-timed to the new tempo. Lyrics and settings can be saved to a Firestore library.

**How we used Firebase AI Logic hybrid inference**
- Text tasks (lyric rewrites, the "describe a vibe → remix settings" assistant) use `InferenceMode.PREFER_ON_DEVICE`. They run on Gemini Nano through Chrome's Prompt API when it's available: private, free and offline-capable. Otherwise they fall back to cloud Gemini automatically.
- Audio tasks (transcription, and timing words-only lyrics to the vocals) use `PREFER_IN_CLOUD`, because on-device audio input isn't supported yet. Only the 16 kHz mono vocal stem is sent.
- One JSON schema drives both paths: `responseConstraint` on-device and `responseJsonSchema` in the cloud. Responses therefore have the same shape whichever side answers, and every response shows its `inferenceSource` in the UI.
- A user-facing mode switch, a Nano status pill, and an `initializeDeviceModel()` download button with progress.
- Supporting Firebase products: App Check (debug provider), Remote Config (cloud model and limits), anonymous Auth and Firestore (library).

**Value proposition.** Singers, choirs, worship teams, music students and language learners can get a backing track in their own key and tempo, with lyrics they can use, in minutes. Lyrics stay on the device whenever possible.

**Built with:** Firebase AI Logic (Web SDK v13), Gemini Nano (Chrome Prompt API), Gemini, App Check, Remote Config, Firebase Auth, Cloud Firestore, Chrome Extensions MV3 (tabCapture), ONNX Runtime Web (WebGPU), UVR MDX-Net, WebCodecs, mp4-muxer, Web Audio API, AudioWorklet, Web Workers, esbuild.
