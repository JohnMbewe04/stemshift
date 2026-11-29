// Firebase AI Logic hybrid inference layer.
//
// Routing:
//   * Lyrics transcription sends audio, which Gemini Nano can't take through
//     Firebase AI Logic yet, so it uses PREFER_IN_CLOUD.
//   * Lyric rewriting, explicit-content cleanup, translation, syllable-matched
//     rewrites and "describe a vibe -> remix settings" are short text tasks:
//     they use the user's chosen mode (default PREFER_ON_DEVICE), so they run
//     privately, free and offline on Gemini Nano when it's there, and fall back
//     to cloud Gemini when it isn't.
// Every call reports which side actually answered (response.inferenceSource).

import { initializeApp } from 'firebase/app';
import { initializeAppCheck, CustomProvider } from 'firebase/app-check';
import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode, InferenceSource } from 'firebase/ai';
import { getAuth, signInAnonymously } from 'firebase/auth';
import { getFirestore, collection, addDoc, getDocs, query, orderBy, limit, deleteDoc, doc, serverTimestamp } from 'firebase/firestore';
import { getRemoteConfig, fetchAndActivate, getValue } from 'firebase/remote-config';
import { firebaseConfig, appCheckDebugToken, cloudModel as defaultCloudModel } from './firebase-config.js';

export { InferenceMode, InferenceSource };

let app = null;
let ai = null;
let db = null;
let auth = null;
let remoteConfig = null;
const models = new Map();
let cloudModel = defaultCloudModel || 'gemini-3.5-flash-lite';
let maxTranscribeMinutes = 12;
let mode = InferenceMode.PREFER_ON_DEVICE;

export function isConfigured() {
  return Boolean(firebaseConfig?.apiKey && firebaseConfig?.appId);
}

export async function initFirebase({ debugToken } = {}) {
  if (app) return true;
  if (!isConfigured()) return false;
  // App Check debug provider: extension pages can't load reCAPTCHA (MV3 CSP),
  // so the debug token is the attestation. With `true` the SDK generates one and
  // prints it to the console for registration.
  self.FIREBASE_APPCHECK_DEBUG_TOKEN = debugToken || appCheckDebugToken || true;
  app = initializeApp(firebaseConfig);
  initializeAppCheck(app, {
    // Never called while the debug token is set; present only to satisfy the API.
    provider: new CustomProvider({
      getToken: () => Promise.reject(new Error('App Check debug token required for the extension build')),
    }),
    isTokenAutoRefreshEnabled: true,
  });
  ai = getAI(app, { backend: new GoogleAIBackend() });

  // Remote Config: lets us swap the cloud model or limits without shipping a new build.
  try {
    remoteConfig = getRemoteConfig(app);
    remoteConfig.settings.minimumFetchIntervalMillis = 60 * 60 * 1000;
    remoteConfig.defaultConfig = { cloud_model: cloudModel, max_transcribe_minutes: maxTranscribeMinutes };
    await fetchAndActivate(remoteConfig);
    cloudModel = getValue(remoteConfig, 'cloud_model').asString() || cloudModel;
    maxTranscribeMinutes = getValue(remoteConfig, 'max_transcribe_minutes').asNumber() || maxTranscribeMinutes;
  } catch (e) {
    console.warn('Remote Config unavailable, using defaults', e);
  }
  return true;
}

export function getLimits() {
  return { cloudModel, maxTranscribeMinutes };
}

export function setMode(m) {
  if (Object.values(InferenceMode).includes(m)) mode = m;
}
export function getMode() {
  return mode;
}

function requireAI() {
  if (!ai) throw new Error('Firebase is not configured. Add your config in src/firebase-config.js and rebuild.');
}

/**
 * A hybrid GenerativeModel that returns JSON matching `schema` from both the
 * on-device (Prompt API responseConstraint) and cloud (responseJsonSchema) paths.
 */
