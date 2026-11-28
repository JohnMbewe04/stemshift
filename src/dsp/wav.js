// 16-bit PCM WAV encoding helpers.

export function encodeWav(channels, sampleRate) {
  const numCh = channels.length;
  const len = channels[0].length;
  const dataBytes = len * numCh * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, numCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * numCh * 2, true);
  v.setUint16(32, numCh * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return buf;
}

/** Mono, low-rate copy for speech/lyrics transcription (anti-aliased by box filter). */
export function toSpeechMono(channel, sampleRate, targetRate = 16000) {
  const ratio = sampleRate / targetRate;
  const outLen = Math.floor(channel.length / ratio);
  const out = new Float32Array(outLen);
  const span = Math.max(1, Math.round(ratio));
  let peak = 1e-9;
  for (let j = 0; j < outLen; j++) {
    const start = Math.floor(j * ratio);
    let s = 0;
    for (let k = 0; k < span; k++) s += channel[start + k] || 0;
    out[j] = s / span;
    peak = Math.max(peak, Math.abs(out[j]));
  }
  // Normalise to -1 dBFS so quiet extracted vocals are audible to the model.
  const g = 0.89 / peak;
  for (let j = 0; j < outLen; j++) out[j] *= g;
  return out;
}
