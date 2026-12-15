/**
 * Route handlers for the CDP power tier and the plain-chrome-API breadth layer.
 *
 * These all run in the service worker: chrome.debugger, chrome.cookies,
 * chrome.browsingData, chrome.declarativeNetRequest and chrome.pageCapture are
 * not available to the offscreen agent host. Every handler validates its params
 * and throws an Error whose message tells the model what to do next.
 */

import { currentOverrides, forgetOverrides, onCdpEvent, rememberedOverrides, rememberOverrides, withCdp } from "../cdp";
import { getTab } from "../tabs";

export type RouteHandler = (params: Record<string, unknown>) => Promise<unknown>;

/* ------------------------------------------------------------------ */
/* Parameter helpers                                                   */
/* ------------------------------------------------------------------ */

function num(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function reqNum(params: Record<string, unknown>, key: string): number {
  const value = num(params, key);
  if (value === undefined) throw new Error(`"${key}" must be a number (received ${JSON.stringify(params[key] ?? null)}).`);
  return value;
}

function str(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

function reqStr(params: Record<string, unknown>, key: string): string {
  const value = str(params, key);
  if (value === undefined || value.trim() === "") {
    throw new Error(`"${key}" is required and must be a non-empty string.`);
  }
  return value;
}

function bool(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  return typeof value === "boolean" ? value : undefined;
}

function strList(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}

function requireTabId(params: Record<string, unknown>): number {
  const tabId = num(params, "tabId");
  if (tabId === undefined) {
    throw new Error('"tabId" is required here — the debugger cannot guess a tab. Call tab_list to find the id.');
  }
  return tabId;
}

/** Resolve a tab id (explicit or active) and confirm it still exists. */
async function tabIdOf(params: Record<string, unknown>): Promise<number> {
  const tab = await getTab(num(params, "tabId"));
  if (typeof tab.id !== "number") throw new Error("That tab has no id — it may be a devtools or popup target.");
  return tab.id;
}

function absoluteUrl(raw: string, key = "url"): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`"${key}" must be an absolute URL such as https://example.com/page (received "${raw}").`);
  }
  return parsed.toString();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function short(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/* ------------------------------------------------------------------ */
/* Cookies                                                             */
/* ------------------------------------------------------------------ */

function summarizeCookie(cookie: chrome.cookies.Cookie): Record<string, unknown> {
  return {
    name: cookie.name,
    value: short(cookie.value, 160),
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    session: cookie.session,
    expirationDate: cookie.expirationDate ?? null,
    hostOnly: cookie.hostOnly
  };
}

function sameSiteOf(raw: string): chrome.cookies.SameSiteStatus {
  const normalised = raw.trim().toLowerCase().replace(/[-_\s]/g, "");
  if (normalised === "strict") return "strict";
  if (normalised === "lax") return "lax";
  if (normalised === "none" || normalised === "norestriction") return "no_restriction";
  if (normalised === "unspecified" || normalised === "default") return "unspecified";
  throw new Error(`"sameSite" must be one of: unspecified, lax, strict, none. Received "${raw}".`);
}

/* ------------------------------------------------------------------ */
/* CDP: input, files, JS, capture, AX, network, emulation              */
/* ------------------------------------------------------------------ */

const BUTTONS: Record<string, { cdp: "left" | "right" | "middle"; mask: number }> = {
  left: { cdp: "left", mask: 1 },
  right: { cdp: "right", mask: 2 },
  middle: { cdp: "middle", mask: 4 }
};

type KeySpec = { key: string; code: string; keyCode: number; text?: string };

const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  del: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " }
};

for (let n = 1; n <= 12; n += 1) {
  NAMED_KEYS[`f${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
}

function resolveKey(raw: string): KeySpec {
  const trimmed = raw.trim();
  const named = NAMED_KEYS[trimmed.toLowerCase()];
  if (named) return named;

  if (Array.from(trimmed).length === 1) {
    const isLetter = /^[a-z]$/i.test(trimmed);
    const isDigit = /^[0-9]$/.test(trimmed);
    const upper = trimmed.toUpperCase();
    return {
      key: trimmed,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${trimmed}` : "",
      keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      text: trimmed
    };
  }

  throw new Error(
    `Unsupported key "${raw}". Use a single character or one of: Enter, Tab, Escape, Backspace, Delete, Insert, Home, End, PageUp, PageDown, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Space, F1-F12.`
  );
}

