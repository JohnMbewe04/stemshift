// Karaoke video export. Draws a music-reactive "aurora" scene (drifting colour
// fields, a neon wave ribbon, spectrum bars and floating particles) with timed
// lyrics on top. Encodes it with WebCodecs (H.264 video, AAC or Opus audio) and
// muxes an .mp4 in memory. Scenes are laid out at 1920×1080 and scaled if the
// encoder only supports 720p.
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

const LW = 1920; // layout width
const LH = 1080; // layout height
const FPS = 30;
const BANDS = 72;
const FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';

// Soothing neon palette: peach → rose → violet → indigo → cyan → teal.
const PALETTE = ['#ffb27a', '#ff6f91', '#c86bfa', '#7c6cff', '#4cc9f0', '#2dd4bf'];

async function pickVideoConfig() {
  const sizes = [[1920, 1080, 5_000_000], [1280, 720, 3_500_000]];
  for (const [width, height, bitrate] of sizes) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
      for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42002a', 'avc1.42001f']) {
        const cfg = { codec, width, height, bitrate, framerate: FPS, hardwareAcceleration, latencyMode: 'quality', avc: { format: 'avc' } };
        const { supported } = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
        if (supported) return cfg;
      }
    }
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
    const cfg = { codec: t.codec, sampleRate: t.sampleRate, numberOfChannels: 2, bitrate: 256_000 };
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

// ------------------------------------------------------------------ analysis

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * Per video frame: BANDS log-spaced spectrum levels (0..1, smoothed with a fast
 * attack and slow release, like a meter) plus bass / mid / high energies.
 */
function analyse(channels, sampleRate, frames) {
  const N = 2048;
  const L = channels[0];
  const R = channels[1] || L;
  const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const edges = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.max(1, Math.round(((40 * Math.pow(16000 / 40, b / BANDS)) / sampleRate) * N)));
  const spec = new Float32Array(frames * BANDS);
  const energy = new Float32Array(frames * 3);
  const cur = new Float32Array(BANDS);
  const e3 = [0, 0, 0];
  for (let f = 0; f < frames; f++) {
    const c = Math.round((f / FPS) * sampleRate);
    for (let i = 0; i < N; i++) {
      const s = c - N / 2 + i;
      re[i] = s >= 0 && s < L.length ? ((L[s] + R[s]) * 0.5) * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let b = 0; b < BANDS; b++) {
      let m = 0;
      const hi = Math.max(edges[b] + 1, edges[b + 1]);
      for (let k = edges[b]; k < hi && k < N / 2; k++) m = Math.max(m, re[k] * re[k] + im[k] * im[k]);
      const db = 10 * Math.log10(m + 1e-12) - 20 * Math.log10(N / 4);
      const v = Math.min(1, Math.max(0, (db + 62) / 54));
      cur[b] += (v - cur[b]) * (v > cur[b] ? 0.65 : 0.12);
      spec[f * BANDS + b] = cur[b];
    }
    const avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += cur[i]; return s / (b - a); };
    const raw = [avg(0, 14), avg(14, 46), avg(46, BANDS)];
    for (let k = 0; k < 3; k++) {
      e3[k] += (raw[k] - e3[k]) * (raw[k] > e3[k] ? 0.5 : 0.08);
      energy[f * 3 + k] = e3[k];
    }
  }
  return { spec, energy };
}

