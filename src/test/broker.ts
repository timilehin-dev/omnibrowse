import assert from "node:assert/strict";

/**
 * Pins the service-worker RPC broker layer — the argument-shaping and guards in
 * `routes/breadth.ts` and `tabs.ts` — without a real Chrome. Both modules read
 * the `chrome` global only at call time, so a mutable fake on `globalThis`
 * drives them the same way the cdp.ts suite drives its guard.
 */

import { breadthRoutes } from "../background/routes/breadth";
import { getTab, listTabs, createTab, callPage, captureScreenshot } from "../background/tabs";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

type Tab = {
  id?: number;
  windowId: number;
  title?: string;
  url?: string;
  active?: boolean;
  pinned?: boolean;
  status?: string;
  index?: number;
};

const previousChrome = (globalThis as Record<string, unknown>).chrome;

function installChrome(config: {
  cookies?: Array<Record<string, unknown>>;
  cookieSetResult?: unknown;
  readingList?: unknown;
  pageCaptureBlob?: { size: number; type: string };
  tab?: Tab;
  activeInWindow?: Tab[];
  anyActive?: Tab[];
  allTabs?: Tab[];
  onSendMessage?: (tabId: number, message: unknown, options: unknown, respond: (value: unknown) => void) => void;
  onExecuteScript?: () => void;
}): void {
  const chrome = {
    tabs: {
      get: async (id: number) => {
        if (id === 404) throw new Error("No tab with id");
        return config.tab ?? ({ id, windowId: 1, url: "https://example.com/", active: true, status: "complete", index: 0 });
      },
      query: async (info: Record<string, unknown>) => {
        if (info.active && info.lastFocusedWindow) return config.activeInWindow ?? [];
        if (info.active) return config.anyActive ?? [];
        return config.allTabs ?? [];
      },
      create: async (details: Record<string, unknown>) => ({ id: 1, windowId: 1, url: details.url, active: true, status: "loading", index: 0 }),
      update: async (id: number, details: Record<string, unknown>) => ({ id, windowId: 1, url: details.url, active: true, status: "loading", index: 0 }),
      remove: async () => undefined,
      reload: async () => undefined,
      captureVisibleTab: async () => "data:image/png;base64,x",
      sendMessage: (tabId: number, message: unknown, options: unknown, respond: (value: unknown) => void) => {
        config.onSendMessage?.(tabId, message, options, respond);
      }
    },
    cookies: {
      getAll: async () => config.cookies ?? [],
      set: async () => config.cookieSetResult,
      remove: async () => config.cookies?.[0]
    },
    windows: {
      update: async () => undefined
    },
    scripting: {
      executeScript: async () => {
        config.onExecuteScript?.();
      }
    },
    webNavigation: {
      getAllFrames: async () => []
    },
    runtime: {
      lastError: undefined
    },
    readingList: config.readingList,
    pageCapture: {
      saveAsMHTML: async () => config.pageCaptureBlob
    }
  };
  (globalThis as Record<string, unknown>).chrome = chrome;
}

function restoreChrome(): void {
  if (previousChrome === undefined) delete (globalThis as Record<string, unknown>).chrome;
  else (globalThis as Record<string, unknown>).chrome = previousChrome;
}

console.log("\ncookie routes");

await check("cookie.list normalises the URL, sorts and summarises", async () => {
  installChrome({
    cookies: [
      // One domain, two names: name order holds across every locale.
      { name: "beta", value: "2", domain: "example.com", path: "/", secure: false, httpOnly: true, sameSite: "lax", session: false, expirationDate: null, hostOnly: false },
      { name: "alpha", value: "1", domain: "example.com", path: "/app", secure: true, httpOnly: false, sameSite: "strict", session: true, expirationDate: 123, hostOnly: true }
    ]
  });
  try {
    const result = (await breadthRoutes["cookie.list"]({ url: "https://example.com/page?x=1" })) as {
      url: string;
      count: number;
      cookies: Array<Record<string, unknown>>;
    };
    assert.equal(result.url, "https://example.com/page?x=1");
    assert.equal(result.count, 2);
    // Sorted by name within the shared domain: alpha before beta.
    assert.deepEqual(result.cookies.map((row) => row.name), ["alpha", "beta"]);
    assert.equal(result.cookies[0].session, true);
  } finally {
    restoreChrome();
  }
});

