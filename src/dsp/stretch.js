// Independent pitch and tempo control.
//
//   pitch ratio  p = 2^((semitones + cents/100) / 12)
//   tempo ratio  t (1 = original speed)
//
// 1. WSOLA time-stretch by s = p / t (length grows by s, pitch unchanged)
// 2. Resample by 1/p (length shrinks by p, pitch rises by p)
// Net: length = original / t, pitch = original * p.

const FRAME = 2048; // ~43 ms at 48 kHz
const SYN_HOP = FRAME / 2;
const TOLERANCE = 512;

function hannWindow(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

/**
 * WSOLA time stretch of a multichannel signal, using a shared alignment
 * (computed on the mid channel) so the stereo image stays intact.
 * @param {Float32Array[]} channels
 * @param {number} factor output length / input length
 */
export function timeStretch(channels, factor, onProgress) {
  if (Math.abs(factor - 1) < 1e-4) return channels.map((c) => c.slice());
  const len = channels[0].length;
  const mid = new Float32Array(len);
  for (const c of channels) for (let i = 0; i < len; i++) mid[i] += c[i] / channels.length;

  const win = hannWindow(FRAME);
  const anaHop = SYN_HOP / factor;
  const outLen = Math.ceil(len * factor) + FRAME;
  const out = channels.map(() => new Float32Array(outLen));
  const norm = new Float32Array(outLen);

  const frames = Math.floor((len - FRAME - TOLERANCE) / anaHop);
  let prevPos = 0; // where the previous frame was actually taken from
  const corrLen = SYN_HOP; // overlap region we try to match
  const DEC = 4; // decimation for the coarse search

  for (let f = 0; f < frames; f++) {
    const nominal = Math.round(f * anaHop);
    let best = nominal;
    if (f > 0) {
      // The ideal continuation of the previous frame starts at prevPos + SYN_HOP.
      const target = prevPos + SYN_HOP;
      const lo = Math.max(0, nominal - TOLERANCE);
      const hi = Math.min(len - FRAME - 1, nominal + TOLERANCE);
      let bestScore = -Infinity;
      // Coarse search.
      for (let cand = lo; cand <= hi; cand += DEC) {
        let s = 0;
        for (let i = 0; i < corrLen; i += DEC) s += mid[target + i] * mid[cand + i];
        if (s > bestScore) { bestScore = s; best = cand; }
      }
      // Fine search around the coarse optimum.
      const c0 = best;
      bestScore = -Infinity;
      for (let cand = Math.max(lo, c0 - DEC); cand <= Math.min(hi, c0 + DEC); cand++) {
        let s = 0;
        for (let i = 0; i < corrLen; i += 2) s += mid[target + i] * mid[cand + i];
        if (s > bestScore) { bestScore = s; best = cand; }
      }
    }
    prevPos = best;
    const outPos = f * SYN_HOP;
    for (let ch = 0; ch < channels.length; ch++) {
      const src = channels[ch];
      const dst = out[ch];
      for (let i = 0; i < FRAME; i++) dst[outPos + i] += src[best + i] * win[i];
    }
    for (let i = 0; i < FRAME; i++) norm[outPos + i] += win[i];
    if (onProgress && f % 512 === 0) onProgress(f / frames);
  }

  const finalLen = Math.round(len * factor);
  return out.map((c) => {
    const r = new Float32Array(finalLen);
    for (let i = 0; i < finalLen; i++) {
      const n = norm[i];
      r[i] = n > 1e-3 ? c[i] / n : c[i];
    }
    return r;
  });
}

/** Cubic (Catmull-Rom) resampling: output length = input length / ratio. */
export function resample(channel, ratio) {
  if (Math.abs(ratio - 1) < 1e-6) return channel.slice();
  const outLen = Math.floor(channel.length / ratio);
  const out = new Float32Array(outLen);
  const n = channel.length;
  const at = (i) => channel[i < 0 ? 0 : i >= n ? n - 1 : i];
  for (let j = 0; j < outLen; j++) {
    const x = j * ratio;
    const i = Math.floor(x);
    const t = x - i;
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    out[j] =
      p1 +
      0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }
  return out;
}

/**
 * @param {Float32Array[]} channels
 * @param {{semitones?:number,cents?:number,tempo?:number}} params
 */
export function pitchTempo(channels, { semitones = 0, cents = 0, tempo = 1 } = {}, onProgress) {
  const p = Math.pow(2, (semitones + cents / 100) / 12);
  const t = Math.min(4, Math.max(0.25, tempo));
  const stretched = timeStretch(channels, p / t, (x) => onProgress?.(x * 0.9));
  const result = stretched.map((c) => resample(c, p));
  onProgress?.(1);
  return result;
}
