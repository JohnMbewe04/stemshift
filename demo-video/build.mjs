// Generates index.html from the segment plan. Run: node build.mjs
import fs from 'node:fs';

const TITLE = 4;
const OUTRO = 5.5;
const W = 1920, H = 906;          // cropped source size
const FX = 128, FY = 46, FS = 0.8667; // frame position and scale (1664 x 785)

// d = timeline seconds, vol = clip level (null = silent), zoom = {s, x, y, in, out} in source px / local seconds
const segs = [
  { id: 'A', d: 9.5, vol: 0.3, caps: [[0.2, 'Any song on YouTube', 'Cartoon, Jéja – On & On (feat. Daniel Levi) · NCS'], [4.4, 'Open StemShift from the toolbar', 'It docks as a side panel next to the video']] },
  { id: 'B', d: 4, vol: 0.3, zoom: { s: 1.8, x: 853, y: 125, in: 0.2, out: 99 }, caps: [[0.2, 'Capture from start', 'Plays the tab at 2× to halve the wait · nothing is downloaded']] },
  { id: 'C', d: 8, vol: null, fast: '10×', zoom: { s: 1.8, x: 853, y: 125, in: -1, out: 99 }, caps: [[0, 'Capturing the song', 'Recorded straight from the tab audio']] },
  { id: 'D', d: 3.5, vol: null, zoom: { s: 1.8, x: 853, y: 125, in: -1, out: 2.6 }, caps: [[0, 'Captured', '3:27 song, recorded in about 1:45']] },
  { id: 'E', d: 2, vol: null, zoom: { s: 1.8, x: 853, y: 0, in: 0.1, out: 99 }, caps: [[0, 'AI stem separation', 'MDX-Net neural model on your GPU via WebGPU · fully local']] },
  { id: 'F', d: 6, vol: null, fast: '10×', zoom: { s: 1.8, x: 853, y: 0, in: -1, out: 99 } },
  { id: 'G', d: 5.5, vol: null, zoom: { s: 1.8, x: 853, y: 0, in: -1, out: 99 }, caps: [[0.4, 'Stems ready', 'Key and tempo detected: G♯ minor · 114 BPM']] },
  { id: 'H', d: 3, vol: null, caps: [[0, 'Expand into the full studio', 'The whole session moves into its own tab']] },
  { id: 'I', d: 3, vol: null },
  { id: 'J', d: 27.5, vol: 1, auto: [[0, 0.45], [2.4, 0.45], [2.8, 1], [27.5, 1]], zoom: { s: 1.55, x: 0, y: 190, in: -1, out: 20.0 },
    caps: [[0.2, 'Hear the separation', 'Real stems, not a filter'], [2.7, 'Vocals only', 'Solo the vocal stem'], [11.1, 'Instrumental only', 'The karaoke backing track'], [20.8, 'A/B against the original', 'One click to compare with the source']] },
  { id: 'K', d: 19, vol: 0.6, zoom: { s: 1.55, x: 0, y: 30, in: 0.6, out: 99 },
    caps: [[0.2, 'Change key and speed', 'Pitch and tempo shift independently'], [5.3, '−3 semitones · 85% speed', 'Drag, scroll or use the arrow keys'], [10.7, 'G♯ minor → F minor', 'The key and BPM readouts follow along']] },
  { id: 'L', d: 14.7, vol: null, zoom: { s: 1.45, x: 0, y: 150, in: 0.4, out: 99 },
    caps: [[0.2, 'AI remix assistant', 'Describe a vibe in plain words'], [7.2, 'Gemini sets the knobs', 'Speed 85% · reverb 40% · EQ, via Firebase AI Logic']] },
  { id: 'M', d: 15.7, vol: 0.5, zoom: { s: 1.4, x: 549, y: 200, in: 0.4, out: 99 },
    caps: [[0.2, 'Find lyrics', 'Video subtitles → LRCLIB → AI transcription'], [5.1, 'Lined up with the vocal stem', '37 lines, synced automatically'], [9.9, 'Click any line to jump there', '']] },
  { id: 'N', d: 3, vol: null, fast: '3×', zoom: { s: 1.6, x: 720, y: 340, in: 0.2, out: 99 }, caps: [[0, 'Rewrite lyrics with AI', 'Pick lines, then translate, clean up or rhyme']] },
  { id: 'O', d: 19, vol: null, zoom: { s: 1.6, x: 720, y: 340, in: -1, out: 99 },
    caps: [[0.4, 'Translate → Spanish', 'Keep syllable count is on'], [8.6, 'Syllable check per line', 'new / original, flagged when it drifts'], [14.0, 'Hybrid AI', 'Gemini Nano on-device when available, Gemini cloud otherwise']] },
  { id: 'P', d: 6, vol: null, zoom: { s: 1.45, x: 0, y: 300, in: 0.4, out: 99 }, caps: [[0.2, 'Export a karaoke video', 'Vocals down, lyrics on screen, your key and speed']] },
  { id: 'Q', d: 4, vol: null, fast: '10×', zoom: { s: 1.45, x: 0, y: 300, in: -1, out: 99 }, caps: [[0, 'Rendered in the browser', '']] },
  { id: 'R', d: 5, vol: null, zoom: { s: 1.45, x: 0, y: 300, in: -1, out: 4.1 }, caps: [[0, 'Karaoke MP4 ready', 'Also exports WAV stems and .lrc lyrics']] },
  { id: 'S', d: 11.4, vol: 0.75, caps: [[0.3, 'Sing along', 'The exported karaoke video']] },
];

