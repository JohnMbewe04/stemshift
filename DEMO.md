# Recording the StemShift demo (≤ 3:00)

Plan: record **silent screen clips with system audio**, then add the **voiceover afterwards** in Clipchamp. That's much easier than talking and clicking at the same time, and long waits can be cut.

## 1. Before you record (about 20 minutes)

**Pick the song.** Choose a track that is free to use and has clear vocals, for example an NCS song or a Creative Commons (CC-BY) song on YouTube. Commercial songs can get your demo blocked or muted by Content ID, and the video must stay public for judging. A short song (2–3 min) keeps the processing waits small.

**Set up Chrome:**
- [ ] Run `npm run build`, then click reload on StemShift at `chrome://extensions`.
- [ ] Do one **full dry run** on the demo song: capture at 2×, separate, transcribe. This downloads the 59 MB model ahead of time and shows you the real wait times.
- [ ] ⚙ Settings: the App Check token is saved, and **Gemini Nano** is downloaded. The top-right pill should say *Gemini Nano: ready*. If it doesn't, the "on-device" shot shows a cloud badge instead. That still works, but tell the story honestly.
- [ ] Close other tabs. Hide the bookmarks bar (Ctrl+Shift+B). Set page zoom to 100% or 110%. Set the screen to 1920×1080 and turn on Do Not Disturb.
- [ ] Have a lyric line ready that's good for "Clean explicit" or "Translate". Any line works for Translate.

**Recorder:** use Windows **Snipping Tool**. Press **Win + Shift + R**, drag over the Chrome window, then turn on **system audio** and turn off the mic before pressing Start. You can also use Xbox Game Bar (Win + Alt + R) or OBS.

## 2. Shot list

Record each shot as its own clip. Timings are for the final edit.

| # | Final time | Record this | Voiceover |
|---|---|---|---|
| 1 | 0:00–0:12 | YouTube video playing with vocals, then hover the StemShift icon | "You want to sing this song, but in your key, at your pace, with lyrics on screen. StemShift does all of that inside Chrome." |
| 2 | 0:12–0:30 | Click the icon. The studio opens. Set Speed to **2×** and click **Capture from start**. The meter moves and the timer runs. *(Trim the middle.)* | "One click binds the studio to the tab. It records the song at double speed and slows it back down exactly. Nothing is downloaded from YouTube." |
| 3 | 0:30–0:55 | "Separating on WebGPU…" progress *(trim most of it)*. The track lanes fill in. Solo **Vocals**, then solo **Instrumental**, then click **A/B original**. | "A neural separation model, MDX-Net, runs right here on the GPU. No frequencies to tune. You get a clean instrumental and an isolated vocal." |
| 4 | 0:55–1:15 | Key and tempo readouts. Drag the **Semitones** knob to −3 and the **Speed** knob to 85%. The readouts change. Press play. | "It detects the key and tempo. Drop it three semitones for a lower voice and slow it down for practice. Pitch and speed are independent." |
| 5 | 1:15–1:35 | Type "slowed + reverb" in the AI remix assistant and click Apply. Show the **⚡ on-device** badge. | "The remix assistant runs on Gemini Nano, on-device, through Firebase AI Logic hybrid inference, with structured output." |
| 6 | 1:35–2:00 | Click **Transcribe from vocals**. The **☁ cloud** badge appears, the lyrics fill in, and lines highlight during playback. | "Audio transcription is the one task that needs the cloud, so the hybrid SDK sends only the isolated vocal stem to Gemini." |
| 7 | 2:00–2:20 | Select a few lines and click **Translate → Spanish** (or Clean explicit). Show the syllable counts like 8/8. | "Lyric edits run privately on-device and keep each line's syllable count, so the new words still fit the melody." |
| 8 | 2:20–2:30 | Set the top-right mode to **Only cloud**, run one rewrite, and the badge flips to cloud. | "Same SDK, same code path: on-device when it's available, the cloud when it isn't." |
| 9 | 2:30–2:55 | Unmute the vocal lane at a low level for a guide. Click **Karaoke video (MP4)** *(trim the wait)*. Open the MP4 and play 5 seconds. | "Then export a karaoke video with the lyrics on screen, or a WAV and timed lyrics. Practice-ready in minutes." |
| 10 | 2:55–3:00 | The studio, with the StemShift logo | "StemShift. Built with Firebase AI Logic." |

## 3. Edit (Clipchamp, built into Windows)

1. Create a new video at **16:9, 1080p**, and drag the clips in order.
2. Use **Split** and delete to cut the waiting parts of shots 2, 3 and 9. You can add a "⏩ 2 minutes later" caption where you cut.
3. Lower the clip volume to about **30%** wherever you talk. Keep it at **100%** for the solo and A/B moments in shot 3, because that's the proof.
4. **Record voiceover:** use Record & create → Audio, or record each line on your phone and drop it in. Read slowly.
5. Check the total length is **≤ 3:00**, then export at 1080p.

## 4. Upload and submit

- [ ] On YouTube, make it **Public**. Use a title like "StemShift: AI instrumental & karaoke studio in Chrome | #BuildHybridAI". In the description, link the GitHub repo and credit the song (artist, title, license).
- [ ] Put the YouTube link and the description from `SUBMISSION.md` into Devpost, and pick the **Web (Chrome)** platform.
- [ ] On GitHub, set the repo About section's license to Apache-2.0.
- [ ] **Deadline: Nov 30, 5:00 PM EST.**
