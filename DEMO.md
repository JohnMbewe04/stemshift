# Recording the StemShift demo (≤ 3:00)

Plan: you record **silent screen clips with system audio** (no talking). Claude edits them into the finished video: cuts the waits, adds zooms, captions and titles, and leaves room for your voiceover. You add the voiceover last.

## 1. Before you record (about 15 minutes)

**The song:** *Cartoon, Jéja - On & On (feat. Daniel Levi)* by NoCopyrightSounds: https://www.youtube.com/watch?v=K4DyBUG242c. It's free to use in YouTube videos with credit, and LRCLIB has its synced lyrics, so ♪ Find lyrics works on it.

**Set up Chrome:**
- [ ] Run `npm run build`, then click reload on StemShift at `chrome://extensions`. Then refresh the YouTube tab.
- [ ] Do one **full dry run** on the song: capture at 2×, separate, then ♪ Find lyrics. This downloads the 59 MB model ahead of time and shows you the real wait times.
- [ ] ⚙ Settings: the App Check token is saved, and the top-right pill says *Gemini Nano: ready*. If it doesn't, the "on-device" shot shows a cloud badge instead. That's fine; I'll caption it honestly.
- [ ] Close other tabs. Hide the bookmarks bar (Ctrl+Shift+B). Set page zoom to 100%. Set the screen to 1920×1080 and turn on Do Not Disturb (Win + N). Maximise Chrome.
- [ ] Skip the YouTube ad if one plays before recording shot 1.

**Recorder:** Windows **Snipping Tool**. Press **Win + Shift + R**, select the **whole screen**, turn on **system audio**, turn off the mic, then press Start. Record full screen so every clip has the same framing; I'll zoom in during the edit.

**Pace:** move the mouse slowly and pause about 2 seconds after each click, so there's time to zoom in and caption it. Long waits are fine: keep recording, and I'll cut them.

## 2. Shot list

Save each clip in a `demo-clips` folder inside the project, with these names. (That folder is git-ignored.)

| Clip file | Record this | What I add in the edit |
|---|---|---|
| `01-youtube.mp4` | The song playing on YouTube for about 8 s. Then move the mouse to the StemShift toolbar icon and click it. The side panel opens beside the video. | Title card, then "One click: the studio opens beside YouTube" |
| `02-capture.mp4` | In the panel, set Speed to **2×** and click **● Capture from start**. Let it record to the end (about 1:45), with the meter moving. | Speed ramp through the wait; "Records at 2×, slows it back down exactly. Nothing is downloaded." |
| `03-expand.mp4` | Click **⤢ Expand**. The studio opens in its own tab. | "Expand to a full tab: the session comes with you" |
| `04-separate.mp4` | Separation runs ("MDX-Net · WebGPU"). Let it finish, then press play. **Solo Vocals** for about 4 s, **solo Instrumental** for about 4 s, then press **A/B original** twice. | Speed ramp through the progress bar, zoom on the lanes, "Neural separation on your GPU" |
| `05-key-tempo.mp4` | Zoom in on the KEY / TEMPO readouts. Drag the **Semitones** knob to **−3** and the **Speed** knob to **85%**, then play about 5 s. | Zoom on the knobs and readouts; "Pitch and speed are independent" |
| `06-remix-ai.mp4` | Type `slowed + reverb` into the AI remix assistant, click Apply, and show the **⚡ on-device** badge. | Zoom on the badge; "Gemini Nano, on-device, via Firebase AI Logic" |
| `07-find-lyrics.mp4` | Click **♪ Find lyrics**. Show the source line ("from LRCLIB, lined up with the vocals"), then play about 8 s while the lines highlight. | Zoom on the source line; "Real lyrics, auto-aligned to the vocal stem" |
| `08-rewrite.mp4` | Select 3–4 lines, click **Translate → Spanish**, and show the syllable counts (like 8/8). | Zoom on the counts; "Rewrites keep the syllable count" |
| `09-cloud.mp4` | Set the top-right mode to **AI: only cloud**, run **Simpler words** on one line, and show the badge flip to ☁ cloud. | "Same code path: on-device or cloud" |
| `10-karaoke.mp4` | Turn the vocal lane down low for a guide. Click **Karaoke video (MP4)**, wait for it to finish, open the MP4 and play about 10 s. | Speed ramp through the export, then the karaoke video full screen |

Any clip can be re-recorded on its own. If something goes wrong mid-clip, just do it again in the same recording; I'll use the good take.

## 3. Hand off

When the clips are in `demo-clips/`, tell Claude. You'll get a scene plan with sketches to approve, then a 1080p MP4 that's ≤ 3:00, with the original clip audio kept low wherever you'll talk. Write the voiceover from the lines in `SUBMISSION.md`, then record it over the finished video in Clipchamp.

## 4. Upload and submit

- [ ] On YouTube, make it **Public**. Use a title like "StemShift: AI instrumental & karaoke studio in Chrome | #BuildHybridAI". In the description, link the GitHub repo and credit the song:
  ```
  Music: Cartoon, Jéja - On & On (feat. Daniel Levi) [NCS Release]
  Music provided by NoCopyrightSounds
  Free Download/Stream: http://ncs.io/onandon
  Watch: https://www.youtube.com/watch?v=K4DyBUG242c
  ```
- [ ] Put the YouTube link and the description from `SUBMISSION.md` into Devpost, and pick the **Web (Chrome)** platform.
- [ ] On GitHub, set the repo About section's license to Apache-2.0.
- [ ] **Deadline: Nov 30, 5:00 PM EST.**
