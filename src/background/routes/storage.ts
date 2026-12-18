// Site storage, clipboard, site-data clearing and request blocking.

import { num, reqStr, short, str, strList, tabIdOf, textOf, type RouteHandler } from "./params";

/* ------------------------------------------------------------------ */
/* Injected helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Runs inside the page. Must stay self-contained: executeScript serialises this
 * function, so it cannot reference anything from this module.
 */
function readSiteStorage(area: string, action: string, key: string, value: string): unknown {
  const store = area === "session" ? window.sessionStorage : window.localStorage;

  if (action === "clear") {
    const before = store.length;
    store.clear();
    return { cleared: true, removedKeys: before, length: store.length };
  }

  if (action === "set") {
    store.setItem(key, value);
    return { key, value, length: store.length, verified: store.getItem(key) === value };
  }

  if (key) {
    return { key, value: store.getItem(key) };
  }

  const entries: Record<string, string> = {};
  let truncated = false;
  for (let index = 0; index < store.length; index += 1) {
    if (Object.keys(entries).length >= 100) {
      truncated = true;
      break;
    }
    const entryKey = store.key(index);
    if (entryKey === null) continue;
    entries[entryKey] = (store.getItem(entryKey) ?? "").slice(0, 500);
  }
  return { length: store.length, entries, truncated };
}

export const storageRoutes: Record<string, RouteHandler> = {
  "storage.site": async (params) => {
    const tabId = await tabIdOf(params);
    const area = (str(params, "area") ?? "local").toLowerCase();
    if (area !== "local" && area !== "session") throw new Error('"area" must be "local" or "session".');

    const action = (str(params, "action") ?? "get").toLowerCase();
    if (action !== "get" && action !== "set" && action !== "clear") {
      throw new Error('"action" must be "get", "set" or "clear".');
    }

    const key = str(params, "key") ?? "";
    const value = str(params, "value") ?? "";
    if (action === "set" && !key) throw new Error('"key" is required when action is "set".');

    let results: chrome.scripting.InjectionResult<unknown>[];
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: readSiteStorage,
        args: [area, action, key, value]
      });
    } catch (error) {
      const raw = textOf(error);
      if (/cannot access|extensions gallery|chrome:\/\//i.test(raw)) {
        throw new Error(`Chrome blocks scripting on this page (${raw}). chrome:// pages, the Web Store and PDF viewers have no site storage to read.`);
      }
      if (/no tab with id|frame was removed/i.test(raw)) {
        throw new Error("That tab or frame went away before the storage call ran. Reload the tab and try again.");
      }
      throw new Error(`Could not reach the page's ${area}Storage (${raw}). Reload the tab and retry.`);
    }

    const result = results[0]?.result;
    if (result === undefined || result === null) {
      throw new Error(
        `The page returned no ${area}Storage data. Opaque origins (sandboxed frames, data: URLs) have no storage, and Chrome blocks it on chrome:// pages.`
      );
    }

    return { tabId, area, action, key: key || null, result };
  },

  "clipboard.write": async (params) => {
    const text = str(params, "text");
    if (text === undefined) throw new Error('"text" must be a string.');

    const clipboard = (globalThis as unknown as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } })
      .navigator?.clipboard;

    if (!clipboard || typeof clipboard.writeText !== "function") {
      throw new Error(
        "Clipboard writing is not available in this extension's service worker, and no clipboard offscreen document is running. Ask the user to copy the text manually, or use page_eval on a focused page to write it."
      );
    }

    try {
      await clipboard.writeText(text);
    } catch (error) {
      throw new Error(
        `Chrome refused the clipboard write (${textOf(error)}). The document must be focused; clipboard access also requires the clipboardWrite permission.`
      );
    }

    return { written: text.length };
  },
  "site.clear": async (params) => {
    const raw = reqStr(params, "origin");
    let origin: string;
    try {
      origin = new URL(raw.trim()).origin;
    } catch {
      throw new Error(`"origin" must be an absolute URL or origin such as https://example.com (received "${raw}").`);
    }
    if (!/^https?:/.test(origin)) {
      throw new Error(`Only http(s) origins have clearable site data (received ${origin}).`);
    }

    try {
      await chrome.browsingData.remove(
        { origins: [origin] },
        {
          cookies: true,
          localStorage: true,
          indexedDB: true,
          cacheStorage: true,
          serviceWorkers: true,
          fileSystems: true,
          cache: true
        }
      );
    } catch (error) {
      throw new Error(`Could not clear site data for ${origin} (${textOf(error)}).`);
    }

    return { origin, cleared: ["cookies", "localStorage", "indexedDB", "cacheStorage", "serviceWorkers", "fileSystems", "cache"] };
  },
  "net.block": async (params) => {
    const urlPattern = reqStr(params, "urlPattern").trim();
    const action = (str(params, "action") ?? "block").toLowerCase();
    if (action !== "block" && action !== "allow") throw new Error('"action" must be "block" or "allow".');

    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const removeRuleIds = existing.filter((rule) => rule.condition?.urlFilter === urlPattern).map((rule) => rule.id);

    if (action === "allow") {
      if (removeRuleIds.length === 0) {
        return { urlPattern, action, removed: 0, note: "Nothing was blocking that pattern." };
      }
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds });
      return { urlPattern, action, removed: removeRuleIds.length };
    }

    const used = new Set(existing.map((rule) => rule.id));
    let ruleId = 1;
    while (used.has(ruleId)) ruleId += 1;

    const dnr = chrome.declarativeNetRequest;
    const rule: chrome.declarativeNetRequest.Rule = {
      id: ruleId,
      priority: 1,
      action: { type: dnr.RuleActionType.BLOCK },
      condition: {
        urlFilter: urlPattern,
        resourceTypes: [
          dnr.ResourceType.MAIN_FRAME,
          dnr.ResourceType.SUB_FRAME,
          dnr.ResourceType.STYLESHEET,
          dnr.ResourceType.SCRIPT,
          dnr.ResourceType.IMAGE,
          dnr.ResourceType.FONT,
          dnr.ResourceType.OBJECT,
          dnr.ResourceType.XMLHTTPREQUEST,
          dnr.ResourceType.PING,
          dnr.ResourceType.MEDIA,
          dnr.ResourceType.WEBSOCKET,
          dnr.ResourceType.OTHER
        ]
      }
    };

    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: [rule] });
    } catch (error) {
      throw new Error(
        `Chrome rejected the rule for "${urlPattern}" (${textOf(error)}). urlFilter uses Chrome's filter syntax: "||example.com^" blocks a domain, "*/ads/*" matches a path.`
      );
    }

    return { urlPattern, action, ruleId, replaced: removeRuleIds.length };
  },
};
