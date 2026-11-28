// StemShift Studio: capture -> separate -> reshape -> lyrics -> export.
import * as AI from './ai.js';
import { transposeKey } from './dsp/analyze.js';

const $ = (id) => document.getElementById(id);
const sourceTabId = Number(new URLSearchParams(location.search).get('source')) || null;

const DEFAULT_SHAPE = { semitones: 0, cents: 0, tempo: 1, bass: 0, mid: 0, treble: 0, reverb: 0, volume: 1 };

const state = {
  sr: 48000,
  original: null, // { left, right }
  instrumental: null, // { left, right }
  vocals: null, // Float32Array
  analysis: null,
  src: 'instrumental',
  shape: { ...DEFAULT_SHAPE },
  rendered: null, // { key, buffer, peaks }
  renderToken: 0,
  lyrics: [], // { start, end, text, orig }
  undo: [],
  language: 'und',
  title: '',
  url: '',
  playing: false,
  startAt: 0,
  offset: 0,
  node: null,
  activeLine: -1,
  aiReady: false,
};

// ------------------------------------------------------------------ utilities

function fmt(sec) {
  if (!Number.isFinite(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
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
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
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

// ------------------------------------------------------------------ DSP worker

const worker = new Worker('dsp-worker.js');
let seq = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const { id, progress, result, error } = e.data;
  const p = pending.get(id);
  if (!p) return;
  if (progress != null && result === undefined && !error) { p.onProgress?.(progress); return; }
  pending.delete(id);
  if (error) p.reject(new Error(error));
  else p.resolve(result);
};
function dsp(op, payload, transfer = [], onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, op, payload }, transfer);
  });
}

// ------------------------------------------------------------------ audio graph

const ctx = new AudioContext({ latencyHint: 'playback' });
state.sr = ctx.sampleRate;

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

/** EQ + reverb + volume chain, used for live playback and offline export alike. */
function buildChain(c, destination) {
  const low = c.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 220;
  const mid = c.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1200; mid.Q.value = 0.8;
  const high = c.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 4500;
  const dry = c.createGain();
  const wet = c.createGain();
  const verb = c.createConvolver(); verb.buffer = makeImpulse(c);
  const master = c.createGain();
  low.connect(mid); mid.connect(high);
  high.connect(dry); dry.connect(master);
  high.connect(verb); verb.connect(wet); wet.connect(master);
  master.connect(destination);
  return {
    input: low,
    set(s) {
      low.gain.value = s.bass;
      mid.gain.value = s.mid;
      high.gain.value = s.treble;
      dry.gain.value = 1 - 0.35 * s.reverb;
      wet.gain.value = 0.55 * s.reverb;
      master.gain.value = s.volume;
    },
  };
}

const analyser = ctx.createAnalyser();
analyser.fftSize = 1024;
analyser.connect(ctx.destination);
const chain = buildChain(ctx, analyser);
chain.set(state.shape);

// ------------------------------------------------------------------ capture

let stream = null;
let capSource = null;
let recorder = null;
let monitorGain = null;
let capAnalyser = null;
let recording = false;
let chunksL = [];
let chunksR = [];
let recStart = 0;
let sourceInfo = null;

async function initCapture() {
  if (!sourceTabId) {
    $('sourceInfo').textContent = 'No source tab. Open a YouTube video and click the StemShift toolbar icon, or load an audio file below.';
    return;
  }
  try {
    sourceInfo = await chrome.tabs.sendMessage(sourceTabId, { cmd: 'info' });
  } catch {
    sourceInfo = null;
  }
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
  }
  const res = await chrome.runtime.sendMessage({ type: 'get-stream-id', sourceTabId });
  if (!res?.streamId) {
    banner(`Couldn't capture that tab: ${res?.error || 'unknown error'}. Go back to the YouTube tab and click the StemShift icon again.`, 'error');
    return;
  }
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: res.streamId } },
    video: false,
  });
  await ctx.audioWorklet.addModule('capture-worklet.js');
  capSource = ctx.createMediaStreamSource(stream);
  recorder = new AudioWorkletNode(ctx, 'recorder', { channelCount: 2, channelCountMode: 'explicit', numberOfOutputs: 1 });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  capSource.connect(recorder).connect(sink).connect(ctx.destination);
  // Tab capture mutes the tab; route it back out so the user still hears it.
  monitorGain = ctx.createGain();
  capSource.connect(monitorGain).connect(ctx.destination);
  capAnalyser = ctx.createAnalyser();
  capAnalyser.fftSize = 512;
  capSource.connect(capAnalyser);
  recorder.port.onmessage = (e) => {
    if (!recording) return;
    chunksL.push(e.data[0]);
    chunksR.push(e.data[1]);
  };
  $('captureBtn').disabled = false;
  meterLoop();
}

