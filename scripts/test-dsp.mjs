// Sanity tests for the DSP core: `npm test`
import { separate } from '../src/dsp/separate.js';
import { pitchTempo } from '../src/dsp/stretch.js';
import { analyze } from '../src/dsp/analyze.js';
import { encodeWav } from '../src/dsp/wav.js';
import { dropDigitalGaps } from '../src/dsp/gaps.js';

const sr = 44100;
const secs = 12;
const n = sr * secs;
let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
  if (!ok) failures++;
};

// Goertzel power of one frequency.
function tone(x, f, rate = sr) {
  const k = 2 * Math.cos((2 * Math.PI * f) / rate);
  let s1 = 0, s2 = 0;
  const start = Math.floor(x.length * 0.2), end = Math.floor(x.length * 0.8);
  for (let i = start; i < end; i++) { const s = x[i] + k * s1 - s2; s2 = s1; s1 = s; }
  return Math.sqrt(s1 * s1 + s2 * s2 - k * s1 * s2) / (end - start);
}
function dominant(x, rate, lo, hi, step = 1) {
  let best = 0, bf = lo;
  for (let f = lo; f <= hi; f += step) { const p = tone(x, f, rate); if (p > best) { best = p; bf = f; } }
  return bf;
}

// --- Separation: centred "vocal" 440 Hz, left-only guitar 330 Hz, centred bass 80 Hz.
{
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const vocal = 0.3 * Math.sin(2 * Math.PI * 440 * t);
    const guitar = 0.3 * Math.sin(2 * Math.PI * 330 * t);
    const bass = 0.3 * Math.sin(2 * Math.PI * 80 * t);
    L[i] = vocal + guitar + bass;
    R[i] = vocal + 0.2 * guitar + bass;
  }
  const t0 = performance.now();
  const out = separate(L, R, sr, {});
  const ms = performance.now() - t0;
  const vIn = tone(L, 440), vOut = tone(out.left, 440);
  const gIn = tone(L, 330), gOut = tone(out.left, 330);
  const bIn = tone(L, 80), bOut = tone(out.left, 80);
  check('vocal removed', vOut / vIn < 0.1, `440Hz ratio ${(vOut / vIn).toFixed(3)}`);
  check('panned guitar kept', gOut / gIn > 0.6, `330Hz ratio ${(gOut / gIn).toFixed(3)}`);
  check('bass kept', bOut / bIn > 0.9, `80Hz ratio ${(bOut / bIn).toFixed(3)}`);
  check('vocal stem has vocal', tone(out.vocals, 440) / vIn > 0.8, `stem 440Hz ratio ${(tone(out.vocals, 440) / vIn).toFixed(3)}`);
  console.log(`      separate(): ${secs}s stereo in ${ms.toFixed(0)} ms`);
}

// --- Pitch/tempo.
{
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
  const t0 = performance.now();
  const [up] = pitchTempo([x], { semitones: 3 });
  const ms = performance.now() - t0;
  const f = dominant(up, sr, 480, 560);
  check('pitch +3 st', Math.abs(f - 523.25) < 4, `got ${f} Hz (want 523), len ratio ${(up.length / n).toFixed(3)}`);
  const [slow] = pitchTempo([x], { tempo: 0.8 });
  check('tempo 0.8 keeps pitch', Math.abs(dominant(slow, sr, 420, 460) - 440) < 3, `len ratio ${(slow.length / n).toFixed(3)} (want 1.25)`);
  check('tempo length', Math.abs(slow.length / n - 1.25) < 0.01, '');
  console.log(`      pitchTempo(): ${secs}s mono in ${ms.toFixed(0)} ms`);
}

// --- Tempo + key detection: 128 BPM kick clicks over an A minor triad pad.
{
  const L = new Float32Array(n);
  const beat = Math.round((60 / 128) * sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    L[i] = 0.08 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t));
    const ph = i % beat;
    if (ph < 2000) L[i] += 0.6 * Math.exp(-ph / 300) * Math.sin(2 * Math.PI * 60 * (ph / sr));
  }
  const a = analyze(L, L, sr);
  check('bpm', Math.abs(a.bpm - 128) < 2, `got ${a.bpm}`);
  check('key', a.key.name === 'A minor' || a.key.name === 'C major', `got ${a.key.name} (A minor / C major are relatives)`);
}

// --- WAV header.
{
  const wav = encodeWav([new Float32Array(10)], 16000);
  check('wav size', wav.byteLength === 44 + 20, `${wav.byteLength} bytes`);
}

// --- Fast-capture gaps: runs of exact zeros are cut, short ones and quiet audio are kept.
{
  const tone440 = (len, from) => Float32Array.from({ length: len }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * (from + i)) / sr));
  const a = tone440(1000, 0), b = tone440(1000, 1000);
  const L = new Float32Array(1000 + 4800 + 1000 + 10 + 1000);
  L.set(a, 0); L.set(b, 5800); L.set(tone440(1000, 2000), 6810); // 4800-sample gap, then a 10-sample one
  L[200] = 0; // a lone zero crossing stays
  const out = dropDigitalGaps(L, L.slice());
  check('gaps: long run cut', out.runs === 1 && out.removed === 4800, `runs ${out.runs}, removed ${out.removed}`);
  check('gaps: short run kept', out.left.length === L.length - 4800, `len ${out.left.length}`);
  check('gaps: audio joined seamlessly', out.left[1000] === b[0] && out.left[999] === a[999], '');
  const quiet = Float32Array.from({ length: 2000 }, () => 1e-6);
  check('gaps: quiet audio untouched', dropDigitalGaps(quiet, quiet).removed === 0, '');
}

if (failures) { console.error(`${failures} failure(s)`); process.exit(1); }
console.log('All DSP checks passed');
