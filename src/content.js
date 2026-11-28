// Content script on YouTube / YouTube Music: lets the Studio read the
// track title and drive the player (restart, pause) while capturing.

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

let endedHook = null;
let stallHooks = null;

// Tell the studio when playback stalls (buffering) so it doesn't record the gap.
function watchStalls(v) {
  if (stallHooks) for (const [ev, fn] of stallHooks) v.removeEventListener(ev, fn);
  const send = (state) => () => chrome.runtime.sendMessage({ type: 'source-state', state }).catch(() => {});
  stallHooks = [['waiting', send('waiting')], ['playing', send('playing')], ['pause', send('waiting')]];
  for (const [ev, fn] of stallHooks) v.addEventListener(ev, fn);
}
let rateHook = null;

// Fast capture: play faster with pitch correction off, so the audio is a clean
// resampled copy that the studio slows back down exactly.
function setRate(v, rate) {
  if (rateHook) v.removeEventListener('ratechange', rateHook);
  rateHook = null;
  v.preservesPitch = rate === 1;
  v.playbackRate = rate;
  if (rate !== 1) {
    rateHook = () => { if (v.playbackRate !== rate) v.playbackRate = rate; v.preservesPitch = false; };
    v.addEventListener('ratechange', rateHook);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const v = video();
  switch (msg?.cmd) {
    case 'info':
      sendResponse(trackInfo());
      break;
    case 'restart-and-play': {
      if (!v) return sendResponse({ error: 'No video element on this page' });
      if (endedHook) v.removeEventListener('ended', endedHook);
      endedHook = () => { setRate(v, 1); if (stallHooks) { for (const [ev, fn] of stallHooks) v.removeEventListener(ev, fn); stallHooks = null; } chrome.runtime.sendMessage({ type: 'source-ended' }); };
      v.addEventListener('ended', endedHook, { once: true });
      setRate(v, Number(msg.rate) || 1);
      watchStalls(v);
      v.currentTime = 0;
      v.play().then(
        () => sendResponse({ ok: true, ...trackInfo() }),
        (e) => sendResponse({ error: String(e) })
      );
      return true;
    }
    case 'pause':
      if (v && stallHooks) { for (const [ev, fn] of stallHooks) v.removeEventListener(ev, fn); stallHooks = null; }
      v?.pause();
      if (v) setRate(v, 1);
      sendResponse({ ok: true });
      break;
    default:
      return false;
  }
  return false;
});
