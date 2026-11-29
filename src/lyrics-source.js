// Finds published lyrics for a track, so the studio doesn't have to rely on
// AI transcription alone. Sources, in order:
//   1. the YouTube video's own uploaded subtitles (not the auto-generated ones)
//   2. LRCLIB (https://lrclib.net), a free, open database of time-synced lyrics
// Timings from either source are relative to *their* recording; align.js then
// lines them up with the captured audio.

const LRCLIB = 'https://lrclib.net/api';

// ------------------------------------------------------------------ title parsing

const NOISE = /\b(official|music|video|audio|lyrics?|lyric video|visuali[sz]er|hd|hq|4k|remaster(ed)?|explicit|clean|mv|m\/v|full song|with lyrics)\b/gi;

function clean(s) {
  return (s || '')
    .replace(/[\[(【{][^\])】}]*[\])】}]/g, ' ') // (Official Video), [Lyrics], 【MV】
    .replace(/\s(ft\.?|feat\.?|featuring)\s.*$/i, ' ')
    .replace(/["“”'’]+/g, '')
    .replace(NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[-–—|:]+$/, '')
    .trim();
}

function cleanArtist(s) {
  return (s || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\bofficial\b/gi, '').trim();
}

/** "Artist - Song (Official Video)" + channel → [{ artist, track }] guesses, best first. */
export function guessTrack(title, channel) {
  const out = [];
  const parts = (title || '').split(/\s[-–—|]\s|\s[-–—]|[-–—]\s/).map(clean).filter(Boolean);
  const ch = cleanArtist(channel);
  if (parts.length >= 2) {
    out.push({ artist: parts[0], track: parts[1] });
    out.push({ artist: parts[1], track: parts[0] });
  }
  const whole = clean(title);
  if (ch) out.push({ artist: ch, track: parts.length >= 2 ? parts[1] : whole });
  out.push({ artist: '', track: whole });
  const seen = new Set();
  return out.filter((g) => g.track && !seen.has(`${g.artist}|${g.track}`.toLowerCase()) && seen.add(`${g.artist}|${g.track}`.toLowerCase()));
}

// ------------------------------------------------------------------ LRC parsing

/** Parses LRC text into [{ start, end, text }]. */
export function parseLrc(lrc) {
  const lines = [];
  for (const raw of (lrc || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
    for (const m of stamps) lines.push({ start: +m[1] * 60 + +m[2], end: NaN, text });
  }
  lines.sort((a, b) => a.start - b.start);
  // empty LRC lines mark where a line stops being sung
  const out = [];
  lines.forEach((l, i) => {
    if (!l.text) return;
    const next = lines[i + 1];
    out.push({ start: l.start, end: next ? next.start : l.start + 4, text: l.text });
  });
  return out;
}

// ------------------------------------------------------------------ LRCLIB

function similarity(a, b) {
  const tok = (s) => new Set(clean(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean));
  const A = tok(a);
  const B = tok(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.max(A.size, B.size);
}

async function lrclibSearch(params, signal) {
  const url = `${LRCLIB}/search?${new URLSearchParams(params)}`;
  const res = await fetch(url, { signal, credentials: 'omit' });
  if (!res.ok) throw new Error(`LRCLIB returned HTTP ${res.status}`);
  return res.json();
}

/**
 * Looks the song up on LRCLIB. Returns the best match or null.
 * @param {{title:string, channel?:string, duration?:number}} info
 */
export async function findLrclib({ title, channel, duration }, signal) {
  const guesses = guessTrack(title, channel);
  const seen = new Map();
  for (const g of guesses.slice(0, 4)) {
    const queries = g.artist ? [{ track_name: g.track, artist_name: g.artist }, { q: `${g.artist} ${g.track}` }] : [{ q: g.track }];
    for (const q of queries) {
      let hits = [];
      try {
        hits = await lrclibSearch(q, signal);
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        continue;
      }
      for (const h of hits.slice(0, 20)) if (!seen.has(h.id)) seen.set(h.id, { h, g });
    }
    if ([...seen.values()].some(({ h }) => h.syncedLyrics && score(h, g, duration) > 1.4)) break;
  }
  let best = null;
  for (const { h, g } of seen.values()) {
    if (!h.syncedLyrics && !h.plainLyrics && !h.instrumental) continue;
    const s = score(h, g, duration);
    if (!best || s > best.s) best = { s, h };
  }
  if (!best || best.s < 0.7) return null;
  const h = best.h;
  return {
    source: 'lrclib',
    id: h.id,
    track: h.trackName,
    artist: [...new Set((h.artistName || '').split(/\s*[,\r\n]+\s*/).filter(Boolean))].join(', '),
    album: h.albumName,
    duration: h.duration,
    instrumental: !!h.instrumental,
    synced: !!h.syncedLyrics,
    lines: h.syncedLyrics ? parseLrc(h.syncedLyrics) : [],
    plain: (h.plainLyrics || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    score: best.s,
  };
}

function score(h, g, duration) {
  let s = similarity(h.trackName, g.track) * 1.2;
  if (g.artist) s += similarity(h.artistName, g.artist) * 0.8;
  else s += 0.3;
  if (duration && h.duration) {
    const d = Math.abs(h.duration - duration);
    // music videos often add an intro/outro, so be lenient up to ~20 s
    s += d < 3 ? 0.5 : d < 10 ? 0.3 : d < 25 ? 0.1 : -0.4;
  }
  if (h.syncedLyrics) s += 0.25;
  return s;
}

// ------------------------------------------------------------------ YouTube captions

function videoIdOf(url) {
  try {
    const u = new URL(url);
    if (u.hostname.endsWith('youtu.be')) return u.pathname.slice(1);
    return u.searchParams.get('v');
  } catch {
    return null;
  }
}

export function extractJsonAfter(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  let j = html.indexOf('{', i);
  let depth = 0;
  let inStr = false;
  for (let k = j; k < html.length; k++) {
    const c = html[k];
    if (inStr) {
      if (c === '\\') k++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(j, k + 1)); } catch { return null; }
    }
  }
  return null;
}

/**
 * Reads the video's metadata and, when the uploader provided real subtitles,
 * those subtitles. Auto-generated (speech recognition) tracks are skipped.
 * @returns {Promise<{title, channel, duration, captions: null | {lang, name, lines}}>}
 */
export async function youtubeInfo(url, signal) {
  const id = videoIdOf(url);
  if (!id) return null;
  const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=en`, { signal, credentials: 'omit' });
  if (!res.ok) return null;
  const html = await res.text();
  const pr = extractJsonAfter(html, 'ytInitialPlayerResponse');
  if (!pr) return null;
  const vd = pr.videoDetails || {};
  const info = { title: vd.title, channel: vd.author, duration: Number(vd.lengthSeconds) || null, captions: null };
  const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const pick = pickManualTrack(tracks);
  if (!pick) return info;
  try {
    const u = new URL(pick.baseUrl);
    u.searchParams.set('fmt', 'json3');
    const r = await fetch(u, { signal, credentials: 'omit' });
    const body = r.ok ? await r.text() : '';
    if (!body.trim()) return info; // YouTube sometimes requires a player token; fall through to LRCLIB
    const lines = parseJson3(JSON.parse(body));
    if (lines.length >= 4) info.captions = { lang: pick.languageCode, name: pick.name?.simpleText || pick.languageCode, lines };
  } catch (e) {
    if (e.name === 'AbortError') throw e;
  }
  return info;
}

/** YouTube timedtext json3 → [{ start, end, text }], with [Music]/♪ markers removed. */
export function parseJson3(data) {
  const lines = [];
  for (const ev of data.events || []) {
    if (!ev.segs) continue;
    const text = ev.segs.map((x) => x.utf8 || '').join('')
      .replace(/\[[^\]]*\]|\([^)]*music[^)]*\)/gi, ' ')
      .replace(/[♪♫🎵🎶]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const start = (ev.tStartMs || 0) / 1000;
    lines.push({ start, end: start + (ev.dDurationMs || 2000) / 1000, text });
  }
  // Many music-video subtitles are ALL CAPS: turn them into sentence case.
  const letters = lines.map((l) => l.text).join('').replace(/[^\p{L}]/gu, '');
  const upper = letters.replace(/[^\p{Lu}]/gu, '').length;
  if (letters.length && upper / letters.length > 0.8) {
    for (const l of lines) {
      l.text = l.text.toLocaleLowerCase().replace(/(^|[.!?¡¿]\s*)(\p{L})/gu, (m, a, b) => a + b.toLocaleUpperCase()).replace(/i/g, 'I');
    }
  }
  return lines;
}

/** Picks the uploader's subtitle track: original language first, English as a tie-break. */
export function pickManualTrack(tracks) {
  const manual = (tracks || []).filter((t) => t.kind !== 'asr' && !t.vssId?.startsWith('.tr'));
  return manual.find((t) => /^en/.test(t.languageCode)) || manual[0] || null;
}
