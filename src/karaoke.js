// Karaoke video export: renders timed lyrics onto a canvas, encodes it with
// WebCodecs (H.264 video, AAC or Opus audio) and muxes an .mp4 in memory.
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

const W = 1280;
const H = 720;
const FPS = 30;

async function pickVideoConfig() {
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42001f']) {
    const cfg = { codec, width: W, height: H, bitrate: 2_500_000, framerate: FPS, latencyMode: 'quality', avc: { format: 'avc' } };
    const { supported } = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
    if (supported) return cfg;
  }
  throw new Error('This browser cannot encode H.264 video (WebCodecs).');
}

async function pickAudioConfig(sampleRate) {
  const tries = [
    { muxCodec: 'aac', codec: 'mp4a.40.2', sampleRate },
    { muxCodec: 'opus', codec: 'opus', sampleRate },
    { muxCodec: 'opus', codec: 'opus', sampleRate: 48000 },
  ];
  for (const t of tries) {
    const cfg = { codec: t.codec, sampleRate: t.sampleRate, numberOfChannels: 2, bitrate: 192_000 };
    const { supported } = await AudioEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
    if (supported) return { cfg, muxCodec: t.muxCodec };
  }
  throw new Error('This browser cannot encode AAC or Opus audio (WebCodecs).');
}

async function resampleTo(channels, from, to) {
  if (from === to) return channels;
  const len = channels[0].length;
  const src = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: from });
  channels.forEach((c, i) => src.copyToChannel(c, i));
  const off = new OfflineAudioContext(2, Math.ceil((len * to) / from), to);
  const n = off.createBufferSource();
  n.buffer = src;
  n.connect(off.destination);
  n.start();
  const out = await off.startRendering();
  return [out.getChannelData(0), out.getChannelData(1)];
}

function peaks(ch, n) {
  const out = new Float32Array(n);
  const step = Math.max(1, Math.floor(ch.length / n));
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = 0; j < step; j += 16) m = Math.max(m, Math.abs(ch[i * step + j] || 0));
    out[i] = m;
  }
  let max = 1e-6;
  for (const v of out) max = Math.max(max, v);
  for (let i = 0; i < n; i++) out[i] /= max;
  return out;
}

/** Normalises timings: every line gets an end no later than the next line's start. */
function timeline(lyrics, duration) {
  const lines = lyrics.filter((l) => l.text?.trim()).map((l) => ({ ...l })).sort((a, b) => a.start - b.start);
  lines.forEach((l, i) => {
    const next = lines[i + 1]?.start ?? duration;
    let end = Number.isFinite(l.end) && l.end > l.start ? l.end : next;
    end = Math.min(end, next);
    if (end - l.start < 0.6) end = Math.min(next, l.start + 0.6);
    l.end = end;
    l.nextStart = next;
  });
  return lines;
}

function fitFont(g, text, max, weight, maxWidth) {
  let size = max;
  for (;;) {
    g.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
    if (g.measureText(text).width <= maxWidth || size <= 26) return size;
    size -= 2;
  }
}

