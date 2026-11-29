// StemShift Studio: capture -> separate stems -> mix & reshape -> lyrics -> export.
import * as AI from './ai.js';
import { transposeKey } from './dsp/analyze.js';
import { dropDigitalGaps } from './dsp/gaps.js';
import { renderKaraokeMp4 } from './karaoke.js';
import { youtubeInfo, findLrclib } from './lyrics-source.js';
import { vocalActivity, alignOffset, refineLines, spreadOverVocals } from './align.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const sourceTabId = Number(params.get('source')) || null;
// 'panel' = docked in Chrome's side panel next to the video; 'tab' = its own tab.
const VIEW = params.get('view') === 'panel' ? 'panel' : 'tab';
document.documentElement.dataset.view = VIEW;

// The whole studio runs at 44.1 kHz: the rate the separation model was trained on.
// Chrome resamples the tab capture and the speakers for us.
const SR = 44100;
const DEFAULT_SHAPE = { semitones: 0, cents: 0, tempo: 1, bass: 0, mid: 0, treble: 0, reverb: 0, volume: 1 };

const state = {
  original: null, // { left, right }
  stems: null, // { inst: [L, R], voc: [L, R] | [mono] }
  engine: 'ai',
  engineUsed: null,
  analysis: null,
  shape: { ...DEFAULT_SHAPE },
  mixer: { inst: { vol: 1, mute: false, solo: false }, voc: { vol: 0.6, mute: true, solo: false } },
  ab: false,
  rendered: null, // { key, inst, voc, tempo, duration, peaks: { inst, voc } }
  renderToken: 0,
  lyrics: [], // { start, end, text, orig }
  undo: [],
  language: 'und',
  title: '',
  url: '',
  playing: false,
  startAt: 0,
  offset: 0,
  nodes: null,
  activeLine: -1,
  aiReady: false,
  sepBackend: 'auto',
};

// ------------------------------------------------------------------ utilities

function fmt(sec) {
  if (!Number.isFinite(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
function fmtT(sec) {
  return `${fmt(sec)}.${Math.floor((sec % 1) * 10)}`;
}
function fmtLrc(sec) {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(2).padStart(5, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}
function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function download(data, name, type) {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
function safeName(s) {
  return (s || 'track').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'track';
}
function banner(msg, kind = 'info') {
  const el = $('banner');
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.className = `banner ${kind === 'error' ? 'error' : ''}`;
  el.hidden = false;
}
$('banner').addEventListener('click', () => banner(null));

function setProgress(el, p) {
  el.hidden = p == null;
  if (p != null) el.firstElementChild.style.width = `${Math.round(p * 100)}%`;
}
function busy(btn, on, label) {
  btn.disabled = on;
  btn.classList.toggle('spin', on);
  if (label) btn.textContent = label;
}
function led(id, cls) {
  $(id).className = `led ${cls || ''}`;
}
function setBadge(el, source) {
  el.hidden = !source;
  el.className = `badge ${source === 'on-device' ? 'device' : 'cloud'}`;
  el.textContent = source === 'on-device' ? '⚡ Gemini Nano · on-device' : '☁ Gemini · cloud';
}
function aiError(e) {
  console.error(e);
  const msg = String(e?.message || e);
  if (/app.?check|appcheck|401|403|PERMISSION_DENIED/i.test(msg)) {
    return 'Firebase rejected the request (App Check). Register this browser\'s debug token in Firebase console › App Check › Manage debug tokens, then add it in Settings.';
  }
  if (/not configured/i.test(msg)) return msg;
  if (/abort|timed? ?out|timeout/i.test(msg)) {
    return 'The cloud model took too long to answer. Try again, or switch the cloud_model Remote Config value to another Gemini model.';
  }
  return `AI request failed: ${msg}`;
}

// ------------------------------------------------------------------ workers

function workerClient(url, opts) {
  const w = new Worker(url, opts);
  let seq = 0;
  const pending = new Map();
  w.onmessage = (e) => {
    const { id, type, result, error } = e.data;
    const p = pending.get(id);
    if (!p) return;
    if (type === 'progress' || (e.data.progress != null && result === undefined && !error)) {
      p.onProgress?.(type === 'progress' ? e.data : e.data.progress);
      return;
    }
    pending.delete(id);
    if (error) p.reject(new Error(error));
    else p.resolve(result);
  };
  w.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || 'Worker crashed'));
    pending.clear();
  };
  return (op, payload, transfer = [], onProgress) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ id, op, payload }, transfer);
  });
}
const dsp = workerClient('dsp-worker.js');
let sepWorker = null;
const sep = (...args) => (sepWorker ||= workerClient('sep-worker.js', { type: 'module' }))(...args);

// ------------------------------------------------------------------ audio graph

const ctx = new AudioContext({ latencyHint: 'playback', sampleRate: SR });

function makeImpulse(c, seconds = 2.6) {
  const len = Math.floor(c.sampleRate * seconds);
  const ir = c.createBuffer(2, len, c.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    let seed = 1234 + ch * 777;
    for (let i = 0; i < len; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0; // deterministic noise
      const n = seed / 2147483648 - 1;
      d[i] = n * Math.pow(1 - i / len, 3.2) * (i < 64 ? i / 64 : 1);
    }
  }
  return ir;
}

/** Two stem inputs -> EQ -> reverb -> master. Used live and in OfflineAudioContext exports. */
function buildChain(c, destination) {
  const inst = c.createGain();
  const voc = c.createGain();
  const low = c.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 220;
  const mid = c.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1200; mid.Q.value = 0.8;
  const high = c.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 4500;
  const dry = c.createGain();
  const wet = c.createGain();
  const verb = c.createConvolver(); verb.buffer = makeImpulse(c);
  const master = c.createGain();
  inst.connect(low); voc.connect(low);
  low.connect(mid); mid.connect(high);
  high.connect(dry); dry.connect(master);
  high.connect(verb); verb.connect(wet); wet.connect(master);
  master.connect(destination);
  return {
    inst,
    voc,
    set(s, gains) {
      low.gain.value = s.bass;
      mid.gain.value = s.mid;
      high.gain.value = s.treble;
      dry.gain.value = 1 - 0.35 * s.reverb;
      wet.gain.value = 0.55 * s.reverb;
      master.gain.value = s.volume;
      if (gains) {
        inst.gain.setTargetAtTime(gains.inst, c.currentTime, 0.015);
        voc.gain.setTargetAtTime(gains.voc, c.currentTime, 0.015);
      }
    },
  };
}

const analyser = ctx.createAnalyser();
analyser.fftSize = 2048;
analyser.minDecibels = -88;
analyser.maxDecibels = -12;
analyser.smoothingTimeConstant = 0.6;
analyser.connect(ctx.destination);
const chain = buildChain(ctx, analyser);

function laneGain(name, forExport = false) {
  const m = state.mixer;
  if (state.ab && !forExport) return 1;
  const l = m[name];
  if (m.inst.solo || m.voc.solo) return l.solo ? l.vol : 0;
  return l.mute ? 0 : l.vol;
}
function applyMix() {
  chain.set(state.shape, { inst: laneGain('inst'), voc: laneGain('voc') });
  $('laneInst').classList.toggle('muted', laneGain('inst') === 0);
  $('laneVoc').classList.toggle('muted', laneGain('voc') === 0);
}
applyMix();

// ------------------------------------------------------------------ knobs