function meterLoop() {
  const buf = new Float32Array(capAnalyser.fftSize);
  const tick = () => {
    capAnalyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
    $('meterFill').style.width = `${Math.min(100, peak * 110)}%`;
    if (recording) $('captureTimer').textContent = fmt((performance.now() - recStart) / 1000);
    requestAnimationFrame(tick);
  };
  tick();
}

$('monitorChk').addEventListener('change', (e) => {
  if (monitorGain) monitorGain.gain.value = e.target.checked ? 1 : 0;
});

$('captureBtn').addEventListener('click', async () => {
  await ctx.resume();
  stopPlayback();
  chunksL = [];
  chunksR = [];
  recording = true;
  recStart = performance.now();
  recorder.port.postMessage('start');
  $('captureBtn').disabled = true;
  $('stopBtn').disabled = false;
  $('captureBtn').textContent = '● Recording…';
  if (sourceInfo?.hasVideo) {
    const r = await chrome.tabs.sendMessage(sourceTabId, { cmd: 'restart-and-play' }).catch((e) => ({ error: String(e) }));
    if (r?.error) banner(`Couldn't start the video automatically (${r.error}). Press play in the YouTube tab.`);
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'source-ended' && sender.tab?.id === sourceTabId && recording) finishCapture();
});
$('stopBtn').addEventListener('click', () => finishCapture());

