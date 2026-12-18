// Network inspection and emulation.

import type { ToolDefinition } from "../../defs";
import { resolveTab, tabIdParam } from "./helpers";

export const CDP_NET_TOOLS: ToolDefinition[] = [
  {
    name: "net_inspect",
    group: "cdp",
    description:
      "Record the network requests a tab makes over a short window and return method, URL, status, MIME type and a body preview. Use it to find the JSON endpoint behind a page, debug a failing API call, or see what a click triggers. It only sees traffic that happens during the window, so call it when the page is about to poll, load or fire requests.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        durationMs: { type: "number", description: "How long to listen, in milliseconds. Default 3000, max 20000.", minimum: 250, maximum: 20000 },
        tabId: tabIdParam
      }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const durationMs = typeof args.durationMs === "number" ? args.durationMs : 3000;

      const capture = await ctx.rpc<{
        durationMs: number;
        captured: number;
        requests: Array<{
          url: string;
          method: string;
          status: number;
          mime: string;
          type: string;
          fromCache: boolean;
          bodyPreview: string;
          bodyBytes: number;
          bodyUnavailable: boolean;
        }>;
      }>("cdp.network", { tabId, durationMs });

      if (capture.requests.length === 0) {
        return {
          ok: true,
          summary: "no requests captured",
          content: `No network activity in tab ${tabId} during ${capture.durationMs}ms. The page may be idle — trigger the action first, or call this while the page is loading or polling.`,
          data: { tabId, captured: 0 }
        };
      }

      const lines = capture.requests.map((request) => {
        const status = request.status || "no response";
        const cache = request.fromCache ? " (cache)" : "";
        const body = request.bodyUnavailable
          ? "  body: (binary or no longer buffered)"
          : request.bodyPreview
            ? `  body: ${request.bodyPreview}`
            : "";
        return `${request.method || "GET"} ${request.url} → ${status} ${request.mime}${cache}${body ? `\n${body}` : ""}`;
      });

      return {
        ok: true,
        summary: `${capture.captured} requests in ${capture.durationMs}ms`,
        content: `Captured ${capture.captured} request(s) in tab ${tabId} over ${capture.durationMs}ms:\n${lines.join("\n").slice(0, 10_000)}`,
        data: { tabId, captured: capture.captured, requests: capture.requests }
      };
    }
  },

  {
    name: "emulate",
    group: "cdp",
    description:
      "Emulate a different device or network for a tab: viewport size, user agent, timezone, geolocation, offline mode, latency and bandwidth. Chrome ties emulation to the debugger session, so the page itself snaps back when the call ends; OmniBrowse re-applies the overrides on every later CDP call for that tab, so page_fullshot, page_eval and net_inspect still see the emulated tab. Pair with emulate_reset when done.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        width: { type: "number", description: "Viewport width in CSS pixels. Requires height." },
        height: { type: "number", description: "Viewport height in CSS pixels. Requires width." },
        userAgent: { type: "string", description: "Full user-agent string, e.g. an iPhone Safari UA." },
        timezone: { type: "string", description: "IANA timezone id, e.g. Europe/Berlin or America/New_York." },
        latitude: { type: "number", description: "Geolocation latitude. Requires longitude." },
        longitude: { type: "number", description: "Geolocation longitude. Requires latitude." },
        offline: { type: "boolean", description: "Pretend the network is down." },
        latencyMs: { type: "number", description: "Added round-trip latency in milliseconds." },
        downloadKbps: { type: "number", description: "Download bandwidth cap in kilobits per second." },
        tabId: tabIdParam
      }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const params: Record<string, unknown> = { tabId };
      for (const key of ["width", "height", "latitude", "longitude", "latencyMs", "downloadKbps"] as const) {
        if (typeof args[key] === "number") params[key] = args[key];
      }
      for (const key of ["userAgent", "timezone"] as const) {
        if (typeof args[key] === "string") params[key] = args[key];
      }
      if (typeof args.offline === "boolean") params.offline = args.offline;

      const result = await ctx.rpc<{ applied: string[]; note: string }>("cdp.emulate", params);
      const applied = result.applied.length > 0 ? result.applied.join(", ") : "nothing";

      return {
        ok: true,
        summary: `emulating ${applied}`,
        content: `Applied for tab ${tabId}: ${applied}. ${result.note}`,
        data: { tabId, applied: result.applied }
      };
    }
  },

  {
    name: "emulate_reset",
    group: "cdp",
    description: "Drop every emulation override for a tab: viewport, user agent, timezone, geolocation, offline mode and throttling.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const result = await ctx.rpc<{ cleared: string[]; droppedRemembered: boolean }>("cdp.reset", { tabId });

      return {
        ok: true,
        summary: "emulation cleared",
        content: `Cleared emulation on tab ${tabId}${
          result.cleared.length > 0 ? `: ${result.cleared.join(", ")}` : ""
        }.${result.droppedRemembered ? " Remembered overrides were dropped, so later CDP calls run against the real tab." : " Nothing was being emulated."}`,
        data: { tabId, cleared: result.cleared }
      };
    }
  }
];