/** Turns each `input.knob` range into a rotary knob: vertical drag, wheel, keys, double-click reset. */
function initKnobs() {
  for (const input of document.querySelectorAll('input.knob')) {
    const ui = document.createElement('div');
    ui.className = 'knob-ui';
    ui.innerHTML = '<div class="cap"></div>';
    input.before(ui);
    const min = +input.min, max = +input.max, step = +input.step || 1;
    const bipolar = min < 0 && max > 0;
    if (bipolar) ui.classList.add('bipolar');
    const paint = () => {
      const f = (input.value - min) / (max - min);
      ui.style.setProperty('--rot', `${-135 + f * 270}deg`);
      if (bipolar) {
        const z = (0 - min) / (max - min);
        ui.style.setProperty('--a0', `${Math.min(f, z) * 270}deg`);
        ui.style.setProperty('--a1', `${Math.max(f, z) * 270}deg`);
      } else {
        ui.style.setProperty('--fill', `${f * 270}deg`);
      }
    };
    input._paint = paint;
    paint();
    input.addEventListener('input', paint);
    const set = (v) => {
      const q = Math.min(max, Math.max(min, Math.round(v / step) * step));
      if (+input.value === q) return false;
      input.value = q;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };
    let drag = null;
    input.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      input.focus();
      input.setPointerCapture(e.pointerId);
      drag = { y: e.clientY, v: +input.value, moved: false };
    });
    input.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const range = max - min;
      const fine = e.shiftKey ? 0.25 : 1;
      if (set(drag.v + ((drag.y - e.clientY) / 160) * range * fine)) drag.moved = true;
    });
    const end = () => {
      if (drag?.moved) input.dispatchEvent(new Event('change', { bubbles: true }));
      drag = null;
    };
    input.addEventListener('pointerup', end);
    input.addEventListener('pointercancel', end);
    input.addEventListener('mousedown', (e) => e.preventDefault());
    let wheelTimer = null;
    input.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (set(+input.value + (e.deltaY < 0 ? step : -step))) {
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => input.dispatchEvent(new Event('change', { bubbles: true })), 350);
      }
    }, { passive: false });
    input.addEventListener('dblclick', () => {
      if (set(+(input.dataset.default ?? 0))) input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
}
initKnobs();

// ------------------------------------------------------------------ capture

let stream = null;
let capCtx = null; // capture runs at the device's native rate; we resample to 44.1 kHz afterwards
let capSource = null;
let recorder = null;
let monitorGain = null;
let capAnalyser = null;
let recording = false;
let recPaused = false;
let recRate = 1;
let chunksL = [];
let chunksR = [];
let recSamples = 0;
let sourceInfo = null;

// Talks to the content script in the YouTube tab. After the extension is
// reloaded, tabs that were already open keep a stale script that can't answer,
// so inject a fresh copy and ask again.
async function tabInfo() {
  if (!sourceTabId) return null;
  try {
    return await chrome.tabs.sendMessage(sourceTabId, { cmd: 'info' });
  } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId: sourceTabId }, files: ['content.js'] });
    return await chrome.tabs.sendMessage(sourceTabId, { cmd: 'info' });
  } catch {
    return null;
  }
}

async function initCapture() {
  if (!sourceTabId) {
    $('sourceInfo').textContent = 'No source tab. Open a YouTube video and click the StemShift toolbar icon, or load an audio file below.';
    return;
  }
  sourceInfo = await tabInfo();
  if (sourceInfo?.title) {
    state.title = sourceInfo.title;
    state.url = sourceInfo.url;
    $('trackTitle').textContent = sourceInfo.title;
    $('sourceInfo').textContent = `Bound to: ${sourceInfo.title}${sourceInfo.duration ? ` (${fmt(sourceInfo.duration)})` : ''}. “Capture from start” rewinds the video, plays it and records until it ends.`;
  } else {
    const tab = await chrome.tabs.get(sourceTabId).catch(() => null);
    state.title = tab?.title || 'Captured audio';
    state.url = tab?.url || '';
    $('trackTitle').textContent = state.title;
    $('sourceInfo').textContent = 'Bound to a tab that isn\'t a YouTube watch page (or needs a reload). You can still capture: press Capture, then play the audio in that tab yourself.';
    $('captureRate').value = '1';
    $('captureRate').disabled = true;
  }
  // The button stays clickable: if tab audio setup fails now, pressing it retries.
  $('captureBtn').disabled = false;
  await ensureCapture().catch((e) => banner(e.message, 'error'));
}

let captureSetup = null;
function ensureCapture() {
  if (recorder) return Promise.resolve();
  if (!captureSetup) captureSetup = setupCaptureGraph().catch((e) => { captureSetup = null; throw e; });
  return captureSetup;
}

async function setupCaptureGraph() {
  const res = await chrome.runtime.sendMessage({ type: 'get-stream-id', sourceTabId });
  if (!res?.streamId) {
    const why = res?.error || 'unknown error';
    const hint = /active stream/i.test(why)
      ? 'Another StemShift studio is already capturing that tab. Close it, then press Capture again.'
      : VIEW === 'panel'
        ? 'Click the StemShift icon on the YouTube tab again, or use ⤢ Expand to open the studio in its own tab.'
        : 'Go back to the YouTube tab and click the StemShift icon again.';
    throw new Error(`Couldn't capture that tab: ${why}. ${hint}`);
  }
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: res.streamId } },
    video: false,
  });
  capCtx = new AudioContext({ latencyHint: 'interactive' });
  await capCtx.audioWorklet.addModule('capture-worklet.js');
  capSource = capCtx.createMediaStreamSource(stream);
  recorder = new AudioWorkletNode(capCtx, 'recorder', { channelCount: 2, channelCountMode: 'explicit', numberOfOutputs: 1 });
  const sink = capCtx.createGain();
  sink.gain.value = 0;
  capSource.connect(recorder).connect(sink).connect(capCtx.destination);
  // Tab capture mutes the tab; route it back out so the user still hears it.
  monitorGain = capCtx.createGain();
  capSource.connect(monitorGain).connect(capCtx.destination);
  capAnalyser = capCtx.createAnalyser();
  capAnalyser.fftSize = 2048;
  capAnalyser.minDecibels = -88;
  capAnalyser.maxDecibels = -12;
  capSource.connect(capAnalyser);
  recorder.port.onmessage = (e) => {
    if (!recording || recPaused) return;
    chunksL.push(e.data[0]);
    chunksR.push(e.data[1]);
    recSamples += e.data[0].length;
  };
  meterLoop();
}

function meterLoop() {
  const buf = new Float32Array(capAnalyser.fftSize);
  const tick = () => {
    capAnalyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
    $('meterFill').style.width = `${Math.min(100, peak * 110)}%`;
    if (recording) $('captureTimer').textContent = `${fmt((recSamples / capCtx.sampleRate) * recRate)}${sourceInfo?.duration ? ` / ${fmt(sourceInfo.duration)}` : ''}`;
    requestAnimationFrame(tick);
  };
  tick();
}

$('monitorChk').addEventListener('change', (e) => {
  if (monitorGain) monitorGain.gain.value = e.target.checked ? 1 : 0;
});
$('captureRate').addEventListener('change', (e) => {
  const r = +e.target.value;
  const cutoff = Math.round(SR / 2 / r / 100) / 10;
  $('rateHint').textContent = r === 1
    ? 'Audio is recorded from the tab as it plays. Nothing is downloaded from YouTube.'
    : `Plays the video at ${r}× and slows the recording back down: ${Math.round(100 / r)}% of the wait, but detail above about ${cutoff} kHz is lost.`;
});

$('captureBtn').addEventListener('click', async () => {
  if (recording) return;
  banner(null);
  try {
    await ensureCapture();
  } catch (e) {
    banner(e.message, 'error');
    return;
  }
  await Promise.all([ctx.resume(), capCtx.resume()]);
  // YouTube is a single-page app: the tab may be on a different video by now.
  const fresh = await tabInfo();
  if (fresh?.title) {
    sourceInfo = fresh;
    state.title = fresh.title;
    state.url = fresh.url;
    $('trackTitle').textContent = fresh.title;
  }
  stopPlayback();
  chunksL = [];
  chunksR = [];
  recSamples = 0;
  recPaused = false;
  recRate = sourceInfo?.hasVideo ? +$('captureRate').value : 1;
  recording = true;
  recorder.port.postMessage('start');
  $('captureBtn').disabled = true;
  $('stopBtn').disabled = false;
  $('captureRate').disabled = true;
  $('captureBtn').textContent = recRate === 1 ? '● Recording…' : `● Recording at ${recRate}×…`;
  led('recLed', 'rec');
  if (sourceInfo?.hasVideo) {
    const r = await chrome.tabs.sendMessage(sourceTabId, { cmd: 'restart-and-play', rate: recRate }).catch((e) => ({ error: String(e) }));
    if (r?.error) {
      recRate = 1;
      banner(`Couldn't start the video automatically (${r.error}). Press play in the YouTube tab.`);
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.tab?.id !== sourceTabId || !recording) return;
  if (msg?.type === 'source-ended') finishCapture();
  if (msg?.type === 'source-state') recPaused = msg.state === 'waiting';
});
$('stopBtn').addEventListener('click', () => finishCapture());

async function finishCapture() {
  if (!recording) return;
  recording = false;
  recorder.port.postMessage('stop');
  $('stopBtn').disabled = true;
  $('captureBtn').disabled = false;
  $('captureRate').disabled = !sourceInfo?.hasVideo;
  $('captureBtn').textContent = '● Capture again';
  led('recLed', '');
  if (sourceInfo?.hasVideo) chrome.tabs.sendMessage(sourceTabId, { cmd: 'pause' }).catch(() => {});
  const join = (chunks) => {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  };
  let left = join(chunksL);
  let right = join(chunksR);
  chunksL = [];
  chunksR = [];
  // Trim leading/trailing silence.
  const thr = 1e-3;
  let a = 0, b = left.length;
  while (a < b && Math.abs(left[a]) < thr && Math.abs(right[a]) < thr) a++;
  while (b > a && Math.abs(left[b - 1]) < thr && Math.abs(right[b - 1]) < thr) b--;
  left = left.slice(a, b);
  right = right.slice(a, b);
  // Faster-than-1× playback makes Chrome insert short runs of digital silence into the tab audio; cut them.
  if (recRate > 1) ({ left, right } = dropDigitalGaps(left, right));
  const capSR = capCtx.sampleRate;
  if (left.length < (capSR * 2) / recRate) {
    banner('Captured less than 2 seconds of audio. Make sure the video is playing and its tab isn\'t muted, then try again.', 'error');
    return;
  }
  // Convert to the studio's 44.1 kHz. With fast capture the video played faster
  // with pitch correction off, which is plain resampling, so stretching it back by
  // the same factor restores the original pitch and timing exactly.
  const ratio = capSR / (SR * recRate);
  if (Math.abs(ratio - 1) > 1e-6) {
    const res = await dsp('resample', { channels: [left, right], ratio }, [left.buffer, right.buffer]);
    [left, right] = res.channels;
  }
  await loadOriginal(left, right);
}

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    await ctx.resume();
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    const left = buf.getChannelData(0).slice();
    const right = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice();
    state.title = file.name.replace(/\.[^.]+$/, '');
    state.url = '';
    $('trackTitle').textContent = state.title;
    await loadOriginal(left, right);
  } catch (err) {
    banner(`Couldn't decode that file: ${err.message}`, 'error');
  }
  e.target.value = '';
});