async function finishCapture() {
  if (!recording) return;
  recording = false;
  recorder.port.postMessage('stop');
  $('stopBtn').disabled = true;
  $('captureBtn').disabled = false;
  $('captureBtn').textContent = '● Capture again';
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
  // Trim leading/trailing silence.
  const thr = 1e-3;
  let a = 0, b = left.length;
  while (a < b && Math.abs(left[a]) < thr && Math.abs(right[a]) < thr) a++;
  while (b > a && Math.abs(left[b - 1]) < thr && Math.abs(right[b - 1]) < thr) b--;
  left = left.slice(a, b);
  right = right.slice(a, b);
  if (left.length < state.sr * 2) {
    banner('Captured less than 2 seconds of audio. Make sure the video is playing and its tab isn\'t muted, then try again.', 'error');
    return;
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
  state.instrumental = null;
  state.vocals = null;
  state.rendered = null;
  state.offset = 0;
  $('lenLabel').textContent = fmt(left.length / state.sr);
  $('separateBtn').disabled = false;
  dsp('analyze', { left: left.slice(), right: right.slice(), sampleRate: state.sr }).then((a) => {
    state.analysis = a;
    updateShapeLabels();
  });
  await runSeparation();
}

// ------------------------------------------------------------------ separation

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

async function runSeparation() {
  if (!state.original) return;
  const btn = $('separateBtn');
  busy(btn, true, 'Extracting…');
  setProgress($('sepProgress'), 0);
  try {
    const l = state.original.left.slice();
    const r = state.original.right.slice();
    const res = await dsp('separate', { left: l, right: r, sampleRate: state.sr, options: sepOptions() }, [l.buffer, r.buffer], (p) =>
      setProgress($('sepProgress'), p)
    );
    state.instrumental = { left: res.left, right: res.right };
    state.vocals = res.vocals;
    if (res.stereoCorrelation > 0.97) {
      banner('This audio is (almost) mono, so cancelling the centre also removes instruments in the vocal band. Try a lower strength, or a stereo upload of the song.');
    }
    $('sepHint').textContent = `Done. Stereo correlation ${res.stereoCorrelation.toFixed(2)}. Compare with the Original/Vocals tabs; raise “Vocal focus” if vocals leak, lower it if instruments thin out.`;
    for (const b of $('sourceSeg').querySelectorAll('button')) b.disabled = false;
    for (const id of ['playBtn', 'dlInstrumental', 'dlVocals']) $(id).disabled = false;
    $('transcribeBtn').disabled = !state.aiReady;
    $('saveBtn').disabled = !state.aiReady;
    state.rendered = null;
    await render();
  } catch (e) {
    banner(`Separation failed: ${e.message}`, 'error');
  } finally {
    busy(btn, false, 'Re-extract with these settings');
    setProgress($('sepProgress'), null);
  }
}

// ------------------------------------------------------------------ render (pitch/tempo)

function sourceChannels(src) {
  if (src === 'original') return [state.original.left, state.original.right];
  if (src === 'vocals') return [state.vocals];
  return [state.instrumental.left, state.instrumental.right];
}

async function renderBuffer(src, shape, onProgress) {
  const chans = sourceChannels(src);
  let out;
  if (shape.semitones === 0 && shape.cents === 0 && shape.tempo === 1) {
    out = chans;
  } else {
    const copies = chans.map((c) => c.slice());
    const res = await dsp('pitchTempo', { channels: copies, params: { semitones: shape.semitones, cents: shape.cents, tempo: shape.tempo } },
      copies.map((c) => c.buffer), onProgress);
    out = res.channels;
  }
  const buf = ctx.createBuffer(Math.max(1, out.length), out[0].length, state.sr);
  out.forEach((c, i) => buf.copyToChannel(c, i));
  return buf;
}

function peaksOf(buffer, width) {
  const peaks = new Float32Array(width);
  const d0 = buffer.getChannelData(0);
  const d1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : d0;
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
  if (!state.instrumental) return;
  const s = state.shape;
  const key = `${state.src}|${s.semitones}|${s.cents}|${s.tempo}`;
  if (state.rendered?.key === key) return;
  const token = ++state.renderToken;
  const wasPlaying = state.playing;
  const origPos = currentPosition() * (state.rendered?.tempo || 1);
  $('renderState').textContent = 'Rendering…';
  $('renderState').classList.add('spin');
  try {
    const buffer = await renderBuffer(state.src, s, (p) => { $('renderState').textContent = `Rendering ${Math.round(p * 100)}%`; });
    if (token !== state.renderToken) return; // superseded
    const canvas = $('wave');
    state.rendered = { key, buffer, tempo: s.tempo, peaks: peaksOf(buffer, Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio)) || 800) };
    updateLyricTimes();
    stopPlayback(true);
    state.offset = Math.min(origPos / s.tempo, buffer.duration);
    if (wasPlaying) startPlayback();
    drawWave();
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
  if (!state.rendered) return;
  const node = ctx.createBufferSource();
  node.buffer = state.rendered.buffer;
  node.connect(chain.input);
  if (state.offset >= node.buffer.duration - 0.05) state.offset = 0;
  node.start(0, state.offset);
  state.startAt = ctx.currentTime - state.offset;
  state.node = node;
  state.playing = true;
  node.onended = () => {
    if (state.node !== node) return;
    state.playing = false;
    state.offset = 0;
    state.node = null;
    $('playBtn').textContent = '▶';
  };
  $('playBtn').textContent = '❚❚';
}

function stopPlayback(keepPosition = true) {
  if (state.node) {
    state.offset = keepPosition ? currentPosition() : 0;
    const n = state.node;
    state.node = null;
    try { n.stop(); } catch {}
  }
  state.playing = false;
  $('playBtn').textContent = '▶';
}

function seek(sec) {
  const was = state.playing;
  stopPlayback();
  state.offset = Math.max(0, Math.min(sec, state.rendered?.buffer.duration || 0));
  if (was) startPlayback();
}

