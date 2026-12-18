// Network inspection and emulation routes.

import { currentOverrides, forgetOverrides, onCdpEvent, rememberedOverrides, rememberOverrides, withCdp } from "../../cdp";
import { bool, clamp, num, reqNum, reqStr, requireTabId, str, strList, tabIdOf, textOf, absoluteUrl, short, type RouteHandler } from "../params";
import type { NetRow } from "./helpers";

export const cdpNetRoutes: Record<string, RouteHandler> = {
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