async function loadOriginal(left, right) {
  stopPlayback();
  state.original = { left, right };
  state.stems = null;
  state.rendered = null;
  state.offset = 0;
  drawLanes();
  $('lenLabel').textContent = fmt(left.length / SR);
  $('separateBtn').disabled = false;
  dsp('analyze', { left: left.slice(), right: right.slice(), sampleRate: SR }).then((a) => {
    state.analysis = a;
    updateShapeLabels();
  });
  await runSeparation();
}

// ------------------------------------------------------------------ separation

function setEngine(engine) {
  state.engine = engine;
  for (const b of $('engineSeg').querySelectorAll('button')) {
    const on = b.dataset.engine === engine;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  $('aiOptions').hidden = engine !== 'ai';
  $('dspTuning').hidden = engine !== 'dsp';
  $('sepHint').textContent = engine === 'ai'
    ? 'The AI engine splits the song into an instrumental and a vocal stem automatically. No settings to tune.'
    : 'Cancels what\'s mixed dead-centre (the lead vocal) inside the vocal band, keeping stereo instruments, bass and kick. Fast, but tune it per track.';
}
$('engineSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-engine]');
  if (!b) return;
  setEngine(b.dataset.engine);
  chrome.storage.local.set({ engine: b.dataset.engine });
});

function sepOptions() {
  return {
    strength: +$('strength').value / 100,
    width: +$('width').value / 100,
    lowHz: +$('lowHz').value,
    highHz: +$('highHz').value,
  };
}
for (const [id, out, f] of [
  ['strength', 'strengthOut', (v) => `${v}%`],
  ['width', 'widthOut', (v) => v],
  ['lowHz', 'lowOut', (v) => `${v} Hz`],
  ['highHz', 'highOut', (v) => `${(v / 1000).toFixed(1)} kHz`],
]) {
  $(id).addEventListener('input', () => { $(out).textContent = f(+$(id).value); });
}

$('separateBtn').addEventListener('click', () => runSeparation());

async function separateAI(onStatus) {
  const l = state.original.left.slice();
  const r = state.original.right.slice();
  const res = await sep('separate', { left: l, right: r, model: 'inst-hq4', denoise: $('maxQuality').checked, prefer: state.sepBackend },
    [l.buffer, r.buffer], (m) => {
      if (m.stage === 'download') onStatus(m.p * 0.25, `Downloading the AI model (once): ${(m.bytes / 1048576).toFixed(0)} / ${(m.total / 1048576).toFixed(0)} MB`);
      else if (m.stage === 'init' || m.stage === 'load') onStatus(0.25, 'Starting the AI model…');
      else if (m.stage === 'separate') {
        const eta = m.p > 0.04 && m.elapsed ? Math.max(0, (m.elapsed / m.p) * (1 - m.p) / 1000) : null;
        onStatus(0.25 + m.p * 0.75, `Separating on ${backendName(m.backend)}: ${Math.round(m.p * 100)}%${eta != null ? ` · about ${fmt(eta)} left` : ''}`);
      }
    });
  return { inst: res.instrumental, voc: res.vocals, label: `MDX-Net · ${backendName(res.backend)}`, seconds: res.seconds };
}
function backendName(b = '') {
  return b === 'webgpu' ? 'WebGPU' : b.startsWith('wasm') ? `CPU${b.includes('×') ? ` (${b.split('×')[1]} threads)` : ''}` : b;
}

async function separateDSP(onStatus) {
  const l = state.original.left.slice();
  const r = state.original.right.slice();
  const res = await dsp('separate', { left: l, right: r, sampleRate: SR, options: sepOptions() }, [l.buffer, r.buffer], (p) => onStatus(p, `Separating: ${Math.round(p * 100)}%`));
  if (res.stereoCorrelation > 0.97) {
    banner('This audio is (almost) mono, so centre cancelling also removes instruments in the vocal band. Switch to the AI engine for mono sources.');
  }
  return { inst: [res.left, res.right], voc: [res.vocals], label: 'Centre-cancel DSP' };
}

async function runSeparation() {
  if (!state.original) return;
  const btn = $('separateBtn');
  busy(btn, true, 'Separating…');
  led('sepLed', 'busy');
  setProgress($('sepProgress'), 0);
  const onStatus = (p, text) => { setProgress($('sepProgress'), p); $('sepHint').textContent = text; };
  const t0 = performance.now();
  try {
    let res;
    if (state.engine === 'ai') {
      try {
        res = await separateAI(onStatus);
      } catch (e) {
        console.error(e);
        banner(`The AI engine couldn't run here (${e.message}). Used the fast DSP engine instead.`, 'error');
        res = await separateDSP(onStatus);
      }
    } else {
      res = await separateDSP(onStatus);
    }
    state.stems = { inst: res.inst, voc: res.voc };
    const secs = ((performance.now() - t0) / 1000).toFixed(0);
    $('sepHint').textContent = res.label.startsWith('MDX')
      ? `Separated with ${res.label} in ${secs} s. Solo the vocal lane to hear what was removed.`
      : `Separated in ${secs} s. Solo the vocal lane to check: raise “Vocal focus” if vocals leak, lower it if instruments thin out.`;
    await stemsReady(res.label);
  } catch (e) {
    led('sepLed', '');
    banner(`Separation failed: ${e.message}`, 'error');
  } finally {
    busy(btn, false, 'Re-run separation');
    setProgress($('sepProgress'), null);
  }
}

async function stemsReady(label) {
  state.engineUsed = label;
  $('engineLabel').textContent = label;
  for (const id of ['playBtn', 'rewindBtn', 'abBtn', 'dlInstrumental', 'dlVocals', 'dlMp4']) $(id).disabled = false;
  $('transcribeBtn').disabled = !state.aiReady;
  $('findLyricsBtn').disabled = false;
  $('saveBtn').disabled = !state.aiReady;
  $('separateBtn').disabled = false;
  led('sepLed', 'on');
  state.rendered = null;
  await render();
}

// ------------------------------------------------------------------ render (pitch/tempo)

/** Pitch/tempo both stems in one worker pass. Returns { inst: AudioBuffer, voc: AudioBuffer }. */
async function renderStems(shape, onProgress) {
  const { inst, voc } = state.stems;
  let outInst = inst;
  let outVoc = voc;
  if (shape.semitones !== 0 || shape.cents !== 0 || shape.tempo !== 1) {
    const copies = [...inst, ...voc].map((c) => c.slice());
    const res = await dsp('pitchTempo', { channels: copies, params: { semitones: shape.semitones, cents: shape.cents, tempo: shape.tempo } },
      copies.map((c) => c.buffer), onProgress);
    outInst = res.channels.slice(0, inst.length);
    outVoc = res.channels.slice(inst.length);
  }
  const toBuffer = (chs) => {
    const buf = ctx.createBuffer(2, chs[0].length, SR);
    buf.copyToChannel(chs[0], 0);
    buf.copyToChannel(chs[1] || chs[0], 1);
    return buf;
  };
  return { inst: toBuffer(outInst), voc: toBuffer(outVoc) };
}

function peaksOf(buffer, width) {
  const peaks = new Float32Array(width);
  const d0 = buffer.getChannelData(0);
  const d1 = buffer.getChannelData(1);
  const step = Math.max(1, Math.floor(buffer.length / width));
  for (let x = 0; x < width; x++) {
    let m = 0;
    const s = x * step;
    for (let i = 0; i < step; i += 8) m = Math.max(m, Math.abs(d0[s + i] || 0), Math.abs(d1[s + i] || 0));
    peaks[x] = m;
  }
  return peaks;
}