/** Normalises timings: every line gets an end no later than the next line's start. */
function timeline(lyrics, duration) {
  const lines = lyrics.filter((l) => l.text?.trim()).map((l) => ({ ...l, text: l.text.trim() })).sort((a, b) => a.start - b.start);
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

// ------------------------------------------------------------------ drawing helpers

function mulberry(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const ease = (v) => 1 - Math.pow(1 - clamp01(v), 3);
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
function paletteAt(x) {
  const p = clamp01(x) * (PALETTE.length - 1);
  const i = Math.min(PALETTE.length - 2, Math.floor(p));
  const f = p - i;
  const a = parseInt(PALETTE[i].slice(1), 16);
  const b = parseInt(PALETTE[i + 1].slice(1), 16);
  const ch = (s) => Math.round(((a >> s) & 255) * (1 - f) + ((b >> s) & 255) * f);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
function hGradient(g, x0, x1, alpha = 1, fadeEnds = false) {
  const gr = g.createLinearGradient(x0, 0, x1, 0);
  const pad = fadeEnds ? 0.12 : 0;
  if (fadeEnds) {
    gr.addColorStop(0, hexA(PALETTE[0], 0));
    gr.addColorStop(1, hexA(PALETTE[PALETTE.length - 1], 0));
  }
  PALETTE.forEach((c, i) => gr.addColorStop(pad + (1 - 2 * pad) * (i / (PALETTE.length - 1)), hexA(c, alpha)));
  return gr;
}

function fitFont(g, text, max, weight, maxWidth, min = 34) {
  let size = max;
  for (;;) {
    g.font = `${weight} ${size}px ${FONT}`;
    if (g.measureText(text).width <= maxWidth || size <= min) return size;
    size -= 2;
  }
}

class Scene {
  constructor(ctx) {
    Object.assign(this, ctx);
    this.sky = new OffscreenCanvas(192, 108);
    this.sg = this.sky.getContext('2d');
    this.glow = new OffscreenCanvas(480, 270);
    this.gg = this.glow.getContext('2d');
    this.glowBlur = new OffscreenCanvas(480, 270);
    this.gb = this.glowBlur.getContext('2d');
    const rnd = mulberry(7);
    this.particles = Array.from({ length: 90 }, () => ({
      x: rnd() * LW, y: rnd() * LH, sp: 8 + rnd() * 26, r: 0.8 + rnd() * 2.6, ph: rnd() * 6.28,
      tw: 0.6 + rnd() * 1.8, sway: 10 + rnd() * 30, c: PALETTE[Math.floor(rnd() * PALETTE.length)],
    }));
    this.blobs = [
      { c: '#2dd4bf', x: 0.22, y: 0.30, r: 0.55, s: 0.031, p: 0 },
      { c: '#7c6cff', x: 0.70, y: 0.25, r: 0.60, s: 0.023, p: 2.1 },
      { c: '#ff6f91', x: 0.80, y: 0.80, r: 0.50, s: 0.027, p: 4.2 },
      { c: '#4cc9f0', x: 0.30, y: 0.85, r: 0.45, s: 0.019, p: 1.3 },
    ];
    this.peaks = new Float32Array(BANDS);
    this.sprites = new Map();
    for (const c of PALETTE) {
      const sp = new OffscreenCanvas(64, 64);
      const sg = sp.getContext('2d');
      const gr = sg.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, hexA(c, 1));
      gr.addColorStop(0.25, hexA(c, 0.45));
      gr.addColorStop(1, hexA(c, 0));
      sg.fillStyle = gr;
      sg.fillRect(0, 0, 64, 64);
      this.sprites.set(c, sp);
    }
  }

  frame(f) {
    const off = f * BANDS;
    return {
      spec: this.spec.subarray(off, off + BANDS),
      bass: this.energy[f * 3],
      mid: this.energy[f * 3 + 1],
      high: this.energy[f * 3 + 2],
    };
  }

  draw(g, f) {
    const t = f / FPS;
    const a = this.frame(f);
    this.drawSky(g, t, a);
    this.drawParticles(g, t, a);
    this.drawRibbon(g, t, a);
    this.drawSpectrum(g, a);
    this.drawHeader(g, t);
    this.drawLyrics(g, t, a);
    this.drawProgress(g, t);
  }

  drawSky(g, t, { bass, mid }) {
    const s = this.sg;
    const w = 192;
    const h = 108;
    const bg = s.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#05061a');
    bg.addColorStop(0.6, '#080618');
    bg.addColorStop(1, '#030308');
    s.globalCompositeOperation = 'source-over';
    s.fillStyle = bg;
    s.fillRect(0, 0, w, h);
    s.globalCompositeOperation = 'lighter';
    this.blobs.forEach((b, i) => {
      const x = (b.x + 0.12 * Math.sin(t * b.s * 6.28 + b.p)) * w;
      const y = (b.y + 0.10 * Math.cos(t * b.s * 5.1 + b.p)) * h;
      const r = b.r * w * (0.9 + 0.25 * (i % 2 ? mid : bass));
      const gr = s.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, hexA(b.c, 0.11 + 0.22 * (i % 2 ? mid : bass)));
      gr.addColorStop(1, hexA(b.c, 0));
      s.fillStyle = gr;
      s.fillRect(0, 0, w, h);
    });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.sky, 0, 0, LW, LH);
    // vignette keeps the edges calm and the text readable
    const v = g.createRadialGradient(LW / 2, LH / 2, LH * 0.35, LW / 2, LH / 2, LW * 0.72);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(0,0,0,0.55)');
    g.fillStyle = v;
    g.fillRect(0, 0, LW, LH);
  }

  drawParticles(g, t, { high }) {
    g.save();
    g.globalCompositeOperation = 'lighter';
    for (const p of this.particles) {
      const y = ((p.y - t * p.sp) % (LH + 40) + LH + 40) % (LH + 40) - 20;
      const x = p.x + Math.sin(t * 0.3 + p.ph) * p.sway;
      const tw = 0.5 + 0.5 * Math.sin(t * p.tw + p.ph);
      const alpha = 0.12 + 0.35 * tw + 0.35 * high;
      const r = p.r * (1 + high * 0.8);
      g.globalAlpha = Math.min(1, alpha);
      g.drawImage(this.sprites.get(p.c), x - r * 4, y - r * 4, r * 8, r * 8);
    }
    g.restore();
  }

  ribbonPath(c, t, k, a, scale) {
    const cy = 560 * scale;
    const w = LW * scale;
    const amp = (60 + 230 * (k % 2 ? a.mid : a.bass) + 40 * a.high) * scale * (1 - k * 0.08);
    const freq = (1.2 + k * 0.35) * Math.PI * 2;
    const ph = t * (0.35 + k * 0.07) + k * 0.9;
    c.beginPath();
    for (let i = 0; i <= 120; i++) {
      const u = i / 120;
      const env = Math.pow(Math.sin(Math.PI * u), 1.6);
      const y = cy + env * amp * Math.sin(u * freq + ph) * Math.cos(u * 2.1 - t * 0.21 + k);
      if (i) c.lineTo(u * w, y);
      else c.moveTo(0, y);
    }
  }

  drawRibbon(g, t, a) {
    const n = 7;
    // bloom pass on a small canvas, blurred and added on top
    const s = this.gg;
    s.globalCompositeOperation = 'source-over';
    s.clearRect(0, 0, 480, 270);
    s.lineWidth = 3;
    s.strokeStyle = hGradient(s, 0, 480, 0.9, true);
    for (let k = 0; k < n; k++) {
      this.ribbonPath(s, t, k, a, 0.25);
      s.stroke();
    }
    // blur at quarter size (cheap), then scale up
    const b = this.gb;
    b.clearRect(0, 0, 480, 270);
    b.filter = 'blur(3px)';
    b.drawImage(this.glow, 0, 0);
    b.filter = 'none';
    g.save();
    g.globalCompositeOperation = 'lighter';
    g.globalAlpha = 0.55 + 0.35 * a.bass;
    g.drawImage(this.glowBlur, 0, 0, LW, LH);
    g.globalAlpha = 0.5;
    g.lineWidth = 2;
    g.strokeStyle = hGradient(g, 0, LW, 0.85, true);
    for (let k = 0; k < n; k++) {
      this.ribbonPath(g, t, k, a, 1);
      g.stroke();
    }
    g.restore();
  }

  drawSpectrum(g, { spec }) {
    const x0 = 160;
    const x1 = LW - 160;
    const base = 930;
    const maxH = 120;
    const bw = (x1 - x0) / BANDS;
    g.save();
    for (let b = 0; b < BANDS; b++) {
      const v = spec[b];
      this.peaks[b] = Math.max(v, this.peaks[b] - 0.012);
      const h = 4 + v * maxH;
      const x = x0 + b * bw + bw * 0.18;
      const w = bw * 0.64;
      const col = paletteAt(b / (BANDS - 1));
      const gr = g.createLinearGradient(0, base - h, 0, base);
      gr.addColorStop(0, col);
      gr.addColorStop(1, 'rgba(255,255,255,0.05)');
      g.globalAlpha = 0.85;
      g.fillStyle = gr;
      g.beginPath();
      g.roundRect(x, base - h, w, h, [w / 2, w / 2, 1, 1]);
      g.fill();
      // reflection
      g.globalAlpha = 0.16;
      g.fillStyle = col;
      g.fillRect(x, base + 6, w, h * 0.35);
      // peak cap
      g.globalAlpha = 0.9;
      g.fillStyle = '#ffffff';
      g.fillRect(x, base - 4 - this.peaks[b] * maxH - 6, w, 2);
    }
    g.restore();
  }

  drawHeader(g, t) {
    const intro = ease((t - 0.2) / 1.2);
    g.save();
    g.globalAlpha = intro;
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.fillStyle = 'rgba(255,255,255,0.9)';
    g.font = `600 34px ${FONT}`;
    const title = this.title.length > 64 ? `${this.title.slice(0, 62)}…` : this.title;
    g.fillText(title, 96, 104);
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.font = `400 22px ${FONT}`;
    g.fillText(this.subtitle, 96, 140);
    g.textAlign = 'right';
    g.fillStyle = 'rgba(255,255,255,0.32)';
    g.font = `600 18px ${FONT}`;
    g.letterSpacing = '6px';
    g.fillText('STEMSHIFT  KARAOKE', LW - 96, 104);
    g.restore();
  }

  text(g, str, x, y, size, weight, alpha) {
    if (alpha <= 0.01) return;
    g.font = `${weight} ${size}px ${FONT}`;
    // a soft dark outline keeps lines readable over the visuals (much cheaper than shadowBlur)
    g.lineJoin = 'round';
    g.lineWidth = Math.max(4, size * 0.12);
    g.strokeStyle = `rgba(4,3,14,${0.45 * alpha})`;
    g.strokeText(str, x, y);
    g.fillStyle = `rgba(255,255,255,${alpha})`;
    g.fillText(str, x, y);
  }

  drawLyrics(g, t, a) {
    const { lines } = this;
    const cx = LW / 2;
    const cy = 520;
    const gap = 118;
    const maxW = 1560;
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    let cur = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].start <= t) cur = i;
      else break;
    }

    if (!lines.length) {
      // No lyrics: big centred title.
      const k = ease((t - 0.5) / 1.5);
      const s = fitFont(g, this.title, 86, 700, maxW);
      this.text(g, this.title, cx, cy - 10 + (1 - k) * 30, s, 700, 0.95 * k);
      this.text(g, '♪  instrumental  ♪', cx, cy + 90, 34, 400, 0.5 * k);
      g.restore();
      return;
    }

    if (cur === -1) {
      const first = lines[0];
      const wait = first.start - t;
      const k = ease((t - 0.3) / 1.2);
      if (wait > 4.5) {
        const s = fitFont(g, this.title, 84, 700, maxW);
        this.text(g, this.title, cx, cy - 30 + (1 - k) * 30, s, 700, 0.95 * k);
        this.text(g, 'Get ready to sing', cx, cy + 60, 32, 400, 0.5 * k);
      } else {
        this.countdown(g, cx, cy - 70, wait, a);
        const s = fitFont(g, first.text, 66, 600, maxW);
        this.text(g, first.text, cx, cy + 40, s, 600, 0.75 * ease((4.5 - wait) / 0.8));
      }
      g.restore();
      return;
    }

    const line = lines[cur];
    const prev = lines[cur - 1];
    const next = lines[cur + 1];
    const enter = ease((t - line.start) / 0.45);
    const inGap = next && t > line.end + 1.5 && next.start - t > 2.5;
    const outro = !next && t > line.end + 2.5;

    if (inGap || outro) {
      const k = ease((t - line.end - 1.5) / 0.8);
      this.text(g, line.text, cx, cy - gap * k, fitFont(g, line.text, 52, 500, maxW), 500, 0.35 * (1 - k));
      if (outro) {
        const s = fitFont(g, this.title, 72, 700, maxW);
        this.text(g, this.title, cx, cy, s, 700, 0.9 * k);
        this.text(g, '♪', cx, cy + 90, 40, 400, 0.5 * k);
      } else {
        const wait = next.start - t;
        this.text(g, '♪  instrumental  ♪', cx, cy - 40, 34, 400, 0.55 * k);
        if (wait < 4) this.countdown(g, cx, cy - 110, wait, a);
        const s = fitFont(g, next.text, 60, 600, maxW);
        this.text(g, next.text, cx, cy + 60, s, 600, 0.7 * k);
      }
      g.restore();
      return;
    }

    // previous line slides up and fades
    if (prev && t - prev.end < 6) {
      const s = fitFont(g, prev.text, 52, 500, maxW);
      this.text(g, prev.text, cx, cy - gap - (1 - enter) * -gap * 0.6, s, 500, 0.32 * enter + 0.1);
    }

    // current line with a gradient karaoke wipe
    const size = fitFont(g, line.text, 96, 700, maxW, 44);
    const y = cy + (1 - enter) * gap;
    g.font = `700 ${size}px ${FONT}`;
    const tw = g.measureText(line.text).width;
    const x0 = cx - tw / 2;
    const p = clamp01((t - line.start) / Math.max(0.3, line.end - line.start));
    this.text(g, line.text, cx, y, size, 700, 0.55 + 0.4 * enter);
    if (p > 0) {
      g.save();
      g.beginPath();
      g.rect(x0 - 8, y - size, (tw + 16) * p, size * 2);
      g.clip();
      g.font = `700 ${size}px ${FONT}`;
      g.fillStyle = hGradient(g, x0, x0 + tw, 1);
      g.shadowColor = 'rgba(150,120,255,0.75)';
      g.shadowBlur = 26 + 20 * a.bass;
      g.fillText(line.text, cx, y);
      g.shadowBlur = 0;
      g.fillText(line.text, cx, y);
      g.restore();
      // a soft light riding the wipe edge
      const ex = x0 + tw * p;
      if (p < 1) {
        const gl = g.createRadialGradient(ex, y, 0, ex, y, size * 0.9);
        gl.addColorStop(0, 'rgba(255,255,255,0.22)');
        gl.addColorStop(1, 'rgba(255,255,255,0)');
        g.globalCompositeOperation = 'lighter';
        g.fillStyle = gl;
        g.fillRect(ex - size, y - size, size * 2, size * 2);
        g.globalCompositeOperation = 'source-over';
      }
    }

    if (next) {
      const s = fitFont(g, next.text, 58, 500, maxW);
      this.text(g, next.text, cx, y + gap, s, 500, 0.5 * enter);
    }
    g.restore();
  }

  countdown(g, cx, cy, wait, a) {
    const n = 4;
    for (let d = 0; d < n; d++) {
      const lit = wait < n - d;
      const x = cx + (d - (n - 1) / 2) * 44;
      const r = lit ? 10 + 3 * a.bass : 7;
      const col = PALETTE[(d * 2 + 1) % PALETTE.length];
      g.beginPath();
      g.arc(x, cy, r, 0, Math.PI * 2);
      g.fillStyle = lit ? col : 'rgba(255,255,255,0.15)';
      g.shadowColor = col;
      g.shadowBlur = lit ? 18 : 0;
      g.fill();
      g.shadowBlur = 0;
    }
  }

  drawProgress(g, t) {
    const x0 = 160;
    const x1 = LW - 160;
    const y = 1010;
    const p = clamp01(t / this.duration);
    g.save();
    g.fillStyle = 'rgba(255,255,255,0.12)';
    g.beginPath();
    g.roundRect(x0, y - 2, x1 - x0, 4, 2);
    g.fill();
    g.fillStyle = hGradient(g, x0, x1, 1);
    g.beginPath();
    g.roundRect(x0, y - 2, Math.max(4, (x1 - x0) * p), 4, 2);
    g.fill();
    const hx = x0 + (x1 - x0) * p;
    g.shadowColor = '#ffffff';
    g.shadowBlur = 14;
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.arc(hx, y, 6, 0, Math.PI * 2);
    g.fill();
    g.shadowBlur = 0;
    g.font = `500 20px ${FONT}`;
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    g.fillText(fmtTime(t), x0 - 20, y);
    g.textAlign = 'left';
    g.fillText(fmtTime(this.duration), x1 + 20, y);
    g.restore();
  }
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
  const { width: W, height: H } = vcfg;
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
  onProgress?.(0.04);

  const frames = Math.ceil(duration * FPS);
  const { spec, energy } = analyse(channels, sampleRate, frames);
  onProgress?.(0.08);

  const canvas = new OffscreenCanvas(W, H);
  const g = canvas.getContext('2d', { alpha: false });
  const scene = new Scene({ lines: timeline(lyrics, duration), duration, title, subtitle, spec, energy });
  const scale = W / LW;
  for (let i = 0; i < frames; i++) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    g.setTransform(scale, 0, 0, scale, 0, 0);
    scene.draw(g, i);
    const vf = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    venc.encode(vf, { keyFrame: i % (FPS * 2) === 0 });
    vf.close();
    if (venc.encodeQueueSize > 16) await new Promise((r) => venc.addEventListener('dequeue', r, { once: true }));
    if (failure) throw failure;
    if (i % 15 === 0) {
      onProgress?.(0.08 + 0.9 * (i / frames));
      await new Promise((r) => setTimeout(r, 0)); // keep the studio responsive
    }
  }
  await venc.flush();
  muxer.finalize();
  onProgress?.(1);
  return new Blob([target.buffer], { type: 'video/mp4' });
}

/** Renders one still of the scene at time t (for previews and tests). */
export function renderKaraokeStill({ channels, sampleRate, lyrics, title, subtitle, t, width = 960 }) {
  const duration = channels[0].length / sampleRate;
  const f = Math.min(Math.ceil(duration * FPS) - 1, Math.round(t * FPS));
  const { spec, energy } = analyse(channels, sampleRate, f + 1);
  const scene = new Scene({ lines: timeline(lyrics, duration), duration, title, subtitle, spec, energy });
  const H = Math.round((width * LH) / LW);
  const canvas = new OffscreenCanvas(width, H);
  const g = canvas.getContext('2d', { alpha: false });
  g.setTransform(width / LW, 0, 0, width / LW, 0, 0);
  scene.draw(g, f);
  return canvas;
}