function drawFrame(g, t, ctx) {
  const { lines, duration, title, subtitle, wave, accent } = ctx;
  // Background
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#120e24');
  bg.addColorStop(0.55, '#0b0d16');
  bg.addColorStop(1, '#06120f');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  // Soft glow that breathes with the music
  const idx = Math.min(wave.length - 1, Math.floor((t / duration) * wave.length));
  const level = wave[idx] || 0;
  const glow = g.createRadialGradient(W / 2, H * 0.52, 40, W / 2, H * 0.52, 520);
  glow.addColorStop(0, `rgba(124,92,255,${0.10 + level * 0.18})`);
  glow.addColorStop(1, 'rgba(124,92,255,0)');
  g.fillStyle = glow;
  g.fillRect(0, 0, W, H);

  // Header
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillStyle = 'rgba(255,255,255,0.85)';
  g.font = '600 26px "Segoe UI", system-ui, sans-serif';
  const shownTitle = title.length > 70 ? `${title.slice(0, 68)}…` : title;
  g.fillText(shownTitle, 48, 64);
  g.fillStyle = 'rgba(255,255,255,0.45)';
  g.font = '400 18px "Segoe UI", system-ui, sans-serif';
  g.fillText(subtitle, 48, 92);
  g.textAlign = 'right';
  g.fillStyle = 'rgba(255,255,255,0.3)';
  g.font = '600 16px "Segoe UI", system-ui, sans-serif';
  g.fillText('StemShift karaoke', W - 48, 64);

  // Lyrics
  let cur = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].start <= t) cur = i;
    else break;
  }
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cy = H * 0.52;
  const maxW = W * 0.86;
  if (cur === -1) {
    const first = lines[0];
    if (first) {
      const wait = first.start - t;
      g.fillStyle = 'rgba(255,255,255,0.55)';
      const s = fitFont(g, first.text, 44, 600, maxW);
      g.font = `600 ${s}px "Segoe UI", system-ui, sans-serif`;
      g.fillText(first.text, W / 2, cy + 70);
      if (wait < 4) {
        g.fillStyle = accent;
        const dots = Math.min(4, Math.ceil(wait));
        for (let d = 0; d < dots; d++) {
          g.beginPath();
          g.arc(W / 2 - 45 + d * 30, cy - 10, 9, 0, Math.PI * 2);
          g.fill();
        }
      } else {
        g.fillStyle = 'rgba(255,255,255,0.35)';
        g.font = '500 30px "Segoe UI", system-ui, sans-serif';
        g.fillText('♪  ♪  ♪', W / 2, cy - 10);
      }
    }
  } else {
    const line = lines[cur];
    const prev = lines[cur - 1];
    const next = lines[cur + 1];
    // Long instrumental gap after this line: show the next line as "coming up".
    const inGap = t > line.end + 1.5 && next && next.start - t > 2;
    if (prev && !inGap) {
      g.fillStyle = 'rgba(255,255,255,0.28)';
      const s = fitFont(g, prev.text, 34, 500, maxW);
      g.font = `500 ${s}px "Segoe UI", system-ui, sans-serif`;
      g.fillText(prev.text, W / 2, cy - 92);
    }
    if (inGap) {
      g.fillStyle = 'rgba(255,255,255,0.35)';
      g.font = '500 30px "Segoe UI", system-ui, sans-serif';
      g.fillText('♪  instrumental  ♪', W / 2, cy - 10);
      g.fillStyle = 'rgba(255,255,255,0.55)';
      const s = fitFont(g, next.text, 40, 600, maxW);
      g.font = `600 ${s}px "Segoe UI", system-ui, sans-serif`;
      g.fillText(next.text, W / 2, cy + 70);
    } else {
      // Current line with a karaoke wipe.
      const size = fitFont(g, line.text, 58, 700, maxW);
      g.font = `700 ${size}px "Segoe UI", system-ui, sans-serif`;
      const tw = g.measureText(line.text).width;
      const x0 = W / 2 - tw / 2;
      const p = Math.max(0, Math.min(1, (t - line.start) / Math.max(0.3, line.end - line.start)));
      g.fillStyle = '#ffffff';
      g.fillText(line.text, W / 2, cy);
      g.save();
      g.beginPath();
      g.rect(x0 - 4, cy - size, (tw + 8) * p, size * 2);
      g.clip();
      g.fillStyle = accent;
      g.shadowColor = 'rgba(34,211,166,0.6)';
      g.shadowBlur = 18;
      g.fillText(line.text, W / 2, cy);
      g.restore();
      if (next) {
        g.fillStyle = 'rgba(255,255,255,0.5)';
        const s = fitFont(g, next.text, 38, 500, maxW);
        g.font = `500 ${s}px "Segoe UI", system-ui, sans-serif`;
        g.fillText(next.text, W / 2, cy + 92);
      }
    }
  }

  // Footer: waveform progress
  const barY = H - 70;
  const barH = 36;
  const n = wave.length;
  const bw = (W - 96) / n;
  const prog = t / duration;
  for (let i = 0; i < n; i++) {
    const h = Math.max(2, wave[i] * barH);
    g.fillStyle = i / n < prog ? accent : 'rgba(255,255,255,0.18)';
    g.fillRect(48 + i * bw, barY + (barH - h) / 2, Math.max(1, bw - 1), h);
  }
  g.textAlign = 'left';
  g.fillStyle = 'rgba(255,255,255,0.5)';
  g.font = '500 16px Consolas, "SF Mono", monospace';
  const f = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  g.fillText(f(t), 48, H - 18);
  g.textAlign = 'right';
  g.fillText(f(duration), W - 48, H - 18);
}

/**
 * @param {{channels: Float32Array[], sampleRate: number, lyrics: {start:number,end:number,text:string}[],
 *          title: string, subtitle: string, onProgress?: (p:number)=>void, signal?: AbortSignal}} o
 * @returns {Promise<Blob>}
 */
export async function renderKaraokeMp4({ channels, sampleRate, lyrics, title, subtitle, onProgress, signal }) {
  if (!('VideoEncoder' in self)) throw new Error('WebCodecs is not available in this browser.');
  const duration = channels[0].length / sampleRate;
  const vcfg = await pickVideoConfig();
  const { cfg: acfg, muxCodec } = await pickAudioConfig(sampleRate);
  const audio = await resampleTo(channels, sampleRate, acfg.sampleRate);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width: W, height: H, frameRate: FPS },
    audio: { codec: muxCodec, numberOfChannels: 2, sampleRate: acfg.sampleRate },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let failure = null;
  const aenc = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: (e) => { failure = e; } });
  aenc.configure(acfg);
  const venc = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: (e) => { failure = e; } });
  venc.configure(vcfg);

  // Audio first (fast), then video frames.
  const sr = acfg.sampleRate;
  const total = audio[0].length;
  const block = 4096;
  for (let s = 0; s < total; s += block) {
    const n = Math.min(block, total - s);
    const planar = new Float32Array(n * 2);
    planar.set(audio[0].subarray(s, s + n), 0);
    planar.set(audio[1].subarray(s, s + n), n);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((s / sr) * 1e6), data: planar });
    aenc.encode(ad);
    ad.close();
    if (aenc.encodeQueueSize > 64) await new Promise((r) => aenc.addEventListener('dequeue', r, { once: true }));
    if (failure) throw failure;
  }
  await aenc.flush();
  onProgress?.(0.08);

  const canvas = new OffscreenCanvas(W, H);
  const g = canvas.getContext('2d');
  const drawCtx = { lines: timeline(lyrics, duration), duration, title, subtitle, wave: peaks(channels[0], 240), accent: '#22d3a6' };
  const frames = Math.ceil(duration * FPS);
  for (let i = 0; i < frames; i++) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    drawFrame(g, i / FPS, drawCtx);
    const vf = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(vf, { keyFrame: i % (FPS * 2) === 0 });
    vf.close();
    if (venc.encodeQueueSize > 8) await new Promise((r) => venc.addEventListener('dequeue', r, { once: true }));
    if (failure) throw failure;
    if (i % 15 === 0) onProgress?.(0.08 + 0.9 * (i / frames));
  }
  await venc.flush();
  muxer.finalize();
  onProgress?.(1);
  return new Blob([target.buffer], { type: 'video/mp4' });
}