async function render() {
  if (!state.stems) return;
  const s = state.shape;
  const key = `${s.semitones}|${s.cents}|${s.tempo}`;
  if (state.rendered?.key === key) return;
  const token = ++state.renderToken;
  const wasPlaying = state.playing;
  const origPos = currentPosition() * (state.rendered?.tempo || 1);
  $('renderState').textContent = 'Rendering…';
  $('renderState').classList.add('spin');
  try {
    const bufs = await renderStems(s, (p) => { $('renderState').textContent = `Rendering ${Math.round(p * 100)}%`; });
    if (token !== state.renderToken) return; // superseded
    state.rendered = { key, ...bufs, tempo: s.tempo, duration: bufs.inst.duration, peaks: {} };
    updateLyricTimes();
    stopPlayback(true);
    state.offset = Math.min(origPos / s.tempo, bufs.inst.duration);
    if (wasPlaying) startPlayback();
    drawLanes();
  } catch (e) {
    banner(`Render failed: ${e.message}`, 'error');
  } finally {
    if (token === state.renderToken) {
      $('renderState').textContent = '';
      $('renderState').classList.remove('spin');
    }
  }
}

// ------------------------------------------------------------------ transport

function currentPosition() {
  return state.playing ? ctx.currentTime - state.startAt : state.offset;
}

function startPlayback() {
  const r = state.rendered;
  if (!r) return;
  if (state.offset >= r.duration - 0.05) state.offset = 0;
  const when = ctx.currentTime + 0.02;
  const mk = (buf, dest) => {
    const n = ctx.createBufferSource();
    n.buffer = buf;
    n.connect(dest);
    n.start(when, state.offset);
    return n;
  };
  const nodes = [mk(r.inst, chain.inst), mk(r.voc, chain.voc)];
  state.startAt = when - state.offset;
  state.nodes = nodes;
  state.playing = true;
  nodes[0].onended = () => {
    if (state.nodes !== nodes) return;
    state.playing = false;
    state.offset = 0;
    state.nodes = null;
    setPlayIcon();
  };
  setPlayIcon();
}

function stopPlayback(keepPosition = true) {
  if (state.nodes) {
    state.offset = keepPosition ? Math.max(0, currentPosition()) : 0;
    const ns = state.nodes;
    state.nodes = null;
    for (const n of ns) { try { n.stop(); } catch {} }
  }
  state.playing = false;
  setPlayIcon();
}
function setPlayIcon() {
  $('playBtn').textContent = state.playing ? '❚❚' : '▶';
  $('playBtn').classList.toggle('playing', state.playing);
  $('playBtn').setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
}

function seek(sec) {
  const was = state.playing;
  stopPlayback();
  state.offset = Math.max(0, Math.min(sec, state.rendered?.duration || 0));
  if (was) startPlayback();
  drawLanes();
}

$('playBtn').addEventListener('click', async () => {
  await ctx.resume();
  if (state.playing) stopPlayback();
  else startPlayback();
});
$('rewindBtn').addEventListener('click', () => seek(0));
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input:not(.knob), [contenteditable], select, textarea')) return;
  if (e.code === 'Space' && !e.target.closest('button') && state.rendered) {
    e.preventDefault();
    $('playBtn').click();
  } else if (e.code === 'Home' && state.rendered) {
    seek(0);
  }
});

// A/B: hear the full original (both stems at unity) without touching the mixer.
$('abBtn').addEventListener('click', () => {
  state.ab = !state.ab;
  $('abBtn').classList.toggle('on', state.ab);
  $('abBtn').setAttribute('aria-pressed', String(state.ab));
  applyMix();
});

// Mixer
for (const lane of ['inst', 'voc']) {
  const vol = $(`${lane}Vol`);
  vol.addEventListener('input', () => {
    state.mixer[lane].vol = +vol.value / 100;
    $(`${lane}VolOut`).textContent = vol.value;
    applyMix();
  });
  for (const kind of ['mute', 'solo']) {
    const btn = $(`${lane}${kind === 'mute' ? 'Mute' : 'Solo'}`);
    btn.addEventListener('click', () => {
      state.mixer[lane][kind] = !state.mixer[lane][kind];
      btn.classList.toggle('on', state.mixer[lane][kind]);
      btn.setAttribute('aria-pressed', String(state.mixer[lane][kind]));
      applyMix();
      drawLanes();
    });
  }
}

for (const id of ['waveInst', 'waveVoc']) {
  $(id).addEventListener('click', (e) => {
    if (!state.rendered) return;
    const r = e.currentTarget.getBoundingClientRect();
    seek(((e.clientX - r.left) / r.width) * state.rendered.duration);
  });
}

