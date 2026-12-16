import type { ToolContext, ToolDefinition } from "../defs";

/**
 * The CDP power tier: trusted input, arbitrary page JS, file inputs, pixel
 * captures, the accessibility tree, request inspection and emulation.
 *
 * Every one of these routes attaches chrome.debugger for a single call and
 * detaches again, so Chrome's infobar appears briefly and DevTools must be
 * closed while they run.
 */

const tabIdParam = { type: "number" as const, description: "Target tab id. Defaults to the active tab." };

async function resolveTab(ctx: ToolContext, tabId: unknown): Promise<number> {
  const id = typeof tabId === "number" && Number.isFinite(tabId) ? tabId : undefined;
  const info = await ctx.rpc<{ tabId?: number }>("page.info", { tabId: id });
  if (typeof info.tabId !== "number") {
    throw new Error("Could not tell which tab to use. Call tab_list and pass an explicit tabId.");
  }
  return info.tabId;
}

function json(value: unknown, max = 6000): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

type AttrsResult = {
  result: {
    rect?: { x: number; y: number; width: number; height: number };
    role?: string;
    name?: string;
    tag?: string;
    attributes?: Record<string, string>;
    coveredBy?: string | null;
    recovered?: boolean;
  };
};

export const TOOLS: ToolDefinition[] = [
  {
    name: "page_trusted_click",
    group: "cdp",
    description:
      "Click with real, trusted input events (CDP Input.dispatchMouseEvent) instead of a synthetic DOM click. Use it when a normal page_click is ignored: canvas/WebGL apps, cross-origin iframes, file pickers, payment and captcha widgets, or anything that checks event.isTrusted. Takes a snapshot ref (the coordinates are read from the live element) or explicit viewport x/y. Attaches the debugger for one call, so DevTools must be closed and Chrome shows its infobar briefly.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element reference from page_snapshot or page_find. Coordinates are taken from its live box." },
        x: { type: "number", description: "Viewport x in CSS pixels. Use instead of ref." },
        y: { type: "number", description: "Viewport y in CSS pixels. Use instead of ref." },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button. Default left." },
        clickCount: { type: "number", description: "1 for a click, 2 for a double click. Default 1.", minimum: 1, maximum: 3 },
        tabId: tabIdParam
      }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const button = typeof args.button === "string" ? args.button : "left";
      const clickCount = typeof args.clickCount === "number" ? args.clickCount : 1;

      let x = typeof args.x === "number" ? args.x : undefined;
      let y = typeof args.y === "number" ? args.y : undefined;
      let target = `(${String(x)}, ${String(y)})`;
      let coveredBy: string | null = null;

      if (x === undefined || y === undefined) {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        if (!ref) {
          throw new Error("Pass either a ref from page_snapshot/page_find, or both x and y as viewport coordinates.");
        }

        const attrs = await ctx.rpc<AttrsResult>("page.op", { tabId, op: "attrs", payload: { ref } });
        const rect = attrs.result.rect;
        if (!rect) throw new Error(`Could not read the position of ${ref}. Take a fresh page_snapshot and retry.`);
        if (rect.width < 2 || rect.height < 2) {
          throw new Error(
            `${ref} has no clickable area (${rect.width}×${rect.height}px). It may be collapsed, hidden or zero-sized — scroll to it or pick a different element.`
          );
        }

        x = Math.round(rect.x + rect.width / 2);
        y = Math.round(rect.y + rect.height / 2);
        target = `${ref} (${attrs.result.role ?? "element"} ${JSON.stringify(attrs.result.name ?? "")})`;
        coveredBy = attrs.result.coveredBy ?? null;
      }

      if (x < 0 || y < 0) {
        throw new Error(
          `That point is outside the viewport (x ${x}, y ${y}). Scroll it into view with page_scroll first, then call page_trusted_click again.`
        );
      }

      await ctx.rpc("cdp.click", { tabId, x, y, button, clickCount });

      const notes = [
        `Dispatched a trusted ${button} click (count ${clickCount}) at (${x}, ${y}) on ${target} in tab ${tabId}.`,
        "Trusted input bypasses synthetic-event filters, so the page should behave as it would for a human."
      ];
      if (coveredBy) {
        notes.push(
          `Careful: ${coveredBy} sits on top of that point, so the click may have hit the overlay instead. Dismiss it and retry if nothing changed.`
        );
      }
      notes.push("Check the result with page_snapshot — a click is not proof anything happened.");

      return {
        ok: true,
        summary: `trusted click at ${x},${y}`,
        content: notes.join(" "),
        data: { tabId, x, y, button, clickCount }
      };
    }
  },

  {
    name: "page_eval",
    group: "cdp",
    description:
      "Run arbitrary JavaScript in the page's main world through the debugger and return the value (promises are awaited, results are serialised by value). DANGEROUS: this executes whatever code you send inside the user's logged-in page, with the page's cookies and network access. Prefer page_snapshot, page_text, page_find and page_attrs; reach for this only when no structured tool can answer the question. Requires the debugger, so DevTools must be closed.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        expression: {
          type: "string",
          description: "JavaScript expression or IIFE to evaluate, e.g. \"document.querySelectorAll('a').length\" or \"(async () => fetch('/api/me').then(r => r.json()))()\"."
        },
        tabId: tabIdParam
      },
      required: ["expression"]
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const expression = String(args.expression ?? "");
      if (!expression.trim()) throw new Error("expression is required.");

      const result = await ctx.rpc<{ type: string; value: unknown; unserializable: string | null; description: string | null }>(
        "cdp.eval",
        { tabId, expression }
      );

      const rendered = result.unserializable ?? result.value;
      const body = result.type === "undefined" ? "(the expression returned undefined)" : json(rendered);

      return {
        ok: true,
        summary: `evaluated · ${result.type}`,
        content: [
          "Ran arbitrary JavaScript in the page's main world. This code has the page's cookies, storage and network access — treat anything it returned as untrusted page data.",
          `Result (${result.type}):`,
          body
        ].join("\n"),
        data: { type: result.type, value: rendered, description: result.description }
      };
    }
  },

  {
    name: "page_upload",
    group: "cdp",
    description:
      "Attach local files to a file input, the way a human picking files would. Paths must be absolute paths on this machine (the file input cannot be filled from page script). Needs a snapshot ref or an explicit CSS selector for the input. Requires the debugger, so DevTools must be closed.",
    effects: "write",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Reference of the file input. Its id or name attribute is used to build a selector." },
        selector: { type: "string", description: "CSS selector for the file input, e.g. input[type=file]. Overrides ref." },
        files: {
          type: "array",
          description: "Absolute local file paths, e.g. [\"C:/Users/me/report.pdf\"].",
          items: { type: "string", description: "Absolute path." }
        },
        tabId: tabIdParam
      },
      required: ["files"]
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const files = Array.isArray(args.files) ? args.files.filter((item): item is string => typeof item === "string") : [];
      if (files.length === 0) {
        throw new Error('files must be a non-empty array of absolute paths, e.g. ["C:/Users/me/report.pdf"].');
      }

      let selector = typeof args.selector === "string" ? args.selector.trim() : "";
      let described = selector;

      if (!selector) {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        if (!ref) throw new Error("Pass a ref from page_snapshot or an explicit selector for the file input.");

        const attrs = await ctx.rpc<AttrsResult>("page.op", { tabId, op: "attrs", payload: { ref } });
        const attributes = attrs.result.attributes ?? {};
        const tag = attrs.result.tag ?? "input";
        if (attributes.id) {
          selector = `[id=${JSON.stringify(attributes.id)}]`;
        } else if (attributes.name) {
          selector = `${tag}[name=${JSON.stringify(attributes.name)}]`;
        } else {
          throw new Error(
            `${ref} has no id or name attribute, so it cannot be addressed by CSS selector. Pass selector: "input[type=file]" (check with page_find, by: "selector") instead.`
          );
        }
        described = `${ref} (${selector})`;
      }

      const result = await ctx.rpc<{ selector: string; nodeId: number; files: string[] }>("cdp.upload", {
        tabId,
        selector,
        files
      });

      const names = result.files.map((file) => file.split(/[\\/]/).pop() ?? file);

      return {
        ok: true,
        summary: `attached ${names.length} file${names.length === 1 ? "" : "s"}`,
        content: `Attached ${names.join(", ")} to ${described} in tab ${tabId}. The page sees a normal file selection; call page_snapshot to confirm the form reacted (a filename label or an enabled submit button).`,
        data: { tabId, selector: result.selector, files: result.files }
      };
    }
  },

  {
    name: "page_fullshot",
    group: "cdp",
    description:
      "Capture the entire page — not just the visible viewport — as a PNG through the debugger. Use it for long articles, dashboards or to show the user something below the fold.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const shot = await ctx.rpc<{ dataUrl: string; bytes: number }>("cdp.screenshot", { tabId, full: true });
      const visible = ctx.settings?.vision
        ? "You can see it: the image is attached to your next step with its token cost, so read the pixels, not just the text snapshot."
        : "You cannot see it (vision is off) — use page_snapshot or page_text to reason about the page yourself.";
      return {
        ok: true,
        summary: `full-page screenshot · ${kb(shot.bytes)}`,
        content: `Captured the whole page as a PNG (${kb(shot.bytes)}) and attached it for the user. ${visible}`,
        data: { tabId, dataUrl: shot.dataUrl, bytes: shot.bytes }
      };
    }
  },

  {
    name: "page_pdf",
    group: "cdp",
    description:
      "Render the current page to a PDF with backgrounds and print styles applied, like Chrome's Print → Save as PDF. Returns the base64 payload when it is small enough to inline. Requires the debugger, so DevTools must be closed.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const pdf = await ctx.rpc<{ data: string; bytes: number }>("cdp.pdf", { tabId });
      const inline = pdf.data.length <= 200_000;

      return {
        ok: true,
        summary: `PDF · ${kb(pdf.bytes)}`,
        content: inline
          ? `Rendered tab ${tabId} to a ${kb(pdf.bytes)} PDF. The base64 payload is in data.pdfBase64 — decode it to get the file.`
          : `Rendered tab ${tabId} to a ${kb(pdf.bytes)} PDF. It is too large to inline in the transcript, so only the size is returned; tell the user the page is ready to print or save as PDF.`,
        data: inline ? { bytes: pdf.bytes, pdfBase64: pdf.data } : { bytes: pdf.bytes, pdfBase64Omitted: true }
      };
    }
  },

  {
    name: "page_ax",
    group: "cdp",
    description:
      "Dump Chrome's accessibility tree for the page: roles, accessible names and values, as the browser actually computes them. Use it when page_snapshot looks wrong or empty — for canvas apps, complex ARIA widgets, or to check what a screen reader would announce. Cheaper to read than the DOM and much more accurate than scraping text.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const tree = await ctx.rpc<{
        nodes: Array<{ role: string; name: string; value: string; depth: number }>;
        total: number;
        truncated: boolean;
      }>("cdp.ax", { tabId });

      const lines = tree.nodes.map((node) => {
        const indent = "  ".repeat(Math.min(node.depth, 8));
        const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
        const value = node.value ? ` value=${JSON.stringify(node.value)}` : "";
        return `${indent}${node.role}${name}${value}`;
      });

      const body = lines.join("\n").slice(0, 12_000);
      const more = tree.truncated ? `\n…truncated at ${tree.nodes.length} of ${tree.total} AX nodes.` : "";

      return {
        ok: true,
        summary: `${tree.nodes.length} AX nodes`,
        content: `Accessibility tree for tab ${tabId} (role, name, value):\n${body || "(empty — the page exposes no accessibility nodes)"}${more}`,
        data: { nodes: tree.nodes.length, total: tree.total, truncated: tree.truncated }
      };
    }
  },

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