$('playBtn').addEventListener('click', async () => {
  await ctx.resume();
  if (state.playing) stopPlayback();
  else startPlayback();
});
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !e.target.closest('input, [contenteditable], select, textarea, button') && state.rendered) {
    e.preventDefault();
    $('playBtn').click();
  }
});

$('sourceSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (!b || b.disabled) return;
  state.src = b.dataset.src;
  for (const x of $('sourceSeg').querySelectorAll('button')) x.classList.toggle('on', x === b);
  render();
});

$('wave').addEventListener('click', (e) => {
  if (!state.rendered) return;
  const r = e.currentTarget.getBoundingClientRect();
  seek(((e.clientX - r.left) / r.width) * state.rendered.buffer.duration);
});

function drawWave() {
  const c = $('wave');
  c.width = Math.max(1, Math.round(c.clientWidth * devicePixelRatio));
  c.height = Math.round(110 * devicePixelRatio);
  const w = c.width;
  const h = c.height;
  const g = c.getContext('2d');
  g.clearRect(0, 0, w, h);
  const r = state.rendered;
  if (!r) return;
  if (r.peaks.length !== w) r.peaks = peaksOf(r.buffer, w);
  const prog = currentPosition() / r.buffer.duration;
  const mid = h / 2;
  for (let x = 0; x < w; x++) {
    const p = r.peaks[x] * mid * 0.95;
    g.fillStyle = x / w < prog ? '#7c5cff' : '#3a4258';
    g.fillRect(x, mid - p, 1, Math.max(1, p * 2));
  }
  // Lyric line markers.
  if (state.lyrics.length) {
    g.fillStyle = 'rgba(34,211,166,0.55)';
    for (const l of state.lyrics) {
      const x = (l.start / r.tempo / r.buffer.duration) * w;
      g.fillRect(x, h - 6 * devicePixelRatio, 1 * devicePixelRatio, 6 * devicePixelRatio);
    }
  }
}

function frame() {
  if (state.rendered) {
    const pos = currentPosition();
    $('posLabel').textContent = `${fmt(pos)} / ${fmt(state.rendered.buffer.duration)}`;
    if (state.playing) drawWave();
    highlightLyric(pos * state.rendered.tempo);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
addEventListener('resize', () => state.rendered && drawWave());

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
    if (!c.heavy) chain.set(state.shape);
    updateShapeLabels();
  });
  if (c.heavy) el.addEventListener('change', scheduleRender);
}
$('volume').addEventListener('input', (e) => {
  state.shape.volume = +e.target.value / 100;
  chain.set(state.shape);
});

function applyShape(s) {
  Object.assign(state.shape, s);
  for (const [name, c] of Object.entries(shapeControls)) {
    $(name).value = c.write(state.shape[name]);
    $(c.out).textContent = c.fmt(state.shape[name]);
  }
  chain.set(state.shape);
  updateShapeLabels();
  scheduleRender();
}

$('resetShape').addEventListener('click', () => applyShape({ ...DEFAULT_SHAPE, volume: state.shape.volume }));

$('bpmApply').addEventListener('click', () => {
  const target = +$('targetBpm').value;
  const bpm = state.analysis?.bpm;
  if (!bpm || !target) return;
  applyShape({ tempo: Math.min(1.5, Math.max(0.5, target / bpm)) });
});

