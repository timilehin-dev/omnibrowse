// Pixel and accessibility captures.

import type { ToolDefinition } from "../../defs";
import { kb, resolveTab, tabIdParam } from "./helpers";

export const CDP_CAPTURE_TOOLS: ToolDefinition[] = [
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
];
