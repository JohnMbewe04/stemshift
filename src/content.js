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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const v = video();
  switch (msg?.cmd) {
    case 'info':
      sendResponse(trackInfo());
      break;
    case 'restart-and-play': {
      if (!v) return sendResponse({ error: 'No video element on this page' });
      if (endedHook) v.removeEventListener('ended', endedHook);
      endedHook = () => chrome.runtime.sendMessage({ type: 'source-ended' });
      v.addEventListener('ended', endedHook, { once: true });
      v.currentTime = 0;
      v.play().then(
        () => sendResponse({ ok: true, ...trackInfo() }),
        (e) => sendResponse({ error: String(e) })
      );
      return true;
    }
    case 'pause':
      v?.pause();
      sendResponse({ ok: true });
      break;
    default:
      return false;
  }
  return false;
});