function updateShapeLabels() {
  const a = state.analysis;
  const s = state.shape;
  if (a?.key) {
    const shift = s.semitones + s.cents / 100;
    const k = transposeKey(a.key, shift);
    $('keyLabel').textContent = Math.round(shift) === 0 ? a.key.name : `${a.key.name} → ${k}`;
  }
  if (a?.bpm) {
    const now = Math.round(a.bpm * s.tempo * 10) / 10;
    $('bpmLabel').textContent = s.tempo === 1 ? `${a.bpm} BPM` : `${a.bpm} → ${now} BPM`;
    $('targetBpm').placeholder = String(now);
  }
  if (state.original) $('lenLabel').textContent = fmt(state.original.left.length / state.sr / s.tempo);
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
  drawWave();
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

$('transcribeBtn').addEventListener('click', async () => {
  if (!state.vocals) return;
  const btn = $('transcribeBtn');
  const full = $('useFullMix').checked;
  const { maxTranscribeMinutes } = AI.getLimits();
  const seconds = state.vocals.length / state.sr;
  if (seconds > maxTranscribeMinutes * 60) {
    banner(`Tracks up to ${maxTranscribeMinutes} minutes can be transcribed; this one is ${fmt(seconds)}.`, 'error');
    return;
  }
  busy(btn, true, 'Transcribing…');
  try {
    let channel;
    if (full) {
      channel = new Float32Array(state.original.left.length);
      for (let i = 0; i < channel.length; i++) channel[i] = 0.5 * (state.original.left[i] + state.original.right[i]);
    } else {
      channel = state.vocals.slice();
    }
    const { wav } = await dsp('speechWav', { channel, sampleRate: state.sr }, [channel.buffer]);
    const r = await AI.transcribeLyrics(b64(wav), { seconds, title: state.title, isolated: !full });
    if (!r.lines.length) {
      banner('No lyrics found. If the track has vocals, try “Use full mix” and transcribe again.');
    }
    pushUndo();
    state.lyrics = r.lines.map((l) => ({ ...l, orig: l.text }));
    state.language = r.language;
    renderLyrics();
    setBadge($('lyricsBadge'), r.source);
  } catch (e) {
    banner(aiError(e), 'error');
  } finally {
    busy(btn, false, 'Transcribe again');
  }
});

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

async function renderExport(src) {
  const buf = await renderBuffer(src, state.shape, (p) => setProgress($('exportProgress'), p * 0.7));
  const tail = state.shape.reverb > 0 ? 2.5 : 0;
  const off = new OfflineAudioContext(2, Math.ceil((buf.duration + tail) * state.sr), state.sr);
  const c = buildChain(off, off.destination);
  c.set({ ...state.shape, volume: state.shape.volume });
  const node = off.createBufferSource();
  node.buffer = buf;
  node.connect(c.input);
  node.start();
  const rendered = await off.startRendering();
  setProgress($('exportProgress'), 0.85);
  const chans = [rendered.getChannelData(0).slice(), rendered.getChannelData(1).slice()];
  const { wav } = await dsp('wav', { channels: chans, sampleRate: state.sr }, chans.map((x) => x.buffer));
  return wav;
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
    const wav = await renderExport('instrumental');
    download(wav, `${safeName(state.title)} - instrumental${shapeSuffix()}.wav`, 'audio/wav');
  } catch (e) {
    banner(`Export failed: ${e.message}`, 'error');
  } finally {
    busy(btn, false);
    setProgress($('exportProgress'), null);
  }
});
$('dlVocals').addEventListener('click', async () => {
  const v = state.vocals.slice();
  const { wav } = await dsp('wav', { channels: [v], sampleRate: state.sr }, [v.buffer]);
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
  const { debugToken = '' } = await chrome.storage.local.get('debugToken');
  $('debugTokenInput').value = debugToken;
  const { cloudModel } = AI.getLimits();
  $('cfgInfo').textContent = AI.isConfigured() ? `Firebase configured. Cloud model: ${cloudModel}.` : 'Firebase is not configured: copy src/firebase-config.example.js to src/firebase-config.js, fill it in and rebuild.';
  $('settingsDlg').showModal();
});
$('saveSettings').addEventListener('click', async (e) => {
  e.preventDefault();
  await chrome.storage.local.set({ debugToken: $('debugTokenInput').value.trim() });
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
    $('lyricsHint').textContent = 'AI features are off: Firebase isn\'t configured in this build (see README). Audio extraction and reshaping work without it.';
  }
  const a = await refreshNano();
  if (a === 'downloadable' && state.aiReady) {
    $('nanoPill').title = 'Open Settings › Download Gemini Nano to run lyric edits privately on this device.';
  }
}

addEventListener('beforeunload', () => stream?.getTracks().forEach((t) => t.stop()));

renderLyrics();
initAI();
initCapture().catch((e) => banner(`Capture setup failed: ${e.message}`, 'error'));