await check("cookie.set shapes optional flags, sameSite and ms->s expiry", async () => {
  installChrome({
    cookieSetResult: { name: "s", value: "v", domain: ".example.com", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction", session: false, expirationDate: 2_000_000, hostOnly: false }
  });
  try {
    const result = (await breadthRoutes["cookie.set"]({
      url: "https://example.com/",
      name: "s",
      value: "v",
      sameSite: "none",
      secure: true,
      httpOnly: true,
      expirationDate: 2_000_000_000 // milliseconds -> seconds
    })) as { cookie: Record<string, unknown> };
    assert.equal(result.cookie.name, "s");
    assert.equal(result.cookie.sameSite, "no_restriction", "sameSite 'none' must map to no_restriction");
    assert.equal(result.cookie.expirationDate, 2_000_000, "a ms value is converted to seconds");
  } finally {
    restoreChrome();
  }
});

await check("cookie.set reports the actionable error when Chrome stores nothing", async () => {
  installChrome({ cookieSetResult: null });
  try {
    await assert.rejects(
      breadthRoutes["cookie.set"]({ url: "https://example.com/", name: "s", value: "v" }),
      /Chrome refused to store "s"/
    );
  } finally {
    restoreChrome();
  }
});

console.log("\nreading-list guard");

await check("readingList.list throws the fallback message when the API is absent", async () => {
  installChrome({ readingList: undefined });
  try {
    await assert.rejects(breadthRoutes["readingList.list"](), /does not expose chrome\.readingList/);
  } finally {
    restoreChrome();
  }
});

await check("readingList.list returns entries when the API is present", async () => {
  installChrome({
    readingList: {
      query: async () => [{ url: "https://example.com/a", title: "A", hasBeenRead: true }]
    }
  });
  try {
    const result = (await breadthRoutes["readingList.list"]()) as { count: number };
    assert.equal(result.count, 1);
  } finally {
    restoreChrome();
  }
});

console.log("\nMHTML capture");

await check("page.mhtml reports size from the captured blob", async () => {
  installChrome({
    pageCaptureBlob: { size: 2048, type: "multipart/related" },
    tab: { id: 5, windowId: 1, url: "https://example.com/", active: true, status: "complete", index: 0 }
  });
  try {
    const result = (await breadthRoutes["page.mhtml"]({ tabId: 5 })) as { tabId: number; bytes: number; kb: number };
    assert.equal(result.tabId, 5);
    assert.equal(result.bytes, 2048);
    assert.equal(result.kb, 2);
  } finally {
    restoreChrome();
  }
});

console.log("\ntab helpers");

await check("getTab prefers an explicit id, else the active tab, else any tab", async () => {
  installChrome({
    tab: { id: 5, windowId: 1, url: "https://example.com/", active: true, status: "complete", index: 0 },
    activeInWindow: [{ id: 6, windowId: 1, url: "https://active.com/", active: true, status: "complete", index: 0 }],
    anyActive: [{ id: 9, windowId: 2, url: "https://any.com/", active: true, status: "complete", index: 0 }]
  });
  try {
    const explicit = await getTab(5);
    assert.equal(explicit.id, 5, "explicit id wins");

    const active = await getTab();
    assert.equal(active.id, 6, "falls back to the active tab in the focused window");
  } finally {
    restoreChrome();
  }
});

await check("getTab falls back to any active tab when the focused window has none", async () => {
  installChrome({ activeInWindow: [], anyActive: [{ id: 9, windowId: 2, url: "https://any.com/", active: true, status: "complete", index: 0 }] });
  try {
    const tab = await getTab();
    assert.equal(tab.id, 9);
  } finally {
    restoreChrome();
  }
});

await check("getTab throws when there is no tab at all", async () => {
  installChrome({ activeInWindow: [], anyActive: [] });
  try {
    await assert.rejects(getTab(), /No active tab found/);
  } finally {
    restoreChrome();
  }
});

await check("listTabs sorts by window then index and clips the URL", async () => {
  installChrome({
    allTabs: [
      { id: 2, windowId: 1, url: "https://b.com/" + "x".repeat(400), index: 1, status: "complete" },
      { id: 1, windowId: 1, url: "https://a.com/", index: 0, status: "complete" },
      { id: 3, windowId: 0, url: "https://c.com/", index: 0, status: "complete" }
    ]
  });
  try {
    const rows = await listTabs();
    assert.deepEqual(rows.map((row) => row.id), [3, 1, 2], "window 0 first, then window 1 by index");
    assert.ok(rows.every((row) => row.url.length <= 300), "URLs are clipped to 300 chars");
  } finally {
    restoreChrome();
  }
});

await check("createTab normalises a bare domain to https", async () => {
  installChrome({});
  try {
    const tab = await createTab("example.com/path", true);
    assert.equal(tab.url, "https://example.com/path");
  } finally {
    restoreChrome();
  }
});

console.log("\npage bridge");

await check("callPage injects the bridge on a missing receiver, then retries", async () => {
  let sends = 0;
  installChrome({
    tab: { id: 7, windowId: 1, url: "https://example.com/", active: true, status: "complete", index: 0 },
    onSendMessage: (_tabId, _message, _options, respond) => {
      sends += 1;
      // Real Chrome fires the callback AND sets runtime.lastError when there is
      // no receiving end — mirroring that is what unblocks the retry path.
      if (sends === 1) {
        (chrome as { runtime: { lastError?: { message?: string } } }).runtime.lastError = {
          message: "Could not establish connection. Receiving end does not exist."
        };
        respond(undefined);
      } else {
        (chrome as { runtime: { lastError?: { message?: string } } }).runtime.lastError = undefined;
        respond({ ok: true, data: { done: true } });
      }
    },
    onExecuteScript: () => {
      /* the bridge injection */
    }
  });
  try {
    const result = (await callPage(7, 0, "snapshot", {})) as { done: boolean };
    assert.deepEqual(result, { done: true });
    assert.equal(sends, 2, "one failed send, then one successful retry after injection");
  } finally {
    restoreChrome();
  }
});

await check("captureScreenshot refuses a non-active tab", async () => {
  installChrome({
    tab: { id: 7, windowId: 1, url: "https://example.com/", active: false, status: "complete", index: 0 }
  });
  try {
    await assert.rejects(captureScreenshot(7), /is not the active tab/);
  } finally {
    restoreChrome();
  }
});

restoreChrome();
console.log(`\n${passed} broker checks passed${process.exitCode ? " (with failures)" : ""}\n`);
