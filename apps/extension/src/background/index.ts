import type {
  BrowserRequest,
  BrowserResponse,
  ContentRequest,
  ContentResponse,
  PageSnapshot,
  TabSummary
} from "../shared/messages";

chrome.runtime.onInstalled.addListener(() => {
  void chrome.storage.local.set({
    omnibrowse: { installedAt: new Date().toISOString(), schemaVersion: 2 }
  });
});

function toTabSummary(tab: chrome.tabs.Tab): TabSummary | null {
  if (tab.id === undefined || tab.windowId === undefined) return null;
  return {
    id: tab.id,
    title: tab.title ?? "Untitled tab",
    url: tab.url ?? "",
    active: tab.active,
    windowId: tab.windowId,
    ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {})
  };
}

async function getSnapshot(tabId: number): Promise<PageSnapshot> {
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "CONTENT_GET_SNAPSHOT"
  } satisfies ContentRequest) as ContentResponse;
  if (!response?.ok || !("snapshot" in response)) {
    throw new Error(response && "error" in response ? response.error : "The page did not return a snapshot.");
  }
  return response.snapshot;
}

async function handleRequest(request: BrowserRequest): Promise<BrowserResponse> {
  try {
    switch (request.type) {
      case "BROWSER_GET_TABS": {
        const tabs = await chrome.tabs.query({});
        return { ok: true, data: tabs.map(toTabSummary).filter((tab): tab is TabSummary => tab !== null) };
      }
      case "BROWSER_GET_ACTIVE_TAB": {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const summary = tab ? toTabSummary(tab) : null;
        if (!summary) throw new Error("No active browser tab was found.");
        return { ok: true, data: summary };
      }
      case "BROWSER_NAVIGATE": {
        const url = new URL(request.url.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          throw new Error("Only HTTP and HTTPS navigation is supported.");
        }
        let tabId = request.tabId;
        if (tabId === undefined) {
          const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          tabId = active?.id;
        }
        if (tabId === undefined) throw new Error("No target tab is available.");
        const tab = await chrome.tabs.update(tabId, { url: url.toString() });
        const summary = toTabSummary(tab);
        if (!summary) throw new Error("Chrome did not return the navigated tab.");
        return { ok: true, data: summary };
      }
      case "BROWSER_ACTIVATE_TAB": {
        const tab = await chrome.tabs.update(request.tabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        const summary = toTabSummary(tab);
        if (!summary) throw new Error("Chrome did not return the selected tab.");
        return { ok: true, data: summary };
      }
      case "BROWSER_CLOSE_TAB":
        await chrome.tabs.remove(request.tabId);
        return { ok: true, data: { executed: true } };
      case "BROWSER_GET_SNAPSHOT":
        return { ok: true, data: await getSnapshot(request.tabId) };
      case "BROWSER_EXECUTE_PAGE_ACTION": {
        const response = await chrome.tabs.sendMessage(request.tabId, {
          type: "CONTENT_EXECUTE_ACTION",
          action: request.action
        } satisfies ContentRequest) as ContentResponse;
        if (!response?.ok) {
          throw new Error(response && "error" in response ? response.error : "The page action failed.");
        }
        return { ok: true, data: { executed: true } };
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "An unexpected browser operation error occurred."
    };
  }
}

chrome.runtime.onMessage.addListener(
  (message: BrowserRequest, sender, sendResponse: (response: BrowserResponse) => void) => {
    // Requests from the popup/extension UI have no sender.tab. Page messages are
    // handled by the content script and are not routed through this listener.
    if (!message || typeof message.type !== "string" || !message.type.startsWith("BROWSER_")) return false;
    void handleRequest(message).then(sendResponse);
    return true;
  }
);
