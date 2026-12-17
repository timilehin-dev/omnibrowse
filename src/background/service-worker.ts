import { RPC_MARK } from "../shared/protocol";
import { describeError } from "../shared/protocol";
import { busRequest, publish } from "../shared/bus";
import { chatStore } from "../lib/db";
import { onBookmarkCreated, onIdleStateChanged, onNavigation } from "../runtime/triggers";
import type { RunStatus } from "../shared/types";
import { breadthRoutes } from "./routes/breadth";
import { fetchDocument } from "./http";
import { enforceSiteGate, invalidatePolicyCache } from "./siteGate";
import { armJob, disarmJob, handleAlarm, recordResult, rearmAll } from "../runtime/scheduler";
import { deletePolicy, listPolicies, setPolicy } from "../runtime/sitePolicy";
import { decideWatch, getWatch, observe, watchesForUrl } from "../runtime/watches";
import {
  activateTab,
  callPage,
  captureScreenshot,
  closeTab,
  createTab,
  getTab,
  listFrames,
  listTabs,
  navigateTab,
  reloadTab
} from "./tabs";

type Params = Record<string, unknown>;
type Handler = (params: Params) => Promise<unknown>;

function num(params: Params, key: string): number | undefined {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(params: Params, key: string, fallback = ""): string {
  const value = params[key];
  return typeof value === "string" ? value : fallback;
}

async function ensureHost(): Promise<boolean> {
  const existing = await chrome.offscreen.hasDocument();
  if (existing) return false;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: "Runs the agent loop and scheduler so tasks survive the side panel closing."
  });
  return true;
}

