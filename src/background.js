// StemShift service worker.
// Clicking the toolbar icon on a tab opens the Studio bound to that tab.
// The Studio then asks for a tab-capture stream id for the source tab.

chrome.action.onClicked.addListener(async (tab) => {
  const url = chrome.runtime.getURL(`studio.html?source=${tab.id}`);
  await chrome.tabs.create({ url, index: tab.index + 1 });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'get-stream-id') {
    const targetTabId = Number(msg.sourceTabId);
    chrome.tabCapture.getMediaStreamId(
      { targetTabId, consumerTabId: sender.tab?.id },
      (streamId) => {
        if (chrome.runtime.lastError || !streamId) {
          sendResponse({ error: chrome.runtime.lastError?.message || 'No stream id returned' });
        } else {
          sendResponse({ streamId });
        }
      }
    );
    return true; // async response
  }
  return false;
});
