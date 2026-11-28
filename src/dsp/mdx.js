// MDX-Net (UVR) neural source separation: pre/post-processing.
//
// The ONNX graph works on spectrogram chunks, not audio. This module turns
// 44.1 kHz stereo audio into [1, 4, dim_f, dim_t] tensors (real/imag of L and R),
// hands each chunk to `runChunk` (ONNX Runtime Web/Node), and turns the predicted
// spectrograms back into audio. It mirrors UVR's reference implementation:
// centred STFT with a periodic Hann window, reflect padding, only the first dim_f
// bins kept (the rest zero-filled on the way back), chunks overlapped by n_fft/2
// on each side and trimmed, primary stem scaled by `compensate`.

export const MDX_MODELS = {
  'inst-hq4': {
    label: 'UVR MDX-Net Inst HQ 4',
    file: 'UVR-MDX-NET-Inst_HQ_4.onnx',
    url: 'https://huggingface.co/aaatmy/uvr-mdx-net-onnx/resolve/main/UVR-MDX-NET-Inst_HQ_4.onnx',
    sha256: '3c4b5b9b05090fdf238f38ba5046813982d50e2a652e9cb3324ea79720c3c9c8',
    bytes: 59074342,
    primary: 'instrumental',
    nFft: 5120,
    hop: 1024,
    dimF: 2560,
    dimT: 256,
    compensate: 1.019,
  },
};

export const MDX_SAMPLE_RATE = 44100;

// ---------------------------------------------------------------- FFT for n = 2^p * m

const plans = new Map();

function radix2Plan(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0, x = i; b < levels; b++, x >>= 1) r = (r << 1) | (x & 1);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
  return { rev, cos, sin };
}

function fft2(re, im, n, p, inverse) {
  const { rev, cos, sin } = p;
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step], wi = sign * sin[k * step];
        const a = start + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
}

/** Plan for n = m * 2^p with small odd m (decimation in time into m radix-2 FFTs). */
function plan(n) {
  let p = plans.get(n);
  if (p) return p;
  let m = n;
  while (m % 2 === 0) m /= 2;
  const sub = n / m;
  const twc = new Float64Array(n), tws = new Float64Array(n);
  for (let i = 0; i < n; i++) { twc[i] = Math.cos((2 * Math.PI * i) / n); tws[i] = Math.sin((2 * Math.PI * i) / n); }
  p = {
    n, m, sub, r2: radix2Plan(sub), twc, tws,
    subRe: Array.from({ length: m }, () => new Float64Array(sub)),
    subIm: Array.from({ length: m }, () => new Float64Array(sub)),
  };
  plans.set(n, p);
  return p;
}

/** In-place complex FFT of any length 2^p * m. Inverse is unnormalised. */
export function fftN(re, im, inverse = false) {
  const n = re.length;
  const p = plan(n);
  const { m, sub, subRe, subIm, twc, tws } = p;
  if (m === 1) return fft2(re, im, n, p.r2, inverse);
  for (let r = 0; r < m; r++) {
    const sr = subRe[r], si = subIm[r];
    for (let j = 0; j < sub; j++) { sr[j] = re[j * m + r]; si[j] = im[j * m + r]; }
    fft2(sr, si, sub, p.r2, inverse);
  }
  const sign = inverse ? 1 : -1;
  for (let k = 0; k < n; k++) {
    const kk = k % sub;
    let ar = subRe[0][kk], ai = subIm[0][kk];
    for (let r = 1; r < m; r++) {
      const idx = (r * k) % n;
      const wr = twc[idx], wi = sign * tws[idx];
      const xr = subRe[r][kk], xi = subIm[r][kk];
      ar += xr * wr - xi * wi;
      ai += xr * wi + xi * wr;
    }
    re[k] = ar; im[k] = ai;
  }
}

// ---------------------------------------------------------------- spectrogram chunk I/O

function periodicHann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

function reflectIndex(i, len) {
  // torch.stft(center=True, pad_mode='reflect') semantics
  while (i < 0 || i >= len) {
    if (i < 0) i = -i;
    if (i >= len) i = 2 * (len - 1) - i;
  }
  return i;
}

/** waves: [L, R] Float32Array of length chunkSize -> Float32Array [4 * dimF * dimT]. */
function stftChunk(L, R, cfg, win, sign = 1) {
  const { nFft: n, hop, dimF, dimT } = cfg;
  const len = L.length;
  const out = new Float32Array(4 * dimF * dimT);
  const re = new Float64Array(n), im = new Float64Array(n);
  const plane = dimF * dimT;
  for (let t = 0; t < dimT; t++) {
    const start = t * hop - n / 2;
    for (let j = 0; j < n; j++) {
      const idx = reflectIndex(start + j, len);
      re[j] = L[idx] * win[j];
      im[j] = R[idx] * win[j];
    }
    fftN(re, im, false);
    for (let k = 0; k < dimF; k++) {
      const nk = (n - k) % n;
      const zr = re[k], zi = im[k], cr = re[nk], ci = -im[nk];
      const o = k * dimT + t;
      out[o] = sign * 0.5 * (zr + cr); // L real
      out[plane + o] = sign * 0.5 * (zi + ci); // L imag
      out[2 * plane + o] = sign * 0.5 * (zi - ci); // R real
      out[3 * plane + o] = sign * -0.5 * (zr - cr); // R imag
    }
  }
  return out;
}