async function startPromptRun(text: string, source: "omnibox" | "trigger"): Promise<void> {
  await ensureHost();
  const now = Date.now();
  const chatId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `c${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  await chatStore.save({
    id: chatId,
    title: `${source === "omnibox" ? "Omnibox" : "Trigger"} · ${text.slice(0, 42)}`,
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    messageCount: 0,
    model: ""
  });
  await publish(busRequest({ kind: "run.start", chatId, text, source }));
}

const routes: Record<string, Handler> = {
  "http.fetch": async (params) => fetchDocument(params),

  "tabs.list": async () => ({ tabs: await listTabs() }),

  "tabs.create": async (params) => ({
    tab: await createTab(typeof params.url === "string" ? params.url : undefined, params.active !== false)
  }),

  "tabs.close": async (params) => {
    const tabId = num(params, "tabId");
    if (tabId === undefined) throw new Error("tabId is required.");
    return closeTab(tabId);
  },

  "tabs.activate": async (params) => {
    const tabId = num(params, "tabId");
    if (tabId === undefined) throw new Error("tabId is required.");
    return { tab: await activateTab(tabId) };
  },

  "tabs.reload": async (params) => ({ tab: await reloadTab(num(params, "tabId")) }),

  "tabs.navigate": async (params) => {
    const url = str(params, "url");
    if (!url) throw new Error("url is required.");
    return { tab: await navigateTab(url, num(params, "tabId")) };
  },

  "page.op": async (params) => {
    const op = str(params, "op");
    if (!op) throw new Error("op is required.");
    const frameId = num(params, "frameId") ?? 0;
    const payload = (params.payload as Record<string, unknown>) ?? {};
    return { result: await callPage(num(params, "tabId"), frameId, op, payload) };
  },

  "page.frames": async (params) => {
    const tab = await getTab(num(params, "tabId"));
    if (typeof tab.id !== "number") throw new Error("Target tab has no id.");
    return { frames: await listFrames(tab.id) };
  },

  "page.screenshot": async (params) => captureScreenshot(num(params, "tabId")),

  "page.info": async (params) => {
    const tab = await getTab(num(params, "tabId"));
    return {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      status: tab.status,
      active: tab.active,
      windowId: tab.windowId
    };
  },

  "runtime.health": async () => ({
    ok: true,
    version: chrome.runtime.getManifest().version,
    at: Date.now()
  }),

  "host.ensure": async () => ({ created: await ensureHost() }),

  "job.arm": async (params) => armJob(String(params.jobId ?? "")),

  "job.disarm": async (params) => {
    await disarmJob(String(params.jobId ?? ""));
    return { ok: true };
  },

  "job.rearm": async () => {
    await rearmAll();
    return { ok: true };
  },

  "notify.show": async (params) => {
    await chrome.notifications.create({
      type: "basic",
      iconUrl: "icon-128.png",
      title: String(params.title ?? "OmniBrowse"),
      message: String(params.message ?? "")
    });
    return { ok: true };
  },

  "job.recordResult": async (params) => {
    const status = String(params.status ?? "done") as RunStatus;
    await recordResult(str(params, "jobId"), status);
    return { ok: true };
  },

  "tabs.url": async (params) => {
    const tabId = num(params, "tabId");
    if (tabId === undefined) throw new Error("tabId is required.");
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url ?? "", title: tab.title ?? "" };
  },

  "site.policy.list": async () => ({ policies: await listPolicies() }),

  "site.policy.set": async (params) => {
    const host = str(params, "host");
    const policy = str(params, "policy");
    if (!host) throw new Error("host is required, e.g. github.com.");
    if (!["allow", "ask", "block"].includes(policy)) throw new Error("policy must be allow, ask or block.");
    const row = await setPolicy(host, policy as "allow" | "ask" | "block");
    invalidatePolicyCache();
    return { policy: row };
  },

  "site.policy.delete": async (params) => {
    await deletePolicy(str(params, "host"));
    invalidatePolicyCache();
    return { ok: true };
  },

  "host.close": async () => {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    return { closed: true };
  },

  "watch.sync": async (params) => {
    const url = str(params, "url");
    return { watches: await watchesForUrl(url) };
  },

  "watch.observe": async (params) => {
    const watchId = str(params, "watchId");
    const url = str(params, "url");
    const observed = str(params, "observed");
    const watch = await getWatch(watchId);
    if (!watch) return { action: "skip", started: false, reason: "unknown-watch" };

    // Only boot the offscreen host when this observation is actually about to
    // fire: a mutation burst on an unchanged value must not create a host. A
    // freshly created host needs a moment to register its listener before the
    // run.start request is published (same wait the scheduler uses).
    if (decideWatch(watch, url, observed, Date.now()).action === "fire") {
      const created = await ensureHost();
      if (created) await new Promise((resolve) => setTimeout(resolve, 300));
    }

    const result = await observe(watch, url, observed);
    return { action: result.action, started: result.started };
  }
};

Object.assign(routes, breadthRoutes);

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (response: unknown) => void) => {
  if (typeof message !== "object" || message === null) return false;
  const envelope = message as { [RPC_MARK]?: boolean; method?: string; params?: Params };
  if (envelope[RPC_MARK] !== true) return false;

  const method = envelope.method ?? "";
  const handler = routes[method];
  if (!handler) {
    sendResponse({ ok: false, error: `Unknown method: ${method}` });
    return false;
  }

  const params: Params = envelope.params ?? {};
  void (async () => {
    try {
      // Applied before any capability runs, so a blocked host never sees traffic.
      await enforceSiteGate(method, params);
      const data = await handler(params);
      sendResponse({ ok: true, data });
    } catch (error) {
      sendResponse({ ok: false, error: describeError(error) });
    }
  })();

  return true;
});

async function configureSidePanel(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    /* Chrome < 116 */
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void configureSidePanel();
  void rearmAll().catch(() => undefined);
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "omnibrowse-ask",
      title: "Ask OmniBrowse about this page",
      contexts: ["page", "selection"]
    });
  });
});

chrome.runtime.onStartup.addListener(() => {
  void configureSidePanel();
  void rearmAll().catch(() => undefined);
  // A browser restart killed the offscreen host and any run it was driving.
  // Boot it again so startHost can resume every run left "running" from its
  // checkpoint - exactly once, since a settled run is no longer running.
  void ensureHost().catch(() => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void handleAlarm(alarm).catch(() => undefined);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "omnibrowse-ask") return;
  const payload = {
    url: info.pageUrl ?? tab?.url ?? "",
    selection: info.selectionText ?? "",
    at: Date.now()
  };
  void chrome.storage.session.set({ pendingContext: payload }).then(() => {
    if (typeof tab?.windowId === "number") {
      void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => undefined);
    }
  });
});

/* Keyboard commands: open the sidebar, optionally queuing a fresh task. */
chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (typeof tab?.id === "number") await chrome.sidePanel.open({ tabId: tab.id }).catch(() => undefined);
    if (command === "new-task") await chrome.storage.session.set({ pendingNewTask: Date.now() });
  })();
});

/* Omnibox: `ob <task>` starts a normal run with its own chat. */
chrome.omnibox.onInputChanged.addListener((text, suggest) => {
  const query = text.trim() || "task";
  suggest([
    { content: `Ask OmniBrowse: ${query}`, description: "Start a browser-agent run" },
    { content: `Find in my history: ${query}`, description: "Search local browsing history" }
  ]);
});

chrome.omnibox.onInputEntered.addListener((text) => {
  const raw = text.trim();
  if (!raw) return;
  const prompt = raw.startsWith("Find in my history:")
    ? `Search my browser history for "${raw.slice("Find in my history:".length).trim()}" and report the matches.`
    : raw.replace(/^Ask OmniBrowse:\s*/i, "");
  void startPromptRun(prompt, "omnibox").catch((error) => console.warn("[sw] omnibox run failed", error));
});

/* Event triggers use the same run path as schedules and tasks. */
chrome.webNavigation.onCompleted.addListener((details) => {
  void onNavigation(details).catch(() => undefined);
});
chrome.bookmarks.onCreated.addListener((bookmarkId, bookmark) => {
  void onBookmarkCreated(bookmarkId, bookmark).catch(() => undefined);
});
chrome.idle.onStateChanged.addListener((state) => {
  void onIdleStateChanged(state).catch(() => undefined);
});
chrome.idle.setDetectionInterval(60);

void configureSidePanel();
