// Tempo (BPM) and musical key estimation.

import { fft, hann } from './fft.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// Krumhansl-Kessler key profiles.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** Downmix and decimate (with a crude box low-pass) to ~11-12 kHz. */
function downmix(left, right, sampleRate) {
  const dec = Math.max(1, Math.round(sampleRate / 11025));
  const n = Math.floor(left.length / dec);
  const out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    let s = 0;
    const base = j * dec;
    for (let k = 0; k < dec; k++) s += left[base + k] + right[base + k];
    out[j] = s / (2 * dec);
  }
  return { x: out, sr: sampleRate / dec };
}

function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return num / Math.sqrt(da * db + 1e-12);
}

export function analyze(left, right, sampleRate) {
  const { x, sr } = downmix(left, right, sampleRate);
  const N = 4096;
  const H = 512;
  const win = hann(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const half = N / 2;
  const prevMag = new Float64Array(half);
  const flux = [];
  const chroma = new Float64Array(12);

  // Pre-compute bin -> pitch class for 55 Hz .. 2 kHz.
  const pc = new Int8Array(half).fill(-1);
  for (let k = 1; k < half; k++) {
    const f = (k * sr) / N;
    if (f < 55 || f > 2000) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    pc[k] = ((Math.round(midi) % 12) + 12) % 12;
  }

  const frames = Math.floor((x.length - N) / H);
  for (let fIdx = 0; fIdx < frames; fIdx++) {
    const pos = fIdx * H;
    for (let i = 0; i < N; i++) { re[i] = x[pos + i] * win[i]; im[i] = 0; }
    fft(re, im, false);
    let fl = 0;
    for (let k = 1; k < half; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const lm = Math.log1p(100 * mag);
      const d = lm - prevMag[k];
      if (d > 0) fl += d;
      prevMag[k] = lm;
      if (pc[k] >= 0 && fIdx % 4 === 0) chroma[pc[k]] += mag;
    }
    flux.push(fl);
  }

  // --- Tempo: autocorrelation of the onset (spectral flux) envelope.
  const fps = sr / H;
  const env = Float64Array.from(flux);
  // Remove slow trend (moving average) and half-wave rectify.
  const w = Math.round(fps * 0.5);
  const detr = new Float64Array(env.length);
  let acc = 0;
  for (let i = 0; i < env.length; i++) {
    acc += env[i];
    if (i >= w) acc -= env[i - w];
    const mean = acc / Math.min(i + 1, w);
    detr[i] = Math.max(0, env[i] - mean);
  }
  let bpm = null;
  let confidence = 0;
  if (detr.length > fps * 8) {
    const minLag = Math.floor((60 / 200) * fps);
    const maxLag = Math.ceil((60 / 60) * fps);
    const ac = new Float64Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = lag; i < detr.length; i++) s += detr[i] * detr[i - lag];
      ac[lag] = s / (detr.length - lag);
    }
    // Weight towards ~120 BPM (log-Gaussian prior) to resolve octave errors.
    let best = -Infinity, bestLag = minLag, total = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const b = (60 * fps) / lag;
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(b / 120) / 0.9, 2));
      const score = ac[lag] * prior;
      total += ac[lag];
      if (score > best) { best = score; bestLag = lag; }
    }
    // Parabolic interpolation for sub-frame precision.
    const y0 = ac[bestLag - 1] ?? ac[bestLag], y1 = ac[bestLag], y2 = ac[bestLag + 1] ?? ac[bestLag];
    const denom = y0 - 2 * y1 + y2;
    const shift = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
    bpm = (60 * fps) / (bestLag + Math.max(-0.5, Math.min(0.5, shift)));
    confidence = Math.min(1, (y1 / (total / (maxLag - minLag + 1) + 1e-12) - 1) / 3);
  }

  // --- Key: correlate chroma with rotated major/minor profiles.
  let bestKey = { tonic: 0, mode: 'major', score: -Infinity };
  const rot = new Float64Array(12);
  for (let tonic = 0; tonic < 12; tonic++) {
    for (let i = 0; i < 12; i++) rot[i] = chroma[(i + tonic) % 12];
    const sMaj = pearson(rot, MAJOR);
    const sMin = pearson(rot, MINOR);
    if (sMaj > bestKey.score) bestKey = { tonic, mode: 'major', score: sMaj };
    if (sMin > bestKey.score) bestKey = { tonic, mode: 'minor', score: sMin };
  }

  return {
    bpm: bpm ? Math.round(bpm * 10) / 10 : null,
    bpmConfidence: Math.max(0, confidence),
    key: { tonic: bestKey.tonic, mode: bestKey.mode, name: keyName(bestKey.tonic, bestKey.mode), confidence: bestKey.score },
    chroma: Array.from(chroma),
  };
}

export function keyName(tonic, mode) {
  return `${NOTE_NAMES[((tonic % 12) + 12) % 12]} ${mode}`;
}

/** Key after transposing by semitones (rounded). */
export function transposeKey(key, semitones) {
  if (!key) return null;
  return keyName(key.tonic + Math.round(semitones), key.mode);
}
