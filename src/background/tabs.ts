import type { TabInfo } from "../shared/types";
import { isScriptableUrl, normalizeUrl } from "../lib/url";

const BRIDGE_FILE = "content.js";
const BRIDGE_TIMEOUT_MS = 30_000;

export async function getTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === "number") {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      throw new Error(`Tab ${tabId} no longer exists. Call tab_list to see open tabs.`);
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active) return active;
  const [any] = await chrome.tabs.query({ active: true });
  if (any) return any;
  throw new Error("No active tab found. Open a page first or pass an explicit tabId.");
}

function toInfo(tab: chrome.tabs.Tab): TabInfo {
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId,
    title: tab.title ?? "",
    url: tab.url ?? "",
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    status: tab.status ?? "unknown",
    audible: Boolean(tab.audible),
    discarded: Boolean(tab.discarded),
    index: tab.index
  };
}

export async function listTabs(): Promise<TabInfo[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .map(toInfo)
    .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
    .map((tab) => ({ ...tab, url: tab.url.slice(0, 300) }));
}

export async function createTab(url: string | undefined, active = true): Promise<TabInfo> {
  // The offscreen host opens an attachment as a same-extension blob URL. It is
  // already local and cannot address another origin, so it bypasses normalizeUrl.
  const internal = url?.startsWith(`blob:chrome-extension://${chrome.runtime.id}/`) === true;
  const target = url ? (internal ? url : normalizeUrl(url)) : undefined;
  const tab = await chrome.tabs.create({ url: target, active });
  return toInfo(tab);
}

export async function closeTab(tabId: number): Promise<{ closed: number }> {
  await chrome.tabs.remove(tabId);
  return { closed: tabId };
}

export async function activateTab(tabId: number): Promise<TabInfo> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (!tab) throw new Error(`Tab ${tabId} could not be activated.`);
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  return toInfo(tab);
}

export async function reloadTab(tabId?: number): Promise<TabInfo> {
  const tab = await getTab(tabId);
  if (typeof tab.id !== "number") throw new Error("Target tab has no id.");
  await chrome.tabs.reload(tab.id);
  return toInfo(tab);
}

export async function navigateTab(url: string, tabId?: number): Promise<TabInfo> {
  // Same exception as createTab: our own attachment blob is local, so a page
  // fragment (for PDF #page=N) must not be rejected by normalizeUrl.
  const internal = url.startsWith(`blob:chrome-extension://${chrome.runtime.id}/`);
  const target = internal ? url : normalizeUrl(url);
  if (typeof tabId === "number") {
    const updated = await chrome.tabs.update(tabId, { url: target });
    if (!updated) throw new Error(`Tab ${tabId} could not be navigated.`);
    return toInfo(updated);
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id !== undefined) {
    const updated = await chrome.tabs.update(active.id, { url: target });
    if (updated) return toInfo(updated);
  }
  return createTab(target, true);
}

async function sendToFrame<T>(tabId: number, frameId: number, message: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`The page did not respond within ${BRIDGE_TIMEOUT_MS / 1000}s. It may be busy, frozen, or showing a modal dialog.`));
    }, BRIDGE_TIMEOUT_MS);

    chrome.tabs.sendMessage(tabId, message, { frameId }, (response: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message ?? "The page did not accept the message."));
        return;
      }
      resolve(response as T);
    });
  });
}

function isMissingReceiver(message: string): boolean {
  return /could not establish connection|receiving end does not exist|message port closed|extension context invalidated/i.test(
    message
  );
}

async function injectBridge(tabId: number, frameId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: [BRIDGE_FILE]
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cannot access|extensions gallery|chrome:\/\//i.test(message)) {
      throw new Error(
        `Chrome blocks scripting on this page (${message}). chrome:// pages, the Web Store, PDF viewers and other extensions' pages cannot be automated.`
      );
    }
    if (/frame was removed|no frame/i.test(message)) {
      throw new Error(
        "That frame no longer exists — the page navigated or the iframe was replaced. Call page_frames and take a fresh snapshot."
      );
    }
    throw new Error(`Could not attach to the page (${message}). Reload the tab and try again.`);
  }
}

function decorateError(message: string, tab: chrome.tabs.Tab): string {
  if (/the frame was removed|no frame with id/i.test(message)) {
    return "The page navigated while the action was running. Wait for it to finish loading, then call page_snapshot.";
  }
  if (/no tab with id/i.test(message)) {
    return "That tab was closed. Call tab_list to see what is still open.";
  }
  if (/cannot access|extensions gallery/i.test(message)) {
    return `Chrome blocks automation on ${tab.url ?? "this page"}. chrome:// pages, the Web Store and other extensions cannot be scripted.`;
  }
  if (/did not respond within/i.test(message)) {
    return `${message} The tab may be showing a modal dialog, or the renderer is busy.`;
  }
  return message;
}

export async function callPage(
  tabId: number | undefined,
  frameId: number,
  op: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  const tab = await getTab(tabId);
  if (typeof tab.id !== "number") throw new Error("Target tab has no id.");
  if (!isScriptableUrl(tab.url)) {
    throw new Error(`Cannot script ${tab.url ?? "this page"} — chrome:// pages, the Web Store and extension pages are off limits.`);
  }

  const message = { __omnibrowse_bridge_v1: true, op, payload };
  const call = () => sendToFrame<{ ok: boolean; data?: unknown; error?: string }>(tab.id as number, frameId, message);

  let response: { ok: boolean; data?: unknown; error?: string } | undefined;
  try {
    response = await call();
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!isMissingReceiver(text)) throw new Error(decorateError(text, tab));
    // The content script is not in this frame yet: inject once and retry.
    await injectBridge(tab.id, frameId);
    try {
      response = await call();
    } catch (retryError) {
      const retryText = retryError instanceof Error ? retryError.message : String(retryError);
      throw new Error(decorateError(retryText, tab));
    }
  }

  if (!response) throw new Error("The page returned no response. It may have navigated mid-action.");
  if (!response.ok) throw new Error(response.error ?? "The page action failed.");
  return response.data;
}

export async function listFrames(tabId: number): Promise<Array<{ frameId: number; url: string; parentFrameId: number }>> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  return (frames ?? []).map((frame) => ({
    frameId: frame.frameId,
    url: frame.url.slice(0, 300),
    parentFrameId: frame.parentFrameId
  }));
}

export async function captureScreenshot(tabId?: number): Promise<{ dataUrl: string; tabId: number }> {
  const tab = await getTab(tabId);
  if (typeof tab.id !== "number") throw new Error("Target tab has no id.");
  if (!tab.active) {
    throw new Error(
      `Tab ${tab.id} is not the active tab in its window, so Chrome cannot capture it. Activate it with tab_activate first.`
    );
  }
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  return { dataUrl, tabId: tab.id };
}
