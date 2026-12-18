// CDP power-tier routes: trusted input, files, page JS, capture, AX and emulation.

import { currentOverrides, forgetOverrides, onCdpEvent, rememberedOverrides, rememberOverrides, withCdp } from "../cdp";
import {
  clamp,
  num,
  reqNum,
  reqStr,
  requireTabId,
  str,
  strList,
  tabIdOf,
  textOf,
  absoluteUrl,
  bool,
  short,
  type RouteHandler
} from "./params";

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

export const cdpRoutes: Record<string, RouteHandler> = {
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
};
