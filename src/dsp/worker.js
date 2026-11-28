// DSP worker: keeps the heavy number crunching off the UI thread.
import { separate } from './separate.js';
import { pitchTempo, resample } from './stretch.js';
import { analyze } from './analyze.js';
import { encodeWav, toSpeechMono } from './wav.js';

self.onmessage = (e) => {
  const { id, op, payload } = e.data;
  const progress = (p) => self.postMessage({ id, progress: p });
  try {
    let result;
    let transfer = [];
    switch (op) {
      case 'separate': {
        const { left, right, sampleRate, options } = payload;
        const r = separate(left, right, sampleRate, options, progress);
        result = r;
        transfer = [r.left.buffer, r.right.buffer, r.vocals.buffer];
        break;
      }
      case 'pitchTempo': {
        const { channels, params } = payload;
        const out = pitchTempo(channels, params, progress);
        result = { channels: out };
        transfer = out.map((c) => c.buffer);
        break;
      }
      case 'resample': {
        const { channels, ratio } = payload;
        const out = channels.map((c) => resample(c, ratio));
        result = { channels: out };
        transfer = out.map((c) => c.buffer);
        break;
      }
      case 'analyze': {
        const { left, right, sampleRate } = payload;
        result = analyze(left, right, sampleRate);
        break;
      }
      case 'speechWav': {
        const { channel, sampleRate } = payload;
        const mono = toSpeechMono(channel, sampleRate, 16000);
        const wav = encodeWav([mono], 16000);
        result = { wav, seconds: mono.length / 16000 };
        transfer = [wav];
        break;
      }
      case 'wav': {
        const { channels, sampleRate } = payload;
        const wav = encodeWav(channels, sampleRate);
        result = { wav };
        transfer = [wav];
        break;
      }
      default:
        throw new Error(`Unknown op ${op}`);
    }
    self.postMessage({ id, result }, transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.stack || err) });
  }
};
