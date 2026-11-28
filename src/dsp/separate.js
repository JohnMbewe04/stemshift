// Spectral centre-channel separation.
//
// Lead vocals are almost always mixed dead-centre (identical in L and R),
// while most instruments carry some stereo width. For each STFT bin we
// measure how "centred" it is (normalised real cross-correlation of L and R)
// and subtract the centred part, but only inside a vocal frequency band so
// that bass and kick drum (also centred) survive. This beats plain L-R
// cancellation: it keeps stereo, keeps the low end, and only removes what is
// actually centred at that moment.
//
// L and R are transformed together in one complex FFT (z = L + iR).

import { fft } from './fft.js';

export const DEFAULT_SEPARATION = {
  strength: 1.0, // 0..1, how much of the centre to remove
  width: 0.35, // 0.05..0.9, how "off-centre" a bin may be and still count as vocal
  lowHz: 140, // keep everything below (bass, kick)
  highHz: 9000, // keep everything above (cymbal air)
  smoothing: 0.55, // 0..0.95, temporal mask smoothing (less "musical noise")
};

function bandGain(f, lowHz, highHz) {
  // Half-octave smooth edges.
  const edge = (x) => Math.min(1, Math.max(0, x));
  const lo = edge(Math.log2(f / lowHz) * 2 + 0.5);
  const hi = edge(Math.log2(highHz / f) * 2 + 0.5);
  return lo * hi;
}

/**
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {number} sampleRate
 * @param {object} opts see DEFAULT_SEPARATION
 * @param {(p:number)=>void} [onProgress]
 * @returns {{left:Float32Array,right:Float32Array,vocals:Float32Array,stereoCorrelation:number}}
 */
export function separate(left, right, sampleRate, opts = {}, onProgress) {
  const o = { ...DEFAULT_SEPARATION, ...opts };
  const N = 4096;
  const H = N / 4;
  const len = left.length;
  const padded = len + 2 * N;

  // sqrt-Hann analysis + synthesis window; Hann^2 overlap-add at 75% sums to 2... we use
  // sqrt-hann on both sides so the product is Hann, which sums to 2 at hop N/4.
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const olaNorm = 1 / 2;

  const inL = new Float64Array(padded);
  const inR = new Float64Array(padded);
  for (let i = 0; i < len; i++) {
    inL[i + N] = left[i];
    inR[i + N] = right[i];
  }
  const outL = new Float64Array(padded);
  const outR = new Float64Array(padded);

  const half = N / 2;
  const gain = new Float64Array(half + 1);
  for (let k = 0; k <= half; k++) {
    const f = (k * sampleRate) / N;
    gain[k] = k === 0 ? 0 : bandGain(f, o.lowHz, o.highHz) * o.strength;
  }
  const t0 = 1 - Math.min(0.95, Math.max(0.02, o.width));
  const prevMask = new Float64Array(half + 1);
  const a = Math.min(0.95, Math.max(0, o.smoothing));

  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const Lr = new Float64Array(half + 1), Li = new Float64Array(half + 1);
  const Rr = new Float64Array(half + 1), Ri = new Float64Array(half + 1);

  // Global stereo correlation (to warn about mono sources).
  let sLL = 0, sRR = 0, sLR = 0;
  for (let i = 0; i < len; i += 4) {
    sLL += left[i] * left[i];
    sRR += right[i] * right[i];
    sLR += left[i] * right[i];
  }
  const stereoCorrelation = sLR / Math.sqrt(sLL * sRR + 1e-12);

  const frames = Math.floor((padded - N) / H) + 1;
  for (let fIdx = 0; fIdx < frames; fIdx++) {
    const pos = fIdx * H;
    for (let i = 0; i < N; i++) {
      re[i] = inL[pos + i] * win[i];
      im[i] = inR[pos + i] * win[i];
    }
    fft(re, im, false);
    // Unpack two real spectra from one complex spectrum.
    for (let k = 0; k <= half; k++) {
      const nk = (N - k) & (N - 1);
      const zr = re[k], zi = im[k], cr = re[nk], ci = -im[nk];
      Lr[k] = 0.5 * (zr + cr);
      Li[k] = 0.5 * (zi + ci);
      // (Z[k] - conj(Z[N-k])) / (2i)
      Rr[k] = 0.5 * (zi - ci);
      Ri[k] = -0.5 * (zr - cr);
    }
    for (let k = 0; k <= half; k++) {
      const g = gain[k];
      if (g === 0) { prevMask[k] = 0; continue; }
      const cross = Lr[k] * Rr[k] + Li[k] * Ri[k];
      const pw = Lr[k] * Lr[k] + Li[k] * Li[k] + Rr[k] * Rr[k] + Ri[k] * Ri[k] + 1e-20;
      const psi = (2 * cross) / pw; // 1 = perfectly centred, <=0 = side/out-of-phase
      let m = (psi - t0) / (1 - t0);
      m = m <= 0 ? 0 : m >= 1 ? 1 : m * m * (3 - 2 * m); // smoothstep
      m = a * prevMask[k] + (1 - a) * m;
      prevMask[k] = m;
      const s = g * m * 0.5;
      const cR = s * (Lr[k] + Rr[k]);
      const cI = s * (Li[k] + Ri[k]);
      Lr[k] -= cR; Li[k] -= cI;
      Rr[k] -= cR; Ri[k] -= cI;
    }
    // Repack Y = L' + i R' (both Hermitian) into a full spectrum.
    for (let k = 0; k <= half; k++) {
      re[k] = Lr[k] - Ri[k];
      im[k] = Li[k] + Rr[k];
      if (k > 0 && k < half) {
        const nk = N - k;
        // conj(L') + i conj(R')
        re[nk] = Lr[k] + Ri[k];
        im[nk] = -Li[k] + Rr[k];
      }
    }
    fft(re, im, true);
    for (let i = 0; i < N; i++) {
      const w = (win[i] * olaNorm) / N;
      outL[pos + i] += re[i] * w;
      outR[pos + i] += im[i] * w;
    }
    if (onProgress && fIdx % 256 === 0) onProgress(fIdx / frames);
  }

  const L = new Float32Array(len);
  const R = new Float32Array(len);
  const vocals = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const l = outL[i + N], r = outR[i + N];
    L[i] = l;
    R[i] = r;
    vocals[i] = 0.5 * ((left[i] - l) + (right[i] - r));
  }
  onProgress?.(1);
  return { left: L, right: R, vocals, stereoCorrelation };
}
