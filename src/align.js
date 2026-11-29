// Lines up imported lyrics with the captured audio, using the separated vocal
// stem as the reference. Published timings (LRCLIB, subtitles) belong to some
// other copy of the song: a music video adds an intro, the capture trims
// leading silence, a radio edit drifts. So:
//   1. vocalActivity(): how strongly someone is singing, every 50 ms
//   2. alignOffset(): the single shift that best puts lyric lines on singing
//   3. refineLines(): small per-line corrections, smoothed across neighbours
//   4. spreadOverVocals(): untimed lyrics laid out over the sung sections

export const HOP = 0.05; // seconds per activity frame

/** 0..1 vocal activity per HOP seconds of the (mono or stereo) vocal stem. */
export function vocalActivity(channels, sampleRate) {
  const len = channels[0].length;
  const step = Math.round(sampleRate * HOP);
  const n = Math.floor(len / step);
  const db = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    const o = f * step;
    for (let i = 0; i < step; i += 2) {
      let v = 0;
      for (const ch of channels) v += ch[o + i];
      v /= channels.length;
      s += v * v;
    }
    db[f] = 10 * Math.log10(s / (step / 2) + 1e-12);
  }
  const sorted = Float32Array.from(db).sort();
  const floor = sorted[Math.floor(n * 0.2)] ?? -90;
  const top = sorted[Math.floor(n * 0.97)] ?? -10;
  const lo = floor + Math.max(6, (top - floor) * 0.25);
  const act = new Float32Array(n);
  for (let f = 0; f < n; f++) act[f] = Math.min(1, Math.max(0, (db[f] - lo) / Math.max(3, top - lo)));
  // light smoothing so consonant gaps inside a phrase don't count as silence
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let m = 0;
    for (let k = -2; k <= 2; k++) m = Math.max(m, act[f + k] ?? 0);
    out[f] = 0.5 * act[f] + 0.5 * m;
  }
  return out;
}

/** How long a line is actually sung: until the next line, capped by its length. */
function sungSpan(lines, i) {
  const l = lines[i];
  const next = lines[i + 1];
  const words = l.text.split(/\s+/).length;
  const cap = 1.2 + words * 0.45;
  let end = Number.isFinite(l.end) && l.end > l.start ? l.end : l.start + cap;
  if (next) end = Math.min(end, next.start);
  return [l.start, Math.min(end, l.start + cap)];
}

function prefix(act) {
  let mean = 0;
  for (const v of act) mean += v;
  mean /= act.length || 1;
  const P = new Float64Array(act.length + 1);
  for (let i = 0; i < act.length; i++) P[i + 1] = P[i] + (act[i] - mean);
  return P;
}

function spanScore(P, s, e) {
  const n = P.length - 1;
  const a = Math.max(0, Math.min(n, Math.round(s / HOP)));
  const b = Math.max(0, Math.min(n, Math.round(e / HOP)));
  return P[b] - P[a];
}

// Singing should *begin* at a line's start: activity just after minus just before.
const ONSET = 0.3;
function onsetScore(P, s) {
  return (spanScore(P, s, s + ONSET) - spanScore(P, s - ONSET, s)) * 1.5;
}
function lineScore(P, span, d) {
  return spanScore(P, span[0] + d, span[1] + d) + onsetScore(P, span[0] + d);
}

/**
 * Best global shift (seconds, added to every timestamp) and a confidence
 * score: how far the best shift stands out from all the others (z-score).
 */
export function alignOffset(lines, act, { min = -20, max = 90 } = {}) {
  if (!lines.length || !act.length) return { offset: 0, confidence: 0 };
  const P = prefix(act);
  const spans = lines.map((_, i) => sungSpan(lines, i));
  const total = spans.reduce((t, [s, e]) => t + (e - s), 0) / HOP || 1;
  const scores = [];
  let best = { offset: 0, score: -Infinity };
  for (let off = min; off <= max + 1e-9; off += HOP) {
    let sc = 0;
    for (const sp of spans) sc += lineScore(P, sp, off);
    sc /= total;
    scores.push(sc);
    if (sc > best.score) best = { offset: Math.round(off * 100) / 100, score: sc };
  }
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const sd = Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length) || 1;
  return { offset: best.offset, confidence: (best.score - mean) / sd, fit: best.score };
}

/** Applies `offset`, then nudges each line (±window s) towards the singing, smoothed over neighbours. */
export function refineLines(lines, act, offset, { window = 1.2 } = {}) {
  const P = prefix(act);
  const shifted = lines.map((l) => ({ ...l, start: l.start + offset, end: (Number.isFinite(l.end) ? l.end : l.start + 4) + offset }));
  const deltas = shifted.map((_, i) => {
    let best = 0;
    let bestSc = -Infinity;
    for (let d = -window; d <= window + 1e-9; d += HOP) {
      let sc = 0;
      for (let k = Math.max(0, i - 1); k <= Math.min(shifted.length - 1, i + 1); k++) {
        sc += lineScore(P, sungSpan(shifted, k), d) * (k === i ? 1 : 0.35);
      }
      sc -= Math.abs(d) * 0.4; // prefer staying put when the evidence is flat
      if (sc > bestSc) { bestSc = sc; best = d; }
    }
    return best;
  });
  // median over 5 lines: one noisy line can't drag itself away from its neighbours
  const smooth = deltas.map((_, i) => {
    const w = deltas.slice(Math.max(0, i - 2), i + 3).sort((a, b) => a - b);
    return w[Math.floor(w.length / 2)];
  });
  const out = shifted.map((l, i) => ({ ...l, start: Math.max(0, l.start + smooth[i]), end: Math.max(0, l.end + smooth[i]) }));
  // keep order and give every line a sensible end
  for (let i = 0; i < out.length; i++) {
    if (i && out[i].start < out[i - 1].start + 0.2) out[i].start = out[i - 1].start + 0.2;
    const next = out[i + 1];
    if (next && out[i].end > next.start) out[i].end = Math.max(out[i].start + 0.4, next.start);
  }
  return out;
}

/** For lyrics without timings: spread lines over the sung parts, in proportion to their length. */
export function spreadOverVocals(texts, act) {
  const voiced = [];
  let cur = null;
  let gap = 0;
  for (let f = 0; f < act.length; f++) {
    if (act[f] > 0.3) {
      if (!cur) cur = { s: f, e: f };
      cur.e = f;
      gap = 0;
    } else if (cur && ++gap > 12) {
      voiced.push(cur);
      cur = null;
    }
  }
  if (cur) voiced.push(cur);
  const totalVoiced = voiced.reduce((t, v) => t + (v.e - v.s + 1), 0);
  if (!totalVoiced || !texts.length) return [];
  const weights = texts.map((t) => Math.max(4, t.length));
  const sum = weights.reduce((a, b) => a + b, 0);
  const at = (frames) => {
    for (const v of voiced) {
      const len = v.e - v.s + 1;
      if (frames <= len) return (v.s + frames) * HOP;
      frames -= len;
    }
    const last = voiced[voiced.length - 1];
    return (last.e + 1) * HOP;
  };
  let acc = 0;
  return texts.map((text, i) => {
    const s = at((acc / sum) * totalVoiced);
    acc += weights[i];
    const e = at((acc / sum) * totalVoiced);
    return { start: s, end: Math.max(s + 0.5, e), text };
  });
}