function drawLane(canvas, name, color, dim) {
  const dpr = devicePixelRatio;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.round(78 * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  // grid
  g.fillStyle = 'rgba(255,255,255,0.035)';
  const r = state.rendered;
  const dur = r?.duration || (state.original ? state.original.left.length / SR : 0);
  if (dur) {
    const stepSec = dur > 240 ? 30 : dur > 90 ? 15 : 5;
    for (let s = stepSec; s < dur; s += stepSec) g.fillRect(Math.round((s / dur) * w), 0, 1, h);
  }
  if (!r) return;
  if (r.peaks[name]?.length !== w) r.peaks[name] = peaksOf(r[name], w);
  const peaks = r.peaks[name];
  const prog = currentPosition() / r.duration;
  const mid = h / 2;
  const lit = g.createLinearGradient(0, 0, w, 0);
  const off = g.createLinearGradient(0, 0, w, 0);
  color.forEach((c, i) => {
    lit.addColorStop(i / (color.length - 1), c);
    off.addColorStop(i / (color.length - 1), `${c}${dim}`);
  });
  const px = Math.round(prog * w);
  for (const [x0, x1, style] of [[0, px, lit], [px, w, off]]) {
    g.fillStyle = style;
    g.beginPath();
    for (let x = x0; x < x1; x++) {
      const p = Math.min(1, peaks[x]) * mid * 0.92;
      g.rect(x, mid - p, 1, Math.max(1, p * 2));
    }
    g.fill();
  }
  if (name === 'voc' && state.lyrics.length) {
    g.fillStyle = 'rgba(45,212,191,0.8)';
    for (const l of state.lyrics) {
      const x = (l.start / r.tempo / r.duration) * w;
      g.fillRect(x, h - 7 * dpr, 2 * dpr, 7 * dpr);
    }
  }
  // playhead
  g.fillStyle = '#ffffff';
  g.fillRect(Math.round(prog * w), 0, Math.max(1, dpr), h);
}
function drawLanes() {
  drawLane($('waveInst'), 'inst', ['#7c6cff', '#4cc9f0', '#2dd4bf'], '40');
  drawLane($('waveVoc'), 'voc', ['#ff9a6b', '#ff5f8a', '#b06bff'], '40');
}

// Live spectrum: four colour zones like a multiband plugin, each with a level line.
const SPEC_BARS = 64;
const SPEC_ZONES = [
  ['#ffb27a', '#7a3d24'],
  ['#ff6f91', '#6e2640'],
  ['#b06bff', '#3d2766'],
  ['#4cc9f0', '#1d4660'],
];
const specLevels = new Float32Array(SPEC_BARS);
const specPeaks = new Float32Array(SPEC_BARS);
let specData = new Uint8Array(analyser.frequencyBinCount);
function drawSpectrum(now) {
  const canvas = $('spectrum');
  const dpr = devicePixelRatio;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  const src = recording && capAnalyser ? capAnalyser : state.playing ? analyser : null;
  const sr = src && src === capAnalyser ? capCtx.sampleRate : SR;
  if (src) {
    if (specData.length !== src.frequencyBinCount) specData = new Uint8Array(src.frequencyBinCount);
    src.getByteFrequencyData(specData);
  }
  const nyq = sr / 2;
  for (let b = 0; b < SPEC_BARS; b++) {
    let target;
    if (src) {
      const f0 = 40 * Math.pow(16000 / 40, b / SPEC_BARS);
      const f1 = 40 * Math.pow(16000 / 40, (b + 1) / SPEC_BARS);
      const i0 = Math.floor((f0 / nyq) * specData.length);
      const i1 = Math.max(i0 + 1, Math.ceil((f1 / nyq) * specData.length));
      let m = 0;
      for (let i = i0; i < i1 && i < specData.length; i++) m = Math.max(m, specData[i]);
      target = m / 255;
    } else {
      target = 0.08 + 0.05 * Math.sin(now / 900 + b * 0.35) + 0.03 * Math.sin(now / 470 - b * 0.9);
    }
    specLevels[b] += (target - specLevels[b]) * (target > specLevels[b] ? 0.5 : 0.12);
    specPeaks[b] = Math.max(specLevels[b], specPeaks[b] - 0.006);
  }
  const zoneGap = 6 * dpr;
  const per = SPEC_BARS / SPEC_ZONES.length;
  const zoneW = (w - zoneGap * (SPEC_ZONES.length - 1)) / SPEC_ZONES.length;
  const bw = zoneW / per;
  const top = 6 * dpr;
  const base = h;
  SPEC_ZONES.forEach(([hi, lo], z) => {
    const zx = z * (zoneW + zoneGap);
    let sum = 0;
    for (let k = 0; k < per; k++) {
      const b = z * per + k;
      const v = specLevels[b];
      sum += v;
      const bh = Math.max(2 * dpr, v * (base - top));
      const x = zx + k * bw + 1;
      const split = base - bh * 0.62;
      // lower body (darker) and bright upper cap, like stacked plugin meters
      g.fillStyle = lo;
      g.fillRect(x, split, bw - 2, base - split);
      g.fillStyle = hi;
      g.globalAlpha = 0.9;
      g.fillRect(x, base - bh, bw - 2, bh * 0.38);
      g.globalAlpha = 1;
      g.fillStyle = 'rgba(255,255,255,0.5)';
      g.fillRect(x, base - Math.max(2 * dpr, specPeaks[b] * (base - top)) - 2 * dpr, bw - 2, 1.5 * dpr);
    }
    // zone level line
    const avg = sum / per;
    const ly = base - avg * (base - top) * 1.15;
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.fillRect(zx, Math.max(top, ly), zoneW, Math.max(1, dpr));
  });
}

function frame(now) {
  drawSpectrum(now);
  if (state.rendered) {
    const pos = currentPosition();
    $('posLabel').textContent = `${fmtT(Math.max(0, pos))} / ${fmt(state.rendered.duration)}`;
    if (state.playing) drawLanes();
    highlightLyric(pos * state.rendered.tempo);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
addEventListener('resize', () => drawLanes());

// ------------------------------------------------------------------ shaping controls

const shapeControls = {
  semitones: { out: 'semiOut', fmt: (v) => `${v > 0 ? '+' : ''}${v} st`, read: (v) => +v, write: (v) => v, heavy: true },
  cents: { out: 'centsOut', fmt: (v) => `${v > 0 ? '+' : ''}${v} ¢`, read: (v) => +v, write: (v) => v, heavy: true },
  tempo: { out: 'tempoOut', fmt: (v) => `${Math.round(v * 100)}%`, read: (v) => +v / 100, write: (v) => Math.round(v * 100), heavy: true },
  bass: { out: 'bassOut', fmt: (v) => `${v > 0 ? '+' : ''}${v} dB`, read: (v) => +v, write: (v) => v },
  mid: { out: 'midOut', fmt: (v) => `${v > 0 ? '+' : ''}${v} dB`, read: (v) => +v, write: (v) => v },
  treble: { out: 'trebleOut', fmt: (v) => `${v > 0 ? '+' : ''}${v} dB`, read: (v) => +v, write: (v) => v },
  reverb: { out: 'reverbOut', fmt: (v) => `${Math.round(v * 100)}%`, read: (v) => +v / 100, write: (v) => Math.round(v * 100) },
};

let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 120);
}

for (const [name, c] of Object.entries(shapeControls)) {
  const el = $(name);
  el.addEventListener('input', () => {
    state.shape[name] = c.read(el.value);
    $(c.out).textContent = c.fmt(state.shape[name]);
    if (!c.heavy) applyMix();
    updateShapeLabels();
  });
  if (c.heavy) el.addEventListener('change', scheduleRender);
}
$('volume').addEventListener('input', (e) => {
  state.shape.volume = +e.target.value / 100;
  applyMix();
});

function applyShape(s) {
  Object.assign(state.shape, s);
  for (const [name, c] of Object.entries(shapeControls)) {
    $(name).value = c.write(state.shape[name]);
    $(name)._paint?.();
    $(c.out).textContent = c.fmt(state.shape[name]);
  }
  applyMix();
  updateShapeLabels();
  scheduleRender();
}

$('resetShape').addEventListener('click', () => applyShape({ ...DEFAULT_SHAPE, volume: state.shape.volume }));

$('bpmApply').addEventListener('click', () => {
  const target = +$('targetBpm').value;
  const bpm = state.analysis?.bpm;
  if (!bpm || !target) return;
  applyShape({ tempo: Math.round(Math.min(1.5, Math.max(0.5, target / bpm)) * 100) / 100 });
});

function keySummary() {
  const a = state.analysis;
  const s = state.shape;
  if (!a?.key) return '';
  const shift = s.semitones + s.cents / 100;
  return Math.round(shift) === 0 ? a.key.name : `${a.key.name} → ${transposeKey(a.key, shift)}`;
}
function updateShapeLabels() {
  const a = state.analysis;
  const s = state.shape;
  if (a?.key) $('keyLabel').textContent = keySummary();
  if (a?.bpm) {
    const now = Math.round(a.bpm * s.tempo * 10) / 10;
    $('bpmLabel').textContent = s.tempo === 1 ? `${a.bpm} BPM` : `${a.bpm} → ${now}`;
    $('targetBpm').placeholder = String(now);
  }
  if (state.original) $('lenLabel').textContent = fmt(state.original.left.length / SR / s.tempo);
}

// AI remix assistant (hybrid, text-only -> on-device when available)
$('vibeBtn').addEventListener('click', runVibe);
$('vibeInput').addEventListener('keydown', (e) => e.key === 'Enter' && runVibe());
async function runVibe() {
  const vibe = $('vibeInput').value.trim();
  if (!vibe) return;
  const btn = $('vibeBtn');
  busy(btn, true);
  try {
    const r = await AI.suggestRemix(vibe, { bpm: state.analysis?.bpm, key: state.analysis?.key?.name });
    applyShape(r.settings);
    $('vibeOut').textContent = r.explanation;
    setBadge($('remixBadge'), r.source);
  } catch (e) {
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false);
  }
}

// ------------------------------------------------------------------ lyrics

function pushUndo() {
  state.undo.push(JSON.stringify(state.lyrics));
  if (state.undo.length > 50) state.undo.shift();
  $('undoBtn').disabled = false;
}
$('undoBtn').addEventListener('click', () => {
  const prev = state.undo.pop();
  if (prev) { state.lyrics = JSON.parse(prev); renderLyrics(); }
  $('undoBtn').disabled = !state.undo.length;
});

function renderLyrics() {
  const list = $('lyricsList');
  list.replaceChildren();
  const tempo = state.rendered?.tempo || 1;
  state.lyrics.forEach((l, i) => {
    const li = document.createElement('li');
    li.dataset.i = i;
    if (l.orig !== undefined && l.text !== l.orig) li.classList.add('changed');
    const chk = Object.assign(document.createElement('input'), { type: 'checkbox', className: 'sel', title: 'Select line for AI rewrite' });
    const time = Object.assign(document.createElement('button'), { className: 'time', textContent: fmt(l.start / tempo), title: 'Jump here' });
    time.addEventListener('click', () => seek(l.start / (state.rendered?.tempo || 1)));
    const text = Object.assign(document.createElement('span'), { className: 'text', contentEditable: 'plaintext-only', textContent: l.text });
    text.spellcheck = true;
    let snap = false;
    text.addEventListener('focus', () => { snap = false; });
    text.addEventListener('input', () => {
      if (!snap) { pushUndo(); snap = true; }
      l.text = text.textContent;
      syl.textContent = sylLabel(l);
      syl.classList.toggle('off', sylOff(l));
      li.classList.toggle('changed', l.orig !== undefined && l.text !== l.orig);
    });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); text.blur(); }
    });
    const syl = Object.assign(document.createElement('span'), { className: 'syl', textContent: sylLabel(l) });
    syl.classList.toggle('off', sylOff(l));
    const del = Object.assign(document.createElement('button'), { className: 'ghost small-btn', textContent: '×', title: 'Delete line' });
    del.addEventListener('click', () => { pushUndo(); state.lyrics.splice(i, 1); renderLyrics(); });
    const right = document.createElement('span');
    right.append(syl, del);
    li.append(chk, time, text, right);
    list.append(li);
  });
  const has = state.lyrics.length > 0;
  $('lyricsEmpty').hidden = has;
  $('dlLrc').disabled = $('dlTxt').disabled = !has;
  state.activeLine = -1;
  drawLanes();
}
function updateLyricTimes() {
  const t = state.rendered?.tempo || 1;
  $('lyricsList').querySelectorAll('.time').forEach((el, i) => {
    if (state.lyrics[i]) el.textContent = fmt(state.lyrics[i].start / t);
  });
}
function sylLabel(l) {
  const n = AI.countSyllables(l.text);
  return l.orig !== undefined && l.text !== l.orig ? `${n}/${AI.countSyllables(l.orig)}` : `${n}`;
}
function sylOff(l) {
  return l.orig !== undefined && Math.abs(AI.countSyllables(l.text) - AI.countSyllables(l.orig)) > 1;
}

