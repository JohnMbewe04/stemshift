// Content script on YouTube / YouTube Music: lets the Studio read the
// track title and drive the player (restart, pause) while capturing, and reads
// the video's uploaded subtitles for the lyrics lookup.
import { extractJsonAfter, parseJson3, pickManualTrack } from './lyrics-source.js';

function video() {
  return document.querySelector('video');
}

function trackInfo() {
  const v = video();
  const title =
    document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim() ||
    document.querySelector('ytmusic-player-bar .title')?.textContent?.trim() ||
    document.title.replace(/ - YouTube( Music)?$/, '');
  return {
    title,
    url: location.href,
    duration: v && isFinite(v.duration) ? v.duration : null,
    currentTime: v ? v.currentTime : null,
    paused: v ? v.paused : true,
    hasVideo: !!v,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function timedtextRequest(id) {
  const hits = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/timedtext') && e.name.includes(id) && e.name.includes('pot='));
  return hits.length ? hits[hits.length - 1].name : null;
}

// YouTube only serves subtitles to requests carrying the player's proof-of-origin
// token. Turning captions on makes the player fetch them with that token; we
// reuse its URL for the uploader's track, then put the CC setting back.
async function readSubtitles() {
  const id = new URL(location.href).searchParams.get('v');
  if (!id || location.hostname !== 'www.youtube.com') return { error: 'not-a-watch-page' };
  const html = await (await fetch(`/watch?v=${encodeURIComponent(id)}&hl=en`, { credentials: 'include' })).text();
  const pr = extractJsonAfter(html, 'ytInitialPlayerResponse');
  const vd = pr?.videoDetails || {};
  const info = { title: vd.title, channel: vd.author, duration: Number(vd.lengthSeconds) || null, captions: null };
  const pick = pickManualTrack(pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks);
  if (!pick) return info;
  let url = timedtextRequest(id);
  if (!url) {
    performance.setResourceTimingBufferSize(2000);
    const btn = document.querySelector('.ytp-subtitles-button');
    if (!btn) return { ...info, error: 'no-cc-button' };
    const wasOn = btn.getAttribute('aria-pressed') === 'true';
    if (wasOn) { btn.click(); await sleep(150); }
    btn.click();
    for (let i = 0; i < 40 && !url; i++) { await sleep(150); url = timedtextRequest(id); }
    btn.click(); // restore: off again
    if (wasOn) { await sleep(150); btn.click(); }
  }
  if (!url) return { ...info, error: 'no-token' };
  const token = new URL(url, location.origin);
  const u = new URL(pick.baseUrl, location.origin);
  for (const [k, v] of token.searchParams) if (!u.searchParams.has(k) && k !== 'tlang' && k !== 'kind') u.searchParams.set(k, v);
  u.searchParams.set('fmt', 'json3');
  const body = await (await fetch(u, { credentials: 'include' })).text();
  if (!body.trim()) return { ...info, error: 'empty' };
  const lines = parseJson3(JSON.parse(body));
  if (lines.length >= 4) info.captions = { lang: pick.languageCode, name: pick.name?.simpleText || pick.languageCode, lines };
  return info;
}

let session = null; // the running "capture from start"

const videoId = () => new URL(location.href).searchParams.get('v');
function isAd() {
  const p = document.querySelector('#movie_player, .html5-video-player');
  return !!p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'));
}

// Fast capture: play faster with pitch correction off, so the audio is a clean
// resampled copy that the studio slows back down exactly.
function setRate(v, rate) {
  v.preservesPitch = rate === 1;
  v.playbackRate = rate;
}

function sendState(state) {
  if (session.state === state) return;
  session.state = state;
  chrome.runtime.sendMessage({ type: 'source-state', state }).catch(() => {});
}

function endSession(notify) {
  clearInterval(session.timer);
  session = null;
  const v = video();
  if (v) setRate(v, 1);
  if (notify) chrome.runtime.sendMessage({ type: 'source-ended' }).catch(() => {});
}

// Polls the player instead of trusting media events alone: YouTube can swap the
// <video> element, reset the speed after an ad, or freeze on a mid-roll ad
// without firing 'playing' again. The studio only records while this says
// 'playing', so ads, buffering and pauses never end up in the capture.
function tick() {
  const v = video();
  if (!v) return sendState('waiting');
  if (session.id && videoId() !== session.id) return endSession(true); // autoplay moved on
  const ad = isAd();
  if (!ad && v.playbackRate !== session.rate) setRate(v, session.rate);
  const now = performance.now();
  if (v.currentTime !== session.lastT) {
    session.lastT = v.currentTime;
    session.lastMove = now;
    if (!ad && v.currentTime > 0.1) session.started = true;
  }
  if (!ad && session.started && (v.ended || (v.duration && v.currentTime >= v.duration - 0.25))) return endSession(true);
  const stalled = now - session.lastMove > 300;
  sendState(ad || v.paused || stalled || v.readyState < 3 ? 'waiting' : 'playing');
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const v = video();
  switch (msg?.cmd) {
    case 'info':
      sendResponse(trackInfo());
      break;
    case 'subtitles':
      readSubtitles().then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
      return true;
    case 'restart-and-play': {
      if (!v) return sendResponse({ error: 'No video element on this page' });
      if (session) endSession(false);
      const rate = Number(msg.rate) || 1;
      setRate(v, rate);
      v.currentTime = 0;
      session = { rate, id: videoId(), lastT: -1, lastMove: performance.now(), state: null, started: false, timer: setInterval(tick, 100) };
      v.play().then(
        () => sendResponse({ ok: true, ...trackInfo() }),
        (e) => sendResponse({ error: String(e) })
      );
      return true;
    }
    case 'pause':
      if (session) endSession(false);
      v?.pause();
      if (v) setRate(v, 1);
      sendResponse({ ok: true });
      break;
    default:
      return false;
  }
  return false;
});