function model(name, schema, m = mode, { temperature = 0.7, timeout = 45_000 } = {}) {
  requireAI();
  const key = `${name}|${m}|${cloudModel}|${timeout}`;
  if (models.has(key)) return models.get(key);
  const gm = getGenerativeModel(ai, {
    mode: m,
    inCloudParams: {
      model: cloudModel,
      generationConfig: schema
        ? { responseMimeType: 'application/json', responseJsonSchema: schema, temperature }
        : { temperature },
    },
    onDeviceParams: {
      promptOptions: schema ? { responseConstraint: schema } : undefined,
    },
  }, { timeout }); // fail visibly instead of spinning if the cloud model stalls
  models.set(key, gm);
  return gm;
}

function sourceLabel(src) {
  return src === InferenceSource.ON_DEVICE ? 'on-device' : 'cloud';
}

async function runJSON(name, schema, contents, m, opts) {
  const res = await model(name, schema, m, opts).generateContent(contents);
  const text = res.response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Some on-device builds wrap JSON in fences; strip and retry.
    data = JSON.parse(text.replace(/^```(json)?/i, '').replace(/```$/, '').trim());
  }
  return { data, source: sourceLabel(res.response.inferenceSource) };
}

// ---------------------------------------------------------------- device model

export async function deviceAvailability() {
  const LM = globalThis.LanguageModel;
  if (!LM?.availability) return 'unsupported';
  try {
    return await LM.availability({
      expectedInputs: [{ type: 'text', languages: ['en'] }],
      expectedOutputs: [{ type: 'text', languages: ['en'] }],
    });
  } catch {
    return 'unavailable';
  }
}

/** Must be called from a user gesture (button click). */
export async function initDeviceModel(onProgress) {
  const gm = model('init', null, InferenceMode.PREFER_ON_DEVICE);
  await gm.initializeDeviceModel((p) => onProgress?.(p));
}

// ---------------------------------------------------------------- transcription

const TRANSCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    language: { type: 'string', description: 'BCP-47 language code of the lyrics' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: { type: 'number', description: 'line start time in seconds from the start of the audio' },
          end: { type: 'number', description: 'line end time in seconds' },
          text: { type: 'string' },
        },
        required: ['start', 'end', 'text'],
      },
    },
  },
  required: ['lines'],
};

/**
 * @param {string} wavBase64 16 kHz mono WAV of the (isolated) vocals
 * @param {{seconds:number,title?:string,isolated?:boolean}} info
 */
export async function transcribeLyrics(wavBase64, { seconds, title, isolated = true }) {
  const prompt = [
    `You are a professional lyric transcriber. The audio is ${isolated ? 'an isolated (imperfect) vocal stem' : 'a full song mix'}`,
    title ? ` of the song "${title}"` : '',
    `, ${Math.round(seconds)} seconds long.`,
    ' Transcribe ONLY the sung or rapped lyrics, line by line as they would appear on a lyric sheet.',
    ' Give each line its start and end time in seconds. Keep ad-libs in parentheses.',
    ' Do not invent lyrics for instrumental sections; if there are no vocals, return an empty lines array.',
    ' Do not add commentary, section labels or song metadata.',
  ].join('');
  // Audio input is cloud-only in Firebase AI Logic hybrid; prefer cloud explicitly.
  const m = mode === InferenceMode.ONLY_ON_DEVICE ? InferenceMode.ONLY_ON_DEVICE : InferenceMode.PREFER_IN_CLOUD;
  if (m === InferenceMode.ONLY_ON_DEVICE) {
    throw new Error('Lyric transcription needs audio input, which only the cloud model accepts. Switch the AI mode off "Only on-device" to transcribe.');
  }
  const { data, source } = await runJSON(
    'transcribe',
    TRANSCRIPT_SCHEMA,
    [prompt, { inlineData: { mimeType: 'audio/wav', data: wavBase64 } }],
    m,
    { temperature: 0.1, timeout: 150_000 }
  );
  const lines = (data.lines || [])
    .filter((l) => l && typeof l.text === 'string' && l.text.trim())
    .map((l) => ({ start: Math.max(0, +l.start || 0), end: Math.max(0, +l.end || 0), text: l.text.trim() }))
    .sort((a, b) => a.start - b.start);
  return { lines, language: data.language || 'und', source };
}