function highlightLyric(origTime) {
  if (!state.lyrics.length) return;
  let idx = -1;
  for (let i = 0; i < state.lyrics.length; i++) {
    if (state.lyrics[i].start <= origTime + 0.05) idx = i;
    else break;
  }
  if (idx === state.activeLine) return;
  const list = $('lyricsList');
  list.children[state.activeLine]?.classList.remove('active');
  state.activeLine = idx;
  const li = list.children[idx];
  if (li) {
    li.classList.add('active');
    if (state.playing && !list.contains(document.activeElement)) li.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

$('addLineBtn').addEventListener('click', () => {
  pushUndo();
  const t = currentPosition() * (state.rendered?.tempo || 1);
  const at = state.lyrics.findIndex((l) => l.start > t);
  const line = { start: t, end: t + 3, text: 'New line' };
  if (at === -1) state.lyrics.push(line);
  else state.lyrics.splice(at, 0, line);
  renderLyrics();
});

$('selectAll').addEventListener('change', (e) => {
  for (const c of $('lyricsList').querySelectorAll('.sel')) c.checked = e.target.checked;
});

async function vocalWav(full) {
  const srcs = full ? [state.original.left, state.original.right] : state.stems.voc;
  const channel = new Float32Array(srcs[0].length);
  for (const x of srcs) for (let i = 0; i < channel.length; i++) channel[i] += x[i] / srcs.length;
  const { wav } = await dsp('speechWav', { channel, sampleRate: SR }, [channel.buffer]);
  return b64(wav);
}

function setLyrics(lines, language) {
  pushUndo();
  state.lyrics = lines.map((l) => ({ start: l.start, end: l.end, text: l.text, orig: l.text }));
  if (language) state.language = language;
  renderLyrics();
}

function showSource(html) {
  $('lyricsSourceRow').hidden = !html;
  $('lyricsSource').innerHTML = html || '';
}
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

async function transcribeAI(btn) {
  const full = $('useFullMix').checked;
  const { maxTranscribeMinutes } = AI.getLimits();
  const seconds = state.original.left.length / SR;
  if (seconds > maxTranscribeMinutes * 60) {
    throw new Error(`Tracks up to ${maxTranscribeMinutes} minutes can be transcribed; this one is ${fmt(seconds)}.`);
  }
  busy(btn, true, 'Transcribing…');
  const r = await AI.transcribeLyrics(await vocalWav(full), { seconds, title: state.title, isolated: !full });
  if (!r.lines.length) banner('No lyrics found. If the track has vocals, try “Full mix” and transcribe again.');
  setLyrics(r.lines, r.language);
  setBadge($('lyricsBadge'), r.source);
  showSource(`Transcribed by Gemini from the ${full ? 'full mix' : 'vocal stem'}. Words may be missed; check the lines.`);
}

$('transcribeBtn').addEventListener('click', async () => {
  if (!state.stems) return;
  const btn = $('transcribeBtn');
  try {
    await transcribeAI(btn);
  } catch (e) {
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false, 'AI transcribe');
  }
});

/** Places published lyric lines on the captured audio. Returns { lines, offset, confidence }. */
function placeLines(lines, act, range) {
  const { offset, confidence } = alignOffset(lines, act, range);
  return { lines: refineLines(lines, act, offset), offset, confidence };
}
function matchNote(offset, confidence) {
  const strength = confidence >= 4 ? ['ok', 'strong match'] : confidence >= 2.5 ? ['ok', 'good match'] : ['weak', 'weak match: check the timing, nudge it, or try AI transcribe'];
  return `lined up with the vocals (${offset >= 0 ? '+' : ''}${offset.toFixed(2)} s, <span class="${strength[0]}">${strength[1]}</span>)`;
}

$('findLyricsBtn').addEventListener('click', async () => {
  if (!state.stems) return;
  const btn = $('findLyricsBtn');
  busy(btn, true, 'Looking up…');
  try {
    const act = vocalActivity(state.stems.voc, SR);
    const seconds = state.original.left.length / SR;
    let yt = null;
    if (/youtube\.com|youtu\.be/.test(state.url || '')) {
      btn.textContent = 'Checking subtitles…';
      // The bound YouTube tab can read subtitles with the player's token; if it's
      // gone or on another video, fall back to the public page (metadata only).
      const sameVideo = (await tabInfo())?.url === state.url;
      if (sameVideo) yt = await chrome.tabs.sendMessage(sourceTabId, { cmd: 'subtitles' }).catch(() => null);
      if (!yt?.title) yt = await youtubeInfo(state.url).catch((e) => { console.warn('YouTube lookup failed', e); return null; });
    }
    // 1. The uploader's own subtitles.
    if (yt?.captions) {
      const r = placeLines(yt.captions.lines, act, { min: -15, max: 15 });
      if (r.confidence >= 1.5) {
        setLyrics(r.lines, yt.captions.lang);
        setBadge($('lyricsBadge'), null);
        showSource(`From the video's own subtitles (${esc(yt.captions.name)}), ${matchNote(r.offset, r.confidence)}.`);
        return;
      }
    }
    // 2. LRCLIB.
    btn.textContent = 'Searching LRCLIB…';
    const hit = await findLrclib({ title: yt?.title || state.title, channel: yt?.channel, duration: yt?.duration || seconds });
    if (hit?.instrumental) {
      setLyrics([]);
      showSource(`LRCLIB lists “${esc(hit.track)}” by ${esc(hit.artist)} as an instrumental: no lyrics to show.`);
      return;
    }
    const who = hit ? `“${esc(hit.track)}” by ${esc(hit.artist)} from <a href="https://lrclib.net" target="_blank" rel="noopener">LRCLIB</a>` : '';
    if (hit?.synced && hit.lines.length) {
      btn.textContent = 'Lining up…';
      const r = placeLines(hit.lines, act, { min: -25, max: Math.max(30, seconds * 0.4) });
      setLyrics(r.lines);
      setBadge($('lyricsBadge'), null);
      showSource(`${who}, ${matchNote(r.offset, r.confidence)}.`);
      return;
    }
    if (hit?.plain.length) {
      // Words but no timings: let Gemini time the known words, or spread them over the singing.
      if (state.aiReady) {
        btn.textContent = 'Timing words…';
        try {
          const r = await AI.alignLyrics(await vocalWav(false), hit.plain, { seconds, title: state.title });
          if (r.lines.length >= hit.plain.length * 0.6) {
            setLyrics(r.lines);
            setBadge($('lyricsBadge'), r.source);
            showSource(`${who} (words only), timed to the vocals by Gemini.`);
            return;
          }
        } catch (e) {
          console.warn('AI alignment failed', e);
        }
      }
      setLyrics(spreadOverVocals(hit.plain, act));
      setBadge($('lyricsBadge'), null);
      showSource(`${who} (words only), <span class="weak">spread over the sung sections: timing is approximate</span>.`);
      return;
    }
    // 3. Nothing published: transcribe.
    if (!state.aiReady) {
      showSource('No published lyrics found for this title, and AI transcription needs Firebase set up (⚙ Settings).');
      return;
    }
    banner('No published lyrics found for this song. Transcribing with AI instead.');
    await transcribeAI(btn);
  } catch (e) {
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false, '♪ Find lyrics');
  }
});

function nudgeAll(d) {
  if (!state.lyrics.length) return;
  pushUndo();
  for (const l of state.lyrics) {
    l.start = Math.max(0, l.start + d);
    if (Number.isFinite(l.end)) l.end = Math.max(l.start, l.end + d);
  }
  renderLyrics();
  drawLanes();
}
$('nudgeEarlier').addEventListener('click', () => nudgeAll(-0.1));
$('nudgeLater').addEventListener('click', () => nudgeAll(0.1));

const PRESETS = {
  clean: () => 'Replace profanity, slurs and explicit sexual or drug references with clean alternatives that keep the meaning, rhythm and rhyme. Return lines that are already clean unchanged.',
  rhyme: () => 'Strengthen end rhymes and add internal rhymes while keeping the story and meaning.',
  simplify: () => 'Use simpler, everyday, easy-to-sing words while keeping the meaning.',
  translate: () => `Translate into ${$('langSelect').value} as natural, singable lyrics (not word-for-word), keeping the meaning and emotion.`,
};

