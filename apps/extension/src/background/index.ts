import type { ExtensionMessage, ExtensionMessageResponse } from "../shared/messages";

chrome.runtime.onInstalled.addListener(() => {
  void chrome.storage.local.set({ omnibrowse: { installedAt: new Date().toISOString(), schemaVersion: 1 } });
});

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse: (response: ExtensionMessageResponse) => void) => {
  if (message.type !== "PAGE_GET_SNAPSHOT" && message.type !== "PAGE_GET_STATUS") return false;
  const tabId = sender.tab?.id;
  if (tabId === undefined) {
    sendResponse({ ok: false, error: "This message did not originate from a browser tab." });
    return false;
  }
  void chrome.tabs.sendMessage(tabId, message)
    .then((response: ExtensionMessageResponse) => sendResponse(response))
    .catch((error: unknown) => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : "Unable to communicate with the page."
    }));
  return true;
});
