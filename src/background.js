// StemShift service worker.
// Clicking the toolbar icon docks the Studio in Chrome's side panel next to the
// tab, bound to that tab. From there it can expand into its own tab. Either way
// the Studio asks here for a tab-capture stream id for the source tab.

const studioUrl = (tabId, view, extra = '') => `studio.html?source=${tabId}&view=${view}${extra}`;

chrome.runtime.onInstalled.addListener(() => {
  // The panel is enabled per tab when the icon is clicked, never globally.
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
});

chrome.action.onClicked.addListener((tab) => {
  // sidePanel.open() must run inside the click's user gesture, so don't await first.
  chrome.sidePanel.setOptions({ tabId: tab.id, path: studioUrl(tab.id, 'panel'), enabled: true });
  chrome.sidePanel.open({ tabId: tab.id }).catch(async () => {
    // Side panel unavailable (old Chrome, unusual window type): fall back to a tab.
    await chrome.tabs.create({ url: chrome.runtime.getURL(studioUrl(tab.id, 'tab')), index: tab.index + 1 });
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'get-stream-id') {
    const targetTabId = Number(msg.sourceTabId);
    // The side panel isn't a tab: leaving consumerTabId out lets any page of
    // this extension (the panel included) consume the stream.
    const opts = sender.tab?.id ? { targetTabId, consumerTabId: sender.tab.id } : { targetTabId };
    chrome.tabCapture.getMediaStreamId(opts, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        sendResponse({ error: chrome.runtime.lastError?.message || 'No stream id returned' });
      } else {
        sendResponse({ streamId });
      }
    });
    return true; // async response
  }
  if (msg?.type === 'expand-to-tab') {
    (async () => {
      const source = await chrome.tabs.get(Number(msg.sourceTabId));
      await chrome.tabs.create({ url: chrome.runtime.getURL(studioUrl(source.id, 'tab', '&restore=1')), index: source.index + 1, windowId: source.windowId });
      // Closes the docked panel for that tab; the next icon click re-enables it.
      await chrome.sidePanel.setOptions({ tabId: source.id, enabled: false });
    })().then(() => sendResponse({ ok: true }), (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  return false;
});