async function rewrite(instruction, btn) {
  if (!state.lyrics.length) { banner('Add or transcribe some lyrics first.'); return; }
  const checked = [...$('lyricsList').querySelectorAll('.sel')].map((c, i) => (c.checked ? i : -1)).filter((i) => i >= 0);
  const idx = checked.length ? checked : state.lyrics.map((_, i) => i);
  busy(btn, true);
  try {
    pushUndo();
    let lastSource = null;
    // Batch to stay well inside Gemini Nano's context window.
    for (let s = 0; s < idx.length; s += 24) {
      const part = idx.slice(s, s + 24);
      const r = await AI.rewriteLyrics(part.map((i) => state.lyrics[i].text), instruction, {
        keepSyllables: $('keepSyl').checked,
        context: state.title,
      });
      part.forEach((li, k) => {
        const l = state.lyrics[li];
        if (l.orig === undefined) l.orig = l.text;
        l.text = r.lines[k];
      });
      lastSource = r.source;
    }
    renderLyrics();
    setBadge($('lyricsBadge'), lastSource);
  } catch (e) {
    state.undo.pop();
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false);
  }
}
for (const chip of document.querySelectorAll('.chip[data-preset]')) {
  chip.addEventListener('click', () => rewrite(PRESETS[chip.dataset.preset](), chip));
}
$('customBtn').addEventListener('click', () => {
  const v = $('customInstr').value.trim();
  if (v) rewrite(v, $('customBtn'));
});
$('customInstr').addEventListener('keydown', (e) => e.key === 'Enter' && $('customBtn').click());

// ------------------------------------------------------------------ export

/** Renders what the mixer plays (stems at their levels, pitch/tempo, EQ, reverb) to stereo. */
async function renderMix(onProgress) {
  const bufs = await renderStems(state.shape, (p) => onProgress?.(p * 0.7));
  const tail = state.shape.reverb > 0 ? 2.5 : 0;
  const off = new OfflineAudioContext(2, Math.ceil((bufs.inst.duration + tail) * SR), SR);
  const c = buildChain(off, off.destination);
  c.set(state.shape);
  c.inst.gain.value = laneGain('inst', true);
  c.voc.gain.value = laneGain('voc', true);
  for (const [buf, dest] of [[bufs.inst, c.inst], [bufs.voc, c.voc]]) {
    const n = off.createBufferSource();
    n.buffer = buf;
    n.connect(dest);
    n.start();
  }
  const rendered = await off.startRendering();
  onProgress?.(0.85);
  return [rendered.getChannelData(0).slice(), rendered.getChannelData(1).slice()];
}
function mixName() {
  const v = laneGain('voc', true) > 0;
  const i = laneGain('inst', true) > 0;
  return i && !v ? 'instrumental' : v && !i ? 'vocals' : 'practice mix';
}
function shapeSuffix() {
  const s = state.shape;
  const parts = [];
  if (s.semitones || s.cents) parts.push(`${s.semitones >= 0 ? '+' : ''}${s.semitones}st${s.cents ? `${s.cents >= 0 ? '+' : ''}${s.cents}c` : ''}`);
  if (s.tempo !== 1) parts.push(`${Math.round(s.tempo * 100)}pct`);
  return parts.length ? ` (${parts.join(' ')})` : '';
}
$('dlInstrumental').addEventListener('click', async () => {
  const btn = $('dlInstrumental');
  busy(btn, true);
  try {
    const chans = await renderMix((p) => setProgress($('exportProgress'), p));
    const { wav } = await dsp('wav', { channels: chans, sampleRate: SR }, chans.map((x) => x.buffer));
    download(wav, `${safeName(state.title)} - ${mixName()}${shapeSuffix()}.wav`, 'audio/wav');
  } catch (e) {
    banner(`Export failed: ${e.message}`, 'error');
  } finally {
    busy(btn, false);
    setProgress($('exportProgress'), null);
  }
});
$('dlVocals').addEventListener('click', async () => {
  const v = state.stems.voc.map((c) => c.slice());
  const { wav } = await dsp('wav', { channels: v, sampleRate: SR }, v.map((c) => c.buffer));
  download(wav, `${safeName(state.title)} - vocal stem.wav`, 'audio/wav');
});
function lyricsForExport() {
  const t = state.shape.tempo;
  return state.lyrics.map((l) => ({ ...l, start: l.start / t, end: l.end / t }));
}
$('dlLrc').addEventListener('click', () => {
  const head = [`[ti:${state.title}]`, '[re:StemShift]', state.shape.tempo !== 1 || state.shape.semitones ? `[#:remix${shapeSuffix()}]` : null].filter(Boolean);
  const body = lyricsForExport().map((l) => `[${fmtLrc(l.start)}]${l.text}`);
  download([...head, ...body].join('\n'), `${safeName(state.title)}${shapeSuffix()}.lrc`, 'text/plain');
});
$('dlTxt').addEventListener('click', () => {
  download(state.lyrics.map((l) => l.text).join('\n'), `${safeName(state.title)} - lyrics.txt`, 'text/plain');
});

$('dlMp4').addEventListener('click', async () => {
  const btn = $('dlMp4');
  busy(btn, true, 'Rendering video…');
  stopPlayback();
  try {
    const chans = await renderMix((p) => setProgress($('exportProgress'), p * 0.25));
    const s = state.shape;
    const bits = [mixName().replace(/^./, (c) => c.toUpperCase())];
    const key = keySummary();
    if (key) bits.push(`Key ${key}`);
    if (s.tempo !== 1) bits.push(`${Math.round(s.tempo * 100)}% speed`);
    if (state.analysis?.bpm) bits.push(`${Math.round(state.analysis.bpm * s.tempo)} BPM`);
    const t0 = performance.now();
    const blob = await renderKaraokeMp4({
      channels: chans,
      sampleRate: SR,
      lyrics: lyricsForExport(),
      title: state.title || 'Untitled',
      subtitle: bits.join(' · '),
      onProgress: (p) => {
        setProgress($('exportProgress'), 0.25 + p * 0.75);
        const el = (performance.now() - t0) / 1000;
        $('exportHint').textContent = p > 0.1 ? `Encoding karaoke video: ${Math.round(p * 100)}% · about ${fmt((el / p) * (1 - p))} left` : 'Encoding karaoke video…';
      },
    });
    download(blob, `${safeName(state.title)} - karaoke${shapeSuffix()}.mp4`, 'video/mp4');
    $('exportHint').textContent = `Karaoke video ready (${(blob.size / 1048576).toFixed(1)} MB). ${state.lyrics.length ? '' : 'Tip: transcribe lyrics first to get them on screen.'}`;
  } catch (e) {
    banner(`Video export failed: ${e.message}`, 'error');
  } finally {
    busy(btn, false, '🎬 Karaoke video (MP4)');
    setProgress($('exportProgress'), null);
  }
});

// ------------------------------------------------------------------ library (Firestore)

$('saveBtn').addEventListener('click', async () => {
  const btn = $('saveBtn');
  busy(btn, true);
  try {
    await AI.saveRemix({
      title: state.title,
      url: state.url,
      settings: { ...state.shape },
      analysis: state.analysis ? { bpm: state.analysis.bpm, key: state.analysis.key.name } : null,
      language: state.language,
      lyrics: state.lyrics.map(({ start, end, text, orig }) => ({ start, end, text, orig: orig ?? text })),
    });
    banner('Saved lyrics and remix settings to your library (audio stays on this device).');
  } catch (e) {
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false);
  }
});

$('libraryBtn').addEventListener('click', async () => {
  const list = $('libraryList');
  list.replaceChildren(Object.assign(document.createElement('li'), { textContent: 'Loading…' }));
  $('libraryDlg').showModal();
  try {
    const items = await AI.listRemixes();
    list.replaceChildren();
    if (!items.length) list.append(Object.assign(document.createElement('li'), { textContent: 'Nothing saved yet.' }));
    for (const it of items) {
      const li = document.createElement('li');
      const name = Object.assign(document.createElement('span'), { textContent: `${it.title || 'Untitled'}${it.lyrics?.length ? ` · ${it.lyrics.length} lines` : ''}` });
      const load = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Load' });
      load.addEventListener('click', () => {
        pushUndo();
        state.lyrics = it.lyrics || [];
        renderLyrics();
        if (it.settings) applyShape(it.settings);
        if (it.url && it.url !== state.url) banner(`Loaded lyrics & settings. Original source: ${it.url}`);
        $('libraryDlg').close();
      });
      const del = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost', textContent: 'Delete' });
      del.addEventListener('click', async () => {
        if (!confirm(`Delete “${it.title}” from your library? This can't be undone.`)) return;
        await AI.deleteRemix(it.id);
        li.remove();
      });
      li.append(name, load, del);
      list.append(li);
    }
  } catch (e) {
    list.replaceChildren(Object.assign(document.createElement('li'), { textContent: aiError(e) }));
  }
});

// ------------------------------------------------------------------ AI status + settings