/** spec [4 * dimF * dimT] -> [L, R] of length chunkSize (torch.istft, center=True). */
function istftChunk(spec, cfg, win, chunkSize) {
  const { nFft: n, hop, dimF, dimT } = cfg;
  const plane = dimF * dimT;
  const padded = chunkSize + n;
  const outL = new Float64Array(padded), outR = new Float64Array(padded), env = new Float64Array(padded);
  const re = new Float64Array(n), im = new Float64Array(n);
  const half = n / 2;
  for (let t = 0; t < dimT; t++) {
    re.fill(0); im.fill(0);
    for (let k = 0; k < dimF && k <= half; k++) {
      const o = k * dimT + t;
      const Lr = spec[o], Li = spec[plane + o], Rr = spec[2 * plane + o], Ri = spec[3 * plane + o];
      // Y = L + iR, plus Hermitian mirror conj(L) + i conj(R)
      re[k] = Lr - Ri; im[k] = Li + Rr;
      if (k > 0 && k < half) { re[n - k] = Lr + Ri; im[n - k] = -Li + Rr; }
    }
    fftN(re, im, true);
    const pos = t * hop;
    for (let j = 0; j < n; j++) {
      const w = win[j];
      outL[pos + j] += (re[j] / n) * w;
      outR[pos + j] += (im[j] / n) * w;
      env[pos + j] += w * w;
    }
  }
  const L = new Float32Array(chunkSize), R = new Float32Array(chunkSize);
  for (let i = 0; i < chunkSize; i++) {
    const e = env[i + half];
    const g = e > 1e-11 ? 1 / e : 0;
    L[i] = outL[i + half] * g;
    R[i] = outR[i + half] * g;
  }
  return [L, R];
}

/**
 * Separate a 44.1 kHz stereo track.
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {object} cfg one of MDX_MODELS
 * @param {(input: Float32Array, dims: number[]) => Promise<Float32Array>} runChunk
 * @param {{denoise?: boolean, onProgress?: (p:number)=>void}} opts
 * @returns {Promise<{instrumental: Float32Array[], vocals: Float32Array[]}>}
 */
export async function mdxSeparate(left, right, cfg, runChunk, { denoise = false, onProgress } = {}) {
  const { nFft, hop, dimF, dimT } = cfg;
  const n = left.length;
  const chunkSize = hop * (dimT - 1);
  const trim = nFft / 2;
  const genSize = chunkSize - 2 * trim;
  const pad = genSize + trim - (n % genSize);
  const total = trim + n + pad;
  const mixL = new Float32Array(total), mixR = new Float32Array(total);
  mixL.set(left, trim);
  mixR.set(right, trim);
  const win = periodicHann(nFft);
  const dims = [1, 4, dimF, dimT];

  const chunks = Math.ceil((n + pad) / genSize);
  const outL = new Float32Array(chunks * genSize), outR = new Float32Array(chunks * genSize);
  for (let c = 0, i = 0; i < n + pad; i += genSize, c++) {
    const wl = new Float32Array(chunkSize), wr = new Float32Array(chunkSize);
    wl.set(mixL.subarray(i, Math.min(total, i + chunkSize)));
    wr.set(mixR.subarray(i, Math.min(total, i + chunkSize)));
    const spec = stftChunk(wl, wr, cfg, win);
    let pred = await runChunk(spec, dims);
    if (denoise) {
      // UVR "denoise": average f(x) and -f(-x) to cancel model-specific noise.
      for (let k = 0; k < spec.length; k++) spec[k] = -spec[k];
      const neg = await runChunk(spec, dims);
      const avg = new Float32Array(pred.length);
      for (let k = 0; k < avg.length; k++) avg[k] = 0.5 * (pred[k] - neg[k]);
      pred = avg;
    }
    const [tl, tr] = istftChunk(pred, cfg, win, chunkSize);
    outL.set(tl.subarray(trim, chunkSize - trim), c * genSize);
    outR.set(tr.subarray(trim, chunkSize - trim), c * genSize);
    onProgress?.(Math.min(1, (i + genSize) / (n + pad)));
  }

  const primL = new Float32Array(n), primR = new Float32Array(n);
  const secL = new Float32Array(n), secR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    primL[i] = outL[i] * cfg.compensate;
    primR[i] = outR[i] * cfg.compensate;
    secL[i] = left[i] - primL[i];
    secR[i] = right[i] - primR[i];
  }
  return cfg.primary === 'instrumental'
    ? { instrumental: [primL, primR], vocals: [secL, secR] }
    : { instrumental: [secL, secR], vocals: [primL, primR] };
}
