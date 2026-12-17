import { db } from "../lib/db";
import { hostOf } from "../lib/url";
import type { SitePolicy } from "../shared/types";

/**
 * Methods that touch a specific origin. Anything outside this set (history,
 * bookmarks, notifications, job state) is browser-global and not site-gated.
 */
const SITE_BOUND = new Set([
  "page.op",
  "page.frames",
  "page.screenshot",
  "page.info",
  "tabs.navigate",
  "tabs.reload",
  "tabs.create",
  "tabs.close",
  "tabs.activate",
  "cdp.click",
  "cdp.type",
  "cdp.key",
  "cdp.upload",
  "cdp.eval",
  "cdp.screenshot",
  "cdp.pdf",
  "cdp.ax",
  "cdp.network",
  "cdp.emulate",
  "cdp.reset",
  "cookie.list",
  "cookie.set",
  "cookie.remove",
  "storage.site",
  "site.clear",
  "page.mhtml",
  "downloads.start",
  "http.fetch"
]);

let cache: { rows: SitePolicy[]; at: number } | null = null;
const CACHE_TTL_MS = 3000;

async function policyMap(): Promise<Map<string, SitePolicy["policy"]>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return new Map(cache.rows.map((row) => [row.host, row.policy]));
  }
  const rows = await db.all<SitePolicy>("sites");
  cache = { rows, at: Date.now() };
  return new Map(rows.map((row) => [row.host, row.policy]));
}

export function invalidatePolicyCache(): void {
  cache = null;
}

async function hostFor(method: string, params: Record<string, unknown>): Promise<string> {
  const url = params.url;
  if (typeof url === "string" && url.trim()) {
    try {
      return hostOf(url);
    } catch {
      return "";
    }
  }

  const tabId = params.tabId;
  if (typeof tabId === "number") {
    try {
      const tab = await chrome.tabs.get(tabId);
      return hostOf(tab.url ?? "");
    } catch {
      return "";
    }
  }

  // Site-bound methods without an explicit target act on the active tab.
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return hostOf(tab?.url ?? "");
  } catch {
    return "";
  }
}

/**
 * Last line of defence, enforced in the service worker before any capability
 * runs. `block` refuses outright; `ask` is applied by the agent loop, which can
 * route through the approval flow.
 */
export async function enforceSiteGate(method: string, params: Record<string, unknown>): Promise<void> {
  if (!SITE_BOUND.has(method)) return;
  const host = await hostFor(method, params);
  if (!host) return;
  const map = await policyMap();
  if (map.get(host) === "block") {
    throw new Error(
      `Site policy blocks automation on ${host}. Nothing was sent to the page. Change it with the site_policy tool or in Settings.`
    );
  }
}