let t = TITLE;
for (const s of segs) { s.start = +t.toFixed(3); t += s.d; }
const VEND = +t.toFixed(3);
const TOTAL = +(VEND + OUTRO).toFixed(3);

const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const r3 = (x) => +x.toFixed(3);

// captions: each runs until the next caption (or the segment run it belongs to ends)
const caps = [];
segs.forEach((s) => (s.caps || []).forEach(([lt, h, sub]) => caps.push({ at: r3(s.start + lt), h, sub })));
caps.forEach((c, i) => {
  const next = caps[i + 1] ? caps[i + 1].at : VEND;
  c.dur = r3(Math.min(next, VEND) - c.at);
});

const videos = segs.map((s, i) => {
  const audio = s.vol == null ? 'muted' : `data-has-audio="true" data-volume="${s.vol}"`;
  const auto = s.auto ? ` data-automation='${JSON.stringify({ version: 1, lanes: [{ target: 'volume', points: s.auto.map(([tt, v]) => ({ t: tt, v })) }] })}'` : '';
  return `        <video id="v${s.id}" class="clip seg" src="assets/seg-${s.id}.mp4" data-start="${s.start}" data-duration="${s.d}" data-media-start="0" data-track-index="${i % 2}" playsinline ${audio}${auto}></video>`;
}).join('\n');

const capHtml = caps.map((c, i) => `      <div id="cap${i}" class="clip cap" data-start="${c.at}" data-duration="${c.dur}" data-track-index="5"><div class="cap-in"><span class="bar"></span><div><div class="cap-h">${esc(c.h)}</div>${c.sub ? `<div class="cap-s">${esc(c.sub)}</div>` : ''}</div></div></div>`).join('\n');

const fastHtml = segs.filter((s) => s.fast).map((s) => `      <div id="fast${s.id}" class="clip fast" data-start="${s.start}" data-duration="${s.d}" data-track-index="6"><div class="fast-in">⏩ ${s.fast}</div></div>`).join('\n');

// camera moves
const cam = [];
for (const s of segs) {
  const z = s.zoom;
  const at = (lt) => r3(s.start + lt);
  const zx = z ? -z.x * z.s : 0, zy = z ? -z.y * z.s : 0;
  if (!z) { cam.push(`tl.set('#cam', { scale: 1, x: 0, y: 0 }, ${s.start});`); continue; }
  if (z.in < 0) cam.push(`tl.set('#cam', { scale: ${z.s}, x: ${r3(zx)}, y: ${r3(zy)} }, ${s.start});`);
  else {
    cam.push(`tl.set('#cam', { scale: 1, x: 0, y: 0 }, ${s.start});`);
    cam.push(`tl.to('#cam', { scale: ${z.s}, x: ${r3(zx)}, y: ${r3(zy)}, duration: 0.9, ease: 'power3.inOut' }, ${at(z.in)});`);
  }
  if (z.out < s.d) cam.push(`tl.to('#cam', { scale: 1, x: 0, y: 0, duration: 0.8, ease: 'power3.inOut' }, ${at(z.out)});`);
}