const ALIGN_SCHEMA = {
  type: 'object',
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer', description: 'index of the given lyric line' },
          start: { type: 'number', description: 'when this line starts being sung, seconds from the start of the audio' },
          end: { type: 'number', description: 'when this line stops being sung, seconds' },
        },
        required: ['i', 'start', 'end'],
      },
    },
  },
  required: ['lines'],
};

/**
 * Forced alignment: the words are known (from a lyrics database), only the
 * timing is needed. Much more reliable than free transcription.
 * @param {string} wavBase64 16 kHz mono WAV of the vocals
 * @param {string[]} texts lyric lines in order
 */
export async function alignLyrics(wavBase64, texts, { seconds, title }) {
  if (mode === InferenceMode.ONLY_ON_DEVICE) {
    throw new Error('Timing lyrics needs audio input, which only the cloud model accepts. Switch the AI mode off "Only on-device".');
  }
  const numbered = texts.map((t, i) => `${i}: ${t}`).join('\n');
  const prompt = [
    `You are aligning known lyrics to audio. The audio is an isolated vocal stem${title ? ` of "${title}"` : ''}, ${Math.round(seconds)} seconds long.`,
    ' Below are the exact lyric lines, in order, numbered from 0. For every line, give the time in seconds when it starts and ends being sung.',
    ' Lines are sung in this order; repeated lines (choruses) are sung again at their own place. If a line is not sung at all, leave it out.',
    ' Do not change, add or transcribe any words.\n\n',
    numbered,
  ].join('');
  const { data, source } = await runJSON(
    'align',
    ALIGN_SCHEMA,
    [prompt, { inlineData: { mimeType: 'audio/wav', data: wavBase64 } }],
    InferenceMode.PREFER_IN_CLOUD,
    { temperature: 0, timeout: 150_000 }
  );
  const lines = (data.lines || [])
    .filter((l) => Number.isInteger(l.i) && texts[l.i] != null)
    .map((l) => ({ start: Math.max(0, +l.start || 0), end: Math.max(0, +l.end || 0), text: texts[l.i] }))
    .sort((a, b) => a.start - b.start);
  return { lines, source };
}

// ---------------------------------------------------------------- lyric editing

const REWRITE_SCHEMA = {
  type: 'object',
  properties: { lines: { type: 'array', items: { type: 'string' } } },
  required: ['lines'],
};