async function refreshNano() {
  const pill = $('nanoPill');
  const a = await AI.deviceAvailability();
  const map = {
    available: ['Gemini Nano: ready', 'ok'],
    downloadable: ['Gemini Nano: not downloaded', 'warn'],
    downloading: ['Gemini Nano: downloading…', 'warn'],
    unavailable: ['Gemini Nano: unavailable → cloud', ''],
    unsupported: ['Gemini Nano: not in this Chrome → cloud', ''],
  };
  const [label, cls] = map[a] || [`Gemini Nano: ${a}`, ''];
  pill.textContent = label;
  pill.className = `pill ${cls}`;
  return a;
}

$('modeSelect').addEventListener('change', (e) => {
  AI.setMode(e.target.value);
  chrome.storage.local.set({ mode: e.target.value });
});

$('settingsBtn').addEventListener('click', async () => {
  const { debugToken = '', sepBackend = 'auto' } = await chrome.storage.local.get(['debugToken', 'sepBackend']);
  $('debugTokenInput').value = debugToken;
  $('forceWasm').checked = sepBackend === 'wasm';
  const { cloudModel } = AI.getLimits();
  $('cfgInfo').textContent = AI.isConfigured() ? `Firebase configured. Cloud model: ${cloudModel}.` : 'Firebase is not configured: copy src/firebase-config.example.js to src/firebase-config.js, fill it in and rebuild.';
  $('settingsDlg').showModal();
});
$('saveSettings').addEventListener('click', async (e) => {
  e.preventDefault();
  await chrome.storage.local.set({ debugToken: $('debugTokenInput').value.trim(), sepBackend: $('forceWasm').checked ? 'wasm' : 'auto' });
  location.reload();
});
$('nanoDownloadBtn').addEventListener('click', async () => {
  if (!state.aiReady) { banner('Configure Firebase first (see Settings).', 'error'); return; }
  const btn = $('nanoDownloadBtn');
  busy(btn, true);
  setProgress($('nanoProgress'), 0);
  try {
    // initializeDeviceModel must run from a user gesture: this click.
    await AI.initDeviceModel((p) => setProgress($('nanoProgress'), p));
    await refreshNano();
  } catch (err) {
    banner(`Couldn't prepare Gemini Nano: ${err.message}`, 'error');
  } finally {
    busy(btn, false);
    setProgress($('nanoProgress'), null);
  }
});

async function initAI() {
  const { debugToken = '', mode } = await chrome.storage.local.get(['debugToken', 'mode']);
  if (mode) { AI.setMode(mode); $('modeSelect').value = mode; }
  try {
    state.aiReady = await AI.initFirebase({ debugToken });
  } catch (e) {
    console.error(e);
    state.aiReady = false;
  }
  if (!state.aiReady) {
    for (const id of ['vibeBtn', 'customBtn', 'nanoDownloadBtn']) $(id).disabled = true;
    for (const c of document.querySelectorAll('.chip')) c.disabled = true;
    $('lyricsHint').textContent = 'AI lyric features are off: Firebase isn\'t configured in this build (see README). Separation, mixing and export work without it.';
  }
  const a = await refreshNano();
  if (a === 'downloadable' && state.aiReady) {
    $('nanoPill').title = 'Open Settings › Download Gemini Nano to run lyric edits privately on this device.';
  }
}

async function initPrefs() {
  const { engine = 'ai', sepBackend = 'auto' } = await chrome.storage.local.get(['engine', 'sepBackend']);
  state.sepBackend = sepBackend;
  setEngine(engine);
  const cache = await caches.open('stemshift-models-v1').catch(() => null);
  if (cache && (await cache.keys()).length) $('modelInfo').textContent = 'AI model downloaded: works offline.';
}

addEventListener('beforeunload', () => { stream?.getTracks().forEach((t) => t.stop()); capCtx?.close(); });

// ------------------------------------------------------------------ side panel -> tab handoff

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('stemshift-session', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idbOp(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', mode);
    let req;
    try {
      req = fn(tx.objectStore('kv'));
    } catch (e) {
      db.close();
      return reject(e);
    }
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    // an aborted write (e.g. a value over the per-record size limit) only fires abort
    tx.onabort = () => { db.close(); reject(tx.error || new Error('The browser refused to store the session.')); };
  });
}

// IndexedDB refuses records over ~130 MB, and a full song's stems are bigger
// than that, so every audio buffer is stored as its own record.
const BUF = (i) => `buf${String(i).padStart(4, '0')}`;
function splitBuffers(v, bufs) {
  if (ArrayBuffer.isView(v)) return { __buf: bufs.push(v) - 1 };
  if (Array.isArray(v)) return v.map((x) => splitBuffers(x, bufs));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, splitBuffers(x, bufs)]));
  return v;
}
function joinBuffers(v, bufs) {
  if (v && typeof v === 'object' && '__buf' in v) return bufs[v.__buf];
  if (Array.isArray(v)) return v.map((x) => joinBuffers(x, bufs));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, joinBuffers(x, bufs)]));
  return v;
}

async function saveSession() {
  const snap = {
    ts: Date.now(),
    sourceTabId,
    title: state.title,
    url: state.url,
    original: state.original,
    stems: state.stems,
    engineUsed: state.engineUsed,
    analysis: state.analysis,
    shape: state.shape,
    mixer: state.mixer,
    lyrics: state.lyrics,
    language: state.language,
  };
  const bufs = [];
  const meta = splitBuffers(snap, bufs);
  await idbOp('readwrite', (st) => {
    st.clear();
    bufs.forEach((b, i) => st.put(b, BUF(i)));
    return st.put(meta, 'handoff');
  });
}

async function restoreSession() {
  const meta = await idbOp('readonly', (st) => st.get('handoff')).catch(() => null);
  const bufs = meta ? await idbOp('readonly', (st) => st.getAll(IDBKeyRange.bound('buf', 'buf￿'))).catch(() => []) : [];
  await idbOp('readwrite', (st) => st.clear()).catch(() => {});
  const snap = meta && joinBuffers(meta, bufs);
  if (!snap || Date.now() - snap.ts > 10 * 60 * 1000 || snap.sourceTabId !== sourceTabId) return false;
  Object.assign(state, { title: snap.title, url: snap.url, analysis: snap.analysis, language: snap.language || 'und' });
  if (snap.mixer) state.mixer = snap.mixer;
  state.lyrics = snap.lyrics || [];
  if (snap.title) $('trackTitle').textContent = snap.title;
  for (const [n, k] of [['inst', 'instMute'], ['voc', 'vocMute']]) {
    $(k).classList.toggle('on', state.mixer[n].mute);
    $(k).setAttribute('aria-pressed', String(state.mixer[n].mute));
  }
  for (const [n, k] of [['inst', 'instSolo'], ['voc', 'vocSolo']]) {
    $(k).classList.toggle('on', state.mixer[n].solo);
    $(k).setAttribute('aria-pressed', String(state.mixer[n].solo));
  }
  $('instVol').value = Math.round(state.mixer.inst.vol * 100);
  $('vocVol').value = Math.round(state.mixer.voc.vol * 100);
  $('instVolOut').textContent = $('instVol').value;
  $('vocVolOut').textContent = $('vocVol').value;
  renderLyrics();
  if (snap.shape) applyShape(snap.shape);
  if (snap.original) {
    state.original = snap.original;
    $('lenLabel').textContent = fmt(snap.original.left.length / SR);
    $('separateBtn').disabled = false;
    updateShapeLabels();
  }
  applyMix();
  if (snap.stems) {
    state.stems = snap.stems;
    $('sepHint').textContent = `Stems carried over from the side panel (${snap.engineUsed || 'separated'}).`;
    await stemsReady(snap.engineUsed || '–');
  }
  return true;
}

$('expandBtn').addEventListener('click', async () => {
  if (recording) { banner('Stop the capture first, then expand.'); return; }
  const btn = $('expandBtn');
  busy(btn, true);
  try {
    stopPlayback();
    await saveSession();
    stream?.getTracks().forEach((t) => t.stop());
    await capCtx?.close().catch(() => {});
    const r = await chrome.runtime.sendMessage({ type: 'expand-to-tab', sourceTabId });
    if (r?.error) throw new Error(r.error);
  } catch (e) {
    banner(`Couldn't open the studio in a tab: ${e.message}`, 'error');
    busy(btn, false);
  }
});

renderLyrics();
initPrefs();
initAI();
(async () => {
  if (params.get('restore') === '1') {
    params.delete('restore');
    history.replaceState(null, '', `${location.pathname}?${params}`);
    await restoreSession().catch((e) => banner(`Couldn't carry the session over: ${e.message}`, 'error'));
  }
  const keepTitle = state.original ? state.title : null;
  await initCapture();
  if (keepTitle) { state.title = keepTitle; $('trackTitle').textContent = keepTitle; }
})().catch((e) => { banner(`Capture setup failed: ${e.message}`, 'error'); if (sourceTabId) $('captureBtn').disabled = false; });