const capAnim = caps.map((c, i) => `tl.fromTo('#cap${i} .cap-in', { opacity: 0, y: 18 }, { opacity: 1, y: 0, duration: 0.45, ease: 'power3.out' }, ${c.at});`).join('\n      ');

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1920, height=1080" />
    <title>StemShift demo</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>
      :root { --ground: #0a0b10; --ink: #f4f1ec; --muted: #a7a3b3; --coral: #ff8a65; --violet: #9b7bff; }
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: 1920px; height: 1080px; overflow: hidden; background: var(--ground); }
      #root { position: relative; width: 100%; height: 100%; overflow: hidden; font-family: system-ui, sans-serif; color: var(--ink); }
      #bg { position: absolute; inset: 0; background:
        radial-gradient(1100px 600px at 12% 0%, rgba(155,123,255,.22), transparent 70%),
        radial-gradient(900px 600px at 100% 100%, rgba(255,138,101,.18), transparent 70%), var(--ground); }
      #frame { position: absolute; left: ${FX}px; top: ${FY}px; width: ${Math.round(W * FS)}px; height: ${Math.round(H * FS)}px;
        border-radius: 18px; overflow: hidden; background: #000;
        box-shadow: 0 30px 80px rgba(0,0,0,.55), 0 0 0 1px rgba(255,255,255,.08); }
      #fit { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; transform: scale(${FS}); transform-origin: 0 0; }
      #cam { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; transform-origin: 0 0; }
      .seg { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; object-fit: cover; }
      .cap { position: absolute; left: ${FX}px; top: 862px; width: 1664px; height: 170px; }
      .cap-in { display: flex; gap: 22px; align-items: flex-start; width: 1664px; }
      .bar { display: block; flex: none; width: 6px; height: 86px; border-radius: 3px; background: linear-gradient(var(--coral), var(--violet)); margin-top: 6px; }
      .cap-h { font-size: 46px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; }
      .cap-s { font-size: 28px; color: var(--muted); margin-top: 8px; line-height: 1.25; }
      .fast { position: absolute; left: ${FX + 1664 - 190}px; top: ${FY + 24}px; width: 166px; height: 56px; }
      .fast-in { width: 166px; height: 56px; border-radius: 28px; background: rgba(10,11,16,.82); border: 1px solid rgba(255,255,255,.18);
        display: flex; align-items: center; justify-content: center; font-size: 28px; font-weight: 700; color: var(--coral); }
      .card { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center;
        background: radial-gradient(1000px 520px at 50% 40%, rgba(155,123,255,.28), transparent 70%), var(--ground); }
      .logo { width: 132px; height: 132px; border-radius: 34px; background: linear-gradient(135deg, var(--coral), var(--violet));
        display: flex; align-items: center; justify-content: center; gap: 9px; }
      .logo i { display: block; width: 11px; border-radius: 6px; background: #fff; }
      .t-name { font-size: 128px; font-weight: 800; letter-spacing: -0.04em; margin-top: 34px; }
      .t-line { font-size: 40px; color: var(--muted); margin-top: 14px; width: 1400px; }
      .o-name { font-size: 104px; font-weight: 800; letter-spacing: -0.04em; margin-top: 28px; }
      .o-line { font-size: 38px; margin-top: 16px; width: 1500px; }
      .o-credit { font-size: 28px; color: var(--muted); margin-top: 56px; width: 1500px; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${TOTAL}" data-width="1920" data-height="1080">
      <div id="bg"></div>
      <div id="frame"><div id="fit"><div id="cam">
${videos}
      </div></div></div>
${capHtml}
${fastHtml}
      <section id="title" class="clip card" data-start="0" data-duration="${TITLE}" data-track-index="7">
        <div id="t-logo" class="logo"><i style="height:44px"></i><i style="height:78px"></i><i style="height:58px"></i><i style="height:30px"></i></div>
        <div id="t-name" class="t-name">StemShift</div>
        <div id="t-line" class="t-line">Any song into karaoke, with AI on your device</div>
      </section>
      <section id="outro" class="clip card" data-start="${VEND}" data-duration="${OUTRO}" data-track-index="7">
        <div id="o-logo" class="logo"><i style="height:44px"></i><i style="height:78px"></i><i style="height:58px"></i><i style="height:30px"></i></div>
        <div id="o-name" class="o-name">StemShift</div>
        <div id="o-line" class="o-line">Built with Firebase AI Logic · Gemini Nano on-device + Gemini in the cloud</div>
        <div id="o-credit" class="o-credit">Music: Cartoon, Jéja – On &amp; On (feat. Daniel Levi) [NCS Release] · Music provided by NoCopyrightSounds · ncs.io/onandon</div>
      </section>
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });
      tl.fromTo('#t-logo', { scale: 0.92 }, { scale: 1, duration: 1.2, ease: 'power2.out' }, 0);
      tl.fromTo('#t-name', { y: 12 }, { y: 0, duration: 1.2, ease: 'power2.out' }, 0);
      tl.fromTo('#t-line', { opacity: 0, y: 16 }, { opacity: 1, y: 0, duration: 0.5, ease: 'power3.out' }, 0.3);
      tl.to('#title', { opacity: 0, duration: 0.4, ease: 'power2.in' }, ${TITLE - 0.4});
      tl.fromTo('#frame', { opacity: 0, scale: 0.96 }, { opacity: 1, scale: 1, duration: 0.5, ease: 'power3.out' }, ${TITLE - 0.3});
      ${cam.join('\n      ')}
      ${capAnim}
      tl.fromTo('#outro', { opacity: 0 }, { opacity: 1, duration: 0.5, ease: 'power2.out' }, ${VEND});
      tl.fromTo('#o-logo', { opacity: 0, scale: 0.8 }, { opacity: 1, scale: 1, duration: 0.6, ease: 'back.out(1.6)' }, ${VEND + 0.2});
      tl.fromTo('#o-name', { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.5, ease: 'power3.out' }, ${VEND + 0.35});
      tl.fromTo('#o-line', { opacity: 0, y: 18 }, { opacity: 1, y: 0, duration: 0.5, ease: 'power3.out' }, ${VEND + 0.6});
      tl.fromTo('#o-credit', { opacity: 0 }, { opacity: 1, duration: 0.5 }, ${VEND + 0.5});
      window.__timelines['main'] = tl;
    </script>
  </body>
</html>
`;
fs.writeFileSync(new URL('./index.html', import.meta.url), html);
console.log('total', TOTAL, 'video end', VEND, 'captions', caps.length);