export function countSyllables(line) {
  const words = line.toLowerCase().replace(/[^a-z'\s-]/g, ' ').split(/[\s-]+/).filter(Boolean);
  let total = 0;
  for (let w of words) {
    w = w.replace(/'/g, '');
    if (w.length <= 3) { total += 1; continue; }
    w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
    const m = w.match(/[aeiouy]{1,2}/g);
    total += m ? m.length : 1;
  }
  return total;
}

/**
 * Rewrite lyric lines with an instruction; always returns the same number of lines.
 * @param {string[]} lines
 * @param {string} instruction
 * @param {{keepSyllables?:boolean, context?:string}} opts
 */
export async function rewriteLyrics(lines, instruction, { keepSyllables = true, context = '' } = {}) {
  const numbered = lines
    .map((l, i) => `${i + 1}. ${l}${keepSyllables ? `  [${countSyllables(l)} syllables]` : ''}`)
    .join('\n');
  const prompt =
    `You are a songwriter editing lyrics so they can be sung over the original instrumental.\n` +
    `Instruction: ${instruction}\n` +
    (context ? `Song context: ${context}\n` : '') +
    (keepSyllables
      ? 'Keep each rewritten line within one syllable of the original count shown in brackets so it fits the melody. Keep rhymes at line ends where the original rhymes.\n'
      : '') +
    `Return exactly ${lines.length} lines in the same order, without numbers or syllable counts.\n\n` +
    `Lines:\n${numbered}`;
  const { data, source } = await runJSON('rewrite', REWRITE_SCHEMA, prompt, mode, { temperature: 0.8 });
  const out = Array.isArray(data.lines) ? data.lines.map(String) : [];
  // Guarantee a 1:1 mapping with the input so timestamps stay aligned.
  const fixed = lines.map((orig, i) => (out[i] ?? orig).replace(/^\d+\.\s*/, '').replace(/\s*\[\d+ syllables\]\s*$/, ''));
  return { lines: fixed, source };
}

// ---------------------------------------------------------------- remix assistant

const REMIX_SCHEMA = {
  type: 'object',
  properties: {
    semitones: { type: 'integer', description: 'pitch shift, -12..12' },
    cents: { type: 'integer', description: 'fine tune, -50..50' },
    tempo: { type: 'number', description: 'speed ratio 0.5..1.5, 1 = original' },
    bass: { type: 'number', description: 'low shelf gain dB, -12..12' },
    mid: { type: 'number', description: 'mid peak gain dB, -12..12' },
    treble: { type: 'number', description: 'high shelf gain dB, -12..12' },
    reverb: { type: 'number', description: 'reverb mix 0..1' },
    explanation: { type: 'string', description: 'one short sentence' },
  },
  required: ['semitones', 'tempo', 'bass', 'mid', 'treble', 'reverb', 'explanation'],
};

export async function suggestRemix(vibe, { bpm, key, singerRange } = {}) {
  const prompt =
    `You are a music producer. Turn the request into settings for an instrumental remix.\n` +
    `Original track: ${bpm ? `${bpm} BPM` : 'unknown tempo'}, ${key || 'unknown key'}.\n` +
    (singerRange ? `Singer: ${singerRange}.\n` : '') +
    `Request: "${vibe}"\n` +
    `Rules: slowed/chill = tempo 0.8-0.9 with a little reverb; nightcore/sped up = tempo 1.2-1.3 and +2..+4 semitones; ` +
    `lower voice range = negative semitones; "in the key of X" = semitones from the original key to X (shortest way). ` +
    `Keep values inside the stated ranges.`;
  const { data, source } = await runJSON('remix', REMIX_SCHEMA, prompt, mode, { temperature: 0.4 });
  const clamp = (v, lo, hi, d = 0) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
  return {
    settings: {
      semitones: Math.round(clamp(data.semitones, -12, 12)),
      cents: Math.round(clamp(data.cents, -50, 50)),
      tempo: clamp(data.tempo, 0.5, 1.5, 1),
      bass: clamp(data.bass, -12, 12),
      mid: clamp(data.mid, -12, 12),
      treble: clamp(data.treble, -12, 12),
      reverb: clamp(data.reverb, 0, 1),
    },
    explanation: String(data.explanation || ''),
    source,
  };
}

// ---------------------------------------------------------------- library (Auth + Firestore)

async function user() {
  requireAI();
  auth ??= getAuth(app);
  if (!auth.currentUser) await signInAnonymously(auth);
  db ??= getFirestore(app);
  return auth.currentUser;
}

/** Saves lyrics + remix settings (never audio) to users/{uid}/remixes. */
export async function saveRemix(project) {
  const u = await user();
  const ref = await addDoc(collection(db, 'users', u.uid, 'remixes'), {
    ...project,
    createdAt: serverTimestamp(),
  });
  return ref.id;
}

export async function listRemixes() {
  const u = await user();
  const snap = await getDocs(query(collection(db, 'users', u.uid, 'remixes'), orderBy('createdAt', 'desc'), limit(50)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function deleteRemix(id) {
  const u = await user();
  await deleteDoc(doc(db, 'users', u.uid, 'remixes', id));
}