function modifierMask(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value) & 15;
  const names = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/[+,|\s]+/) : [];
  let mask = 0;
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (name === "alt" || name === "option") mask |= 1;
    else if (name === "ctrl" || name === "control") mask |= 2;
    else if (name === "meta" || name === "cmd" || name === "command" || name === "win") mask |= 4;
    else if (name === "shift") mask |= 8;
  }
  return mask;
}

type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  parentId?: string;
};

type NetRow = {
  requestId: string;
  url: string;
  method: string;
  type: string;
  status: number;
  mime: string;
  fromCache: boolean;
};

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export const breadthRoutes: Record<string, RouteHandler> = {
  /* ---------------------------- CDP ------------------------------- */

  "cdp.click": async (params) => {
    const tabId = requireTabId(params);
    const x = reqNum(params, "x");
    const y = reqNum(params, "y");
    if (x < 0 || y < 0) {
      throw new Error(`x and y must be viewport coordinates (>= 0). Received (${x}, ${y}).`);
    }
    const requested = (str(params, "button") ?? "left").toLowerCase();
    const button = BUTTONS[requested];
    if (!button) throw new Error(`"button" must be left, right or middle (received "${requested}").`);
    const clickCount = clamp(Math.round(num(params, "clickCount") ?? 1), 1, 3);

    await withCdp(tabId, async (send) => {
      // Trusted input is hit-tested against the visible viewport, so a point
      // below the fold silently hits nothing. Check the box before firing.
      let viewport: { width: number; height: number } | null = null;
      try {
        const metrics = (await send("Page.getLayoutMetrics", {})) as {
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        };
        const box = metrics.cssLayoutViewport;
        if (typeof box?.clientWidth === "number" && typeof box?.clientHeight === "number") {
          viewport = { width: box.clientWidth, height: box.clientHeight };
        }
      } catch {
        /* older targets do not expose layout metrics — click anyway */
      }

      if (viewport && (x > viewport.width || y > viewport.height)) {
        throw new Error(
          `(${x}, ${y}) is outside the visible viewport, which is ${Math.round(viewport.width)}×${Math.round(viewport.height)}. The click would hit nothing — scroll the element into view with page_scroll, then retry.`
        );
      }

      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: button.cdp,
        buttons: button.mask,
        clickCount
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: button.cdp,
        buttons: 0,
        clickCount
      });
    });

    return { tabId, x, y, button: button.cdp, clickCount };
  },

  "cdp.type": async (params) => {
    const tabId = requireTabId(params);
    const text = str(params, "text");
    if (text === undefined) throw new Error('"text" must be a string (pass "" only if you mean to insert nothing).');
    await withCdp(tabId, async (send) => {
      await send("Input.insertText", { text });
    });
    return { tabId, characters: text.length };
  },

  "cdp.key": async (params) => {
    const tabId = requireTabId(params);
    const spec = resolveKey(reqStr(params, "key"));
    const modifiers = modifierMask(params.modifiers);

    await withCdp(tabId, async (send) => {
      const base = {
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        modifiers
      };
      if (spec.text !== undefined) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", text: spec.text, unmodifiedText: spec.text, ...base });
      } else {
        await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      }
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    });

    return { tabId, key: spec.key, modifiers };
  },

  "cdp.upload": async (params) => {
    const tabId = requireTabId(params);
    const selector = reqStr(params, "selector");
    const files = strList(params, "files");
    if (!files || files.length === 0) {
      throw new Error('"files" must be a non-empty array of absolute paths on this machine, e.g. ["C:/Users/me/report.pdf"].');
    }
    for (const file of files) {
      if (!file.trim()) throw new Error('"files" contains an empty path.');
      if (!/^[a-zA-Z]:[\\/]|^\/|^\\\\/.test(file.trim())) {
        throw new Error(
          `"${file}" is not an absolute path. Chrome's file input needs a real local path (C:/Users/... or /Users/...), not a URL or a relative name.`
        );
      }
    }

    const nodeId = await withCdp(tabId, async (send) => {
      const document = (await send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
      const rootId = document.root?.nodeId;
      if (typeof rootId !== "number") throw new Error("Chrome returned no DOM root for this tab — the page may still be loading.");
      const found = (await send("DOM.querySelector", { nodeId: rootId, selector })) as { nodeId?: number };
      if (!found.nodeId) {
        throw new Error(
          `No element matches "${selector}" in the main frame. Check the selector with page_find (by: "selector"); elements inside iframes and shadow roots cannot be reached this way.`
        );
      }
      await send("DOM.setFileInputFiles", { nodeId: found.nodeId, files: files.map((file) => file.trim()) });
      return found.nodeId;
    });

    return { tabId, selector, nodeId, files };
  },

  "cdp.eval": async (params) => {
    const tabId = requireTabId(params);
    const expression = reqStr(params, "expression");

    return withCdp(tabId, async (send) => {
      const response = (await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        includeCommandLineAPI: true
      })) as {
        result?: { type?: string; value?: unknown; description?: string; unserializableValue?: string };
        exceptionDetails?: {
          text?: string;
          lineNumber?: number;
          columnNumber?: number;
          exception?: { description?: string; value?: unknown };
        };
      };

      const failure = response.exceptionDetails;
      if (failure) {
        const detail = failure.exception?.description ?? failure.exception?.value ?? failure.text ?? "the expression threw";
        const firstLine = String(detail).split("\n")[0];
        throw new Error(
          `The expression threw: ${firstLine} (line ${(failure.lineNumber ?? 0) + 1}, column ${(failure.columnNumber ?? 0) + 1}). Nothing was returned.`
        );
      }

      const result = response.result;
      return {
        tabId,
        type: result?.type ?? "undefined",
        value: result?.value ?? null,
        unserializable: result?.unserializableValue ?? null,
        description: result?.description ? short(result.description, 400) : null
      };
    });
  },

  "cdp.screenshot": async (params) => {
    const tabId = requireTabId(params);
    const full = params.full === true;

    const shot = await withCdp(tabId, async (send) => {
      await send("Page.enable", {});
      return (await send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: full
      })) as { data?: string };
    });

    if (!shot.data) throw new Error("Chrome returned an empty screenshot. The tab may be blank, minimised or still loading.");

    return {
      tabId,
      full,
      dataUrl: `data:image/png;base64,${shot.data}`,
      bytes: Math.round(shot.data.length * 0.75)
    };
  },

  "cdp.pdf": async (params) => {
    const tabId = requireTabId(params);
    let printed: { data?: string };
    try {
      printed = await withCdp(tabId, async (send) => {
        await send("Page.enable", {});
        return (await send("Page.printToPDF", {
          printBackground: true,
          preferCSSPageSize: false
        })) as { data?: string };
      });
    } catch (error) {
      const raw = textOf(error);
      if (/not implemented|not supported/i.test(raw)) {
        throw new Error(
          `This Chrome build cannot print to PDF through the debugger (${raw}). Use page_fullshot for an image, or ask the user to print the page manually.`
        );
      }
      throw error instanceof Error ? error : new Error(raw);
    }

    if (!printed.data) throw new Error("Chrome returned an empty PDF — the tab may still be loading.");
    return { tabId, data: printed.data, bytes: Math.round(printed.data.length * 0.75) };
  },

  "cdp.ax": async (params) => {
    const tabId = requireTabId(params);
    const limit = 2000;

    return withCdp(tabId, async (send) => {
      await send("Accessibility.enable", {});
      const tree = (await send("Accessibility.getFullAXTree", {})) as { nodes?: AxNode[] };
      const nodes = tree.nodes ?? [];

      const byId = new Map<string, AxNode>();
      for (const node of nodes) if (node.nodeId) byId.set(node.nodeId, node);

      const depthOf = (node: AxNode): number => {
        let depth = 0;
        let current: AxNode | undefined = node;
        const seen = new Set<string>();
        while (current?.parentId && byId.has(current.parentId) && depth < 64) {
          if (seen.has(current.parentId)) break;
          seen.add(current.parentId);
          current = byId.get(current.parentId);
          depth += 1;
        }
        return depth;
      };

      const pruned: Array<{ role: string; name: string; value: string; depth: number }> = [];
      for (const node of nodes) {
        if (node.ignored) continue;
        const role = node.role?.value ?? "";
        if (!role) continue;
        const name = typeof node.name?.value === "string" ? node.name.value : "";
        const rawValue = node.value?.value;
        const value = rawValue === undefined || rawValue === null || typeof rawValue === "object" ? "" : String(rawValue);
        const structural = role === "generic" || role === "none" || role === "InlineTextBox" || role === "LineBreak";
        if (structural && !name && !value) continue;
        pruned.push({ role, name: short(name, 200), value: short(value, 200), depth: depthOf(node) });
        if (pruned.length >= limit) break;
      }

      return { tabId, nodes: pruned, total: nodes.length, truncated: pruned.length >= limit };
    });
  },

  "cdp.network": async (params) => {
    const tabId = requireTabId(params);
    const durationMs = clamp(Math.round(num(params, "durationMs") ?? 3000), 250, 20000);
    const rows = new Map<string, NetRow>();

    const unsubscribe = onCdpEvent(tabId, (event) => {
      if (event.method === "Network.requestWillBeSent") {
        const requestId = String(event.params.requestId ?? "");
        if (!requestId) return;
        const request = (event.params.request ?? {}) as { url?: unknown; method?: unknown };
        rows.set(requestId, {
          requestId,
          url: String(request.url ?? ""),
          method: String(request.method ?? "GET"),
          type: String(event.params.type ?? ""),
          status: 0,
          mime: "",
          fromCache: false
        });
        return;
      }
      if (event.method === "Network.responseReceived") {
        const requestId = String(event.params.requestId ?? "");
        if (!requestId) return;
        const response = (event.params.response ?? {}) as { status?: unknown; mimeType?: unknown; fromDiskCache?: unknown };
        const row = rows.get(requestId) ?? {
          requestId,
          url: "",
          method: "",
          type: String(event.params.type ?? ""),
          status: 0,
          mime: "",
          fromCache: false
        };
        row.status = Number(response.status ?? 0);
        row.mime = String(response.mimeType ?? "");
        row.fromCache = response.fromDiskCache === true;
        rows.set(requestId, row);
      }
    });

    try {
      const captured = await withCdp(tabId, async (send) => {
        await send("Network.enable", { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000 });
        await new Promise((resolve) => setTimeout(resolve, durationMs));

        const collected = Array.from(rows.values()).slice(0, 80);
        const out: Array<NetRow & { bodyPreview: string; bodyBytes: number; bodyUnavailable: boolean }> = [];

        for (const row of collected) {
          let body = "";
          let unavailable = false;
          if (row.status > 0 && out.length < 40) {
            try {
              const payload = (await send("Network.getResponseBody", { requestId: row.requestId })) as {
                body?: string;
                base64Encoded?: boolean;
              };
              body = payload.base64Encoded ? "" : String(payload.body ?? "");
              if (payload.base64Encoded) unavailable = true;
            } catch {
              unavailable = true;
            }
          }
          out.push({ ...row, bodyPreview: short(body.replace(/\s+/g, " ").trim(), 400), bodyBytes: body.length, bodyUnavailable: unavailable });
        }
        return out;
      });

      return { tabId, durationMs, captured: captured.length, requests: captured };
    } finally {
      unsubscribe();
    }
  },

  "cdp.emulate": async (params) => {
    const tabId = requireTabId(params);
    const width = num(params, "width");
    const height = num(params, "height");
    const userAgent = str(params, "userAgent");
    const timezone = str(params, "timezone");
    const latitude = num(params, "latitude");
    const longitude = num(params, "longitude");
    const offline = bool(params, "offline");
    const latencyMs = num(params, "latencyMs");
    const downloadKbps = num(params, "downloadKbps");

    if (width === undefined && height === undefined && !userAgent && !timezone && latitude === undefined && longitude === undefined && offline === undefined && latencyMs === undefined && downloadKbps === undefined) {
      throw new Error(
        "Nothing to emulate. Pass at least one of: width + height, userAgent, timezone, latitude + longitude, offline, latencyMs, downloadKbps."
      );
    }
    if ((width === undefined) !== (height === undefined)) {
      throw new Error("Pass both width and height — a viewport override needs both numbers, e.g. width: 390, height: 844.");
    }
    if ((latitude === undefined) !== (longitude === undefined)) {
      throw new Error("Pass both latitude and longitude.");
    }

    const planned: Array<{ method: string; params: Record<string, unknown>; label: string }> = [];

    if (width !== undefined && height !== undefined) {
      planned.push({
        method: "Emulation.setDeviceMetricsOverride",
        params: {
          width: clamp(Math.round(width), 1, 10000),
          height: clamp(Math.round(height), 1, 10000),
          deviceScaleFactor: 0,
          mobile: false
        },
        label: `viewport ${Math.round(width)}x${Math.round(height)}`
      });
    }

    if (userAgent) {
      planned.push({ method: "Emulation.setUserAgentOverride", params: { userAgent }, label: "user agent" });
    }

    if (timezone) {
      planned.push({
        method: "Emulation.setTimezoneOverride",
        params: { timezoneId: timezone },
        label: `timezone ${timezone}`
      });
    }

    if (latitude !== undefined && longitude !== undefined) {
      planned.push({
        method: "Emulation.setGeolocationOverride",
        params: { latitude, longitude, accuracy: 20 },
        label: `geolocation ${latitude},${longitude}`
      });
    }

    if (offline !== undefined || latencyMs !== undefined || downloadKbps !== undefined) {
      const throughput = downloadKbps !== undefined && downloadKbps > 0 ? Math.round((downloadKbps * 1024) / 8) : -1;
      planned.push({ method: "Network.enable", params: {}, label: "" });
      planned.push({
        method: "Network.emulateNetworkConditions",
        params: {
          offline: offline === true,
          latency: Math.max(0, Math.round(latencyMs ?? 0)),
          downloadThroughput: throughput,
          uploadThroughput: throughput
        },
        label: `network ${offline === true ? "offline" : `latency ${Math.round(latencyMs ?? 0)}ms`}${
          downloadKbps !== undefined ? `, ${downloadKbps}kbps` : ""
        }`
      });
    }

    await withCdp(tabId, async (send) => {
      for (const step of planned) await send(step.method, step.params);
    });

    // Merge with anything already emulated, replacing only the domains this call
    // touched, so emulate({width, height}) followed by emulate({timezone}) keeps both.
    const fresh = new Set(planned.map((step) => step.method));
    const merged = [
      ...currentOverrides(tabId).filter((override) => !fresh.has(override.method)),
      ...planned.map((step) => ({ method: step.method, params: step.params }))
    ];
    rememberOverrides(tabId, merged);

    return {
      tabId,
      applied: planned.map((step) => step.label).filter(Boolean),
      remembered: merged.length,
      persistent: true,
      note:
        "Chrome ties emulation to the debugger session, so the page itself reverts when the call ends. OmniBrowse re-applies these overrides on every later CDP call for this tab, so page_eval, page_fullshot and net_inspect still see the emulated tab. Use emulate_reset to drop them."
    };
  },

  "cdp.reset": async (params) => {
    const tabId = requireTabId(params);
    const cleared: string[] = [];
    const hadOverrides = rememberedOverrides(tabId) > 0;
    forgetOverrides(tabId);

    await withCdp(tabId, async (send) => {
      const attempts: Array<{ label: string; run: () => Promise<unknown> }> = [
        { label: "viewport", run: () => send("Emulation.clearDeviceMetricsOverride", {}) },
        { label: "geolocation", run: () => send("Emulation.clearGeolocationOverride", {}) },
        { label: "timezone", run: () => send("Emulation.setTimezoneOverride", { timezoneId: "" }) },
        { label: "user agent", run: () => send("Emulation.setUserAgentOverride", { userAgent: "" }) },
        {
          label: "network throttling",
          run: () =>
            send("Network.emulateNetworkConditions", {
              offline: false,
              latency: 0,
              downloadThroughput: -1,
              uploadThroughput: -1
            })
        }
      ];

      for (const attempt of attempts) {
        try {
          await attempt.run();
          cleared.push(attempt.label);
        } catch {
          /* domain unsupported on this target — nothing to clear */
        }
      }
    });

    return { tabId, cleared, droppedRemembered: hadOverrides };
  },

  /* --------------------------- Cookies ---------------------------- */

  "cookie.list": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`Cookies only exist for http(s) pages — "${url}" has no cookie jar.`);

    let cookies: chrome.cookies.Cookie[];
    try {
      cookies = await chrome.cookies.getAll({ url });
    } catch (error) {
      throw new Error(`Could not read cookies for ${url} (${textOf(error)}). Check the URL is a full http(s) address.`);
    }

    const sorted = cookies
      .slice()
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name))
      .map(summarizeCookie);

    return { url, count: sorted.length, cookies: sorted };
  },

  "cookie.set": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`Cookies can only be set on http(s) URLs — "${url}" is not one.`);
    const name = reqStr(params, "name");
    const value = str(params, "value");
    if (value === undefined) throw new Error('"value" must be a string (pass "" for an empty cookie).');

    const details: chrome.cookies.SetDetails = { url, name, value };
    const domain = str(params, "domain");
    if (domain) details.domain = domain.trim();
    const path = str(params, "path");
    if (path) details.path = path;
    const secure = bool(params, "secure");
    if (secure !== undefined) details.secure = secure;
    const httpOnly = bool(params, "httpOnly");
    if (httpOnly !== undefined) details.httpOnly = httpOnly;
    const sameSite = str(params, "sameSite");
    if (sameSite) details.sameSite = sameSiteOf(sameSite);
    const expirationDate = num(params, "expirationDate");
    if (expirationDate !== undefined) {
      details.expirationDate = expirationDate > 10_000_000_000 ? expirationDate / 1000 : expirationDate;
    }

    let cookie: chrome.cookies.Cookie | null;
    try {
      cookie = await chrome.cookies.set(details);
    } catch (error) {
      throw new Error(`Chrome rejected the cookie (${textOf(error)}). Check the domain/path combination and that the URL is http(s).`);
    }

    if (!cookie) {
      throw new Error(
        `Chrome refused to store "${name}" for ${url}. Usual causes: the domain does not match the URL's host, the path is not a prefix of the URL path, or sameSite "none" was requested without secure: true.`
      );
    }

    return { cookie: summarizeCookie(cookie) };
  },

  "cookie.remove": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    const name = reqStr(params, "name");

    const removed = await chrome.cookies.remove({ url, name }).catch((error: unknown) => {
      throw new Error(`Could not remove cookie "${name}" (${textOf(error)}). The URL must be http(s) and match the cookie's domain.`);
    });

    if (!removed) {
      throw new Error(`No cookie named "${name}" exists for ${url}. Call cookie_get first to see the exact names (they are case sensitive).`);
    }

    return { removed: { name: removed.name, url: removed.url } };
  },

  /* --------------------------- History ---------------------------- */

  "history.search": async (params) => {
    const query = str(params, "query") ?? "";
    const maxResults = clamp(Math.round(num(params, "maxResults") ?? 50), 1, 200);
    const sinceMs = num(params, "sinceMs");

    const items = await chrome.history.search({
      text: query,
      maxResults,
      startTime: sinceMs !== undefined ? Math.max(0, sinceMs) : 0
    });

    const visits = items
      .filter((item) => typeof item.url === "string")
      .map((item) => ({
        title: short(item.title ?? "", 200),
        url: item.url ?? "",
        lastVisitTime: item.lastVisitTime ?? null,
        visitCount: item.visitCount ?? 0
      }));

    return { query, count: visits.length, visits };
  },

  "history.delete": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    try {
      await chrome.history.deleteUrl({ url });
    } catch (error) {
      throw new Error(`Could not delete history for ${url} (${textOf(error)}). The URL must be absolute.`);
    }
    return { deleted: url };
  },

  /* -------------------------- Bookmarks --------------------------- */

  "bookmarks.list": async (params) => {
    const query = str(params, "query");
    let nodes: chrome.bookmarks.BookmarkTreeNode[];
    try {
      nodes = query && query.trim() ? await chrome.bookmarks.search(query.trim()) : await chrome.bookmarks.getTree();
    } catch (error) {
      throw new Error(`Could not read bookmarks (${textOf(error)}).`);
    }

    const rows: Array<{ id: string; title: string; url: string | null; folder: string; parentId: string | null }> = [];
    const walk = (node: chrome.bookmarks.BookmarkTreeNode, path: string): void => {
      const isFolder = !node.url;
      const label = node.title || (node.id === "0" ? "root" : "(untitled)");
      if (!isFolder) {
        rows.push({ id: node.id, title: short(node.title ?? "", 200), url: node.url ?? null, folder: path, parentId: node.parentId ?? null });
      }
      for (const child of node.children ?? []) {
        walk(child, isFolder ? (path ? `${path}/${label}` : label) : path);
      }
    };

    for (const node of nodes) walk(node, "");

    return { count: rows.length, bookmarks: rows.slice(0, 500), truncated: rows.length > 500 };
  },

  "bookmarks.add": async (params) => {
    const title = reqStr(params, "title");
    const url = absoluteUrl(reqStr(params, "url"));
    const parentId = str(params, "parentId");

    const details: chrome.bookmarks.BookmarkCreateArg = { title: short(title, 300), url };
    if (parentId) details.parentId = parentId;

    try {
      const created = await chrome.bookmarks.create(details);
      return { bookmark: { id: created.id, title: created.title, url: created.url ?? url, parentId: created.parentId ?? null } };
    } catch (error) {
      throw new Error(
        `Could not create the bookmark (${textOf(error)}). If parentId was passed, check it exists — call bookmark_list to see folder ids.`
      );
    }
  },

  "bookmarks.remove": async (params) => {
    const id = reqStr(params, "id");
    try {
      await chrome.bookmarks.remove(id);
    } catch (error) {
      throw new Error(`Could not remove bookmark ${id} (${textOf(error)}). Call bookmark_list to get a current id; folders need their children removed first.`);
    }
    return { removed: id };
  },

  /* -------------------------- Downloads --------------------------- */

  "downloads.list": async (params) => {
    const limit = clamp(Math.round(num(params, "limit") ?? 20), 1, 100);
    const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit });

    const downloads = items.map((item) => ({
      id: item.id,
      filename: short(item.filename, 300),
      url: short(item.url, 300),
      state: item.state,
      paused: item.paused,
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      percent: item.totalBytes > 0 ? Math.round((item.bytesReceived / item.totalBytes) * 100) : null,
      error: item.error ?? null,
      startTime: item.startTime ?? null,
      mime: item.mime ?? ""
    }));

    return { count: downloads.length, downloads };
  },

  "downloads.start": async (params) => {
    const raw = reqStr(params, "url");
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw new Error(`"url" must be absolute, e.g. https://example.com/file.zip (received "${raw}").`);
    }
    if (!/^(https?|data|file):$/.test(parsed.protocol)) {
      throw new Error(`Chrome cannot download ${parsed.protocol} URLs from an extension. Use http(s), data: or file:.`);
    }

    const options: chrome.downloads.DownloadOptions = { url: parsed.toString(), saveAs: false, conflictAction: "uniquify" };
    const filename = str(params, "filename");
    if (filename && filename.trim()) {
      const clean = filename.trim().replace(/\\/g, "/");
      if (/^([a-zA-Z]:|\/)/.test(clean) || clean.split("/").includes("..")) {
        throw new Error(
          `"filename" must be relative to the Downloads folder and may not contain ".." (received "${filename}"). Use something like "reports/invoice.pdf".`
        );
      }
      options.filename = clean;
    }

    try {
      const id = await chrome.downloads.download(options);
      return { id, url: options.url, filename: options.filename ?? null };
    } catch (error) {
      throw new Error(`Chrome refused the download (${textOf(error)}). Check the URL is reachable and the filename is a relative path.`);
    }
  },

  "downloads.cancel": async (params) => {
    const id = Math.round(reqNum(params, "id"));
    try {
      await chrome.downloads.cancel(id);
    } catch (error) {
      throw new Error(`Could not cancel download ${id} (${textOf(error)}). Call download_list to get live ids; finished downloads cannot be cancelled.`);
    }
    return { cancelled: id };
  },

  /* ------------------------- Reading list ------------------------- */

  "readingList.list": async () => {
    const api = readingListApi();
    const entries = await api.query({});
    return {
      count: entries.length,
      entries: entries.map((entry) => ({
        title: short(entry.title ?? "", 200),
        url: entry.url,
        hasBeenRead: Boolean(entry.hasBeenRead),
        creationTime: entry.creationTime ?? null
      }))
    };
  },

  "readingList.add": async (params) => {
    const api = readingListApi();
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`The reading list only accepts http(s) URLs — "${url}" is not one.`);
    const title = reqStr(params, "title");
    const hasBeenRead = bool(params, "hasBeenRead");

    try {
      await api.addEntry({ url, title: short(title, 300), hasBeenRead: hasBeenRead === true });
    } catch (error) {
      throw new Error(
        `Could not add ${url} to the reading list (${textOf(error)}). It may already be there — call reading_list to check.`
      );
    }

    return { added: { url, title, hasBeenRead: hasBeenRead === true } };
  },

  /* --------------------------- Site data -------------------------- */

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

  /* ----------------------- Request blocking ----------------------- */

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

  /* ---------------------------- Capture --------------------------- */

  "page.mhtml": async (params) => {
    const tabId = await tabIdOf(params);

    let blob: Blob | undefined;
    try {
      blob = await chrome.pageCapture.saveAsMHTML({ tabId });
    } catch (error) {
      throw new Error(
        `Could not capture tab ${tabId} as MHTML (${textOf(error)}). Chrome cannot capture chrome:// pages, the Web Store, PDF viewers, or a tab that is still loading.`
      );
    }

    if (!blob) throw new Error(`Chrome produced no MHTML for tab ${tabId}. The page may have navigated while it was being captured.`);

    return {
      tabId,
      bytes: blob.size,
      kb: Math.round(blob.size / 1024),
      type: blob.type || "multipart/related"
    };
  }
};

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

type ReadingListEntry = {
  url: string;
  title: string;
  hasBeenRead: boolean;
  creationTime?: number;
  lastUpdateTime?: number;
};

type ReadingListApi = {
  query(info: { url?: string; title?: string; hasBeenRead?: boolean }): Promise<ReadingListEntry[]>;
  addEntry(entry: { url: string; title: string; hasBeenRead?: boolean }): Promise<void>;
};

/** chrome.readingList is newer than the bundled @types/chrome, so reach it structurally. */
function readingListApi(): ReadingListApi {
  const api = (chrome as unknown as { readingList?: ReadingListApi }).readingList;
  if (!api) {
    throw new Error("This Chrome build does not expose chrome.readingList. Use bookmark_add instead, or update Chrome.");
  }
  return api;
}
