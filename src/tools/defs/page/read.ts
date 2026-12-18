// Read-only page tools.

import type { SnapshotNode } from "../../../shared/types";
import { renderSnapshot, subtreeOf } from "../../../shared/protocol";
import { displayUrl, isScriptableUrl } from "../../../lib/url";
import type { ToolDefinition } from "../types";
import { frameIdParam, snapshotOf, tabIdParam } from "../helpers";

export const PAGE_READ_TOOLS: ToolDefinition[] = [
  {
    name: "page_snapshot",
    description:
      "Read the current page as a numbered tree of interactive elements and text blocks. Returns lines like [e12] button \"Sign in\". Call this before acting on a page and again after anything changes it. Element references are only valid for the document they came from.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        mode: {
          type: "string",
          enum: ["interactive", "full"],
          description: "interactive lists only actionable elements; full also includes headings, lists and text blocks."
        },
        max: { type: "number", description: "Maximum nodes to return. Default 900.", minimum: 20, maximum: 2500 }
      }
    },
    handler: async (args, ctx) => {
      const tabId = args.tabId as number | undefined;
      const frameId = (args.frameId as number | undefined) ?? 0;
      const mode = args.mode === "interactive" ? "interactive" : "full";
      const snap = await snapshotOf(ctx, tabId, frameId, mode, (args.max as number | undefined) ?? 900);
      const tree = renderSnapshot(snap.nodes);
      const note = snap.truncated ? `\n\n…truncated at ${snap.nodes.length} of ${snap.total} nodes. Narrow the view with page_find.` : "";
      return {
        ok: true,
        summary: `${snap.nodes.length} nodes`,
        content: `${snap.title}\n${displayUrl(snap.url)}\n\n${tree || "(no visible content)"}${note}`,
        data: { nodes: snap.nodes.length, total: snap.total, truncated: snap.truncated, url: snap.url }
      };
    }
  },

  {
    name: "page_node",
    description:
      "Deep-dive into one element of the current page without re-listing the whole page. Give a reference from page_snapshot (e.g. e42) and it returns that element's interior — the child controls and text an interactive snapshot hides — cheaply. Use it when a snapshot line is too shallow to act on (a card, a table row, a collapsed region) and you only need that branch, not the full page.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        ref: { type: "string", description: "The element reference to expand, from a recent page_snapshot." },
        max: { type: "number", description: "Maximum nodes of the subtree to return. Default 120.", minimum: 1, maximum: 800 }
      },
      required: ["ref"]
    },
    handler: async (args, ctx) => {
      const ref = String(args.ref ?? "").trim();
      if (!ref) {
        return { ok: false, summary: "no ref", error: "ref required", content: "page_node needs a ref from a recent page_snapshot, e.g. e42." };
      }
      const tabId = args.tabId as number | undefined;
      const frameId = (args.frameId as number | undefined) ?? 0;
      const max = Math.max(1, Math.min(800, Number(args.max ?? 120) || 120));

      // A full snapshot so the element's non-interactive interior is present;
      // refs are per-element and stable within the document generation.
      const snap = await snapshotOf(ctx, tabId, frameId, "full", 2500);
      const sub = subtreeOf(snap.nodes, ref, max);

      if (!sub.root) {
        return {
          ok: true,
          summary: "ref not found",
          content: `${snap.title}\n${displayUrl(snap.url)}\n\nReference ${ref} is not in the current page. The page may have navigated or re-rendered — call page_snapshot again and use a fresh reference.`,
          data: { found: false }
        };
      }

      const lead = `Interior of [${ref}] ${sub.root.role}${sub.root.name ? ` \"${sub.root.name}\"` : ""}:`;
      const tree = renderSnapshot(sub.nodes, 12000);
      const note = sub.truncated ? `\n(subtree truncated at ${sub.nodes.length} nodes.)` : "";
      return {
        ok: true,
        summary: `${sub.nodes.length - 1} nodes under [${ref}]`,
        content: `${snap.title}\n${displayUrl(snap.url)}\n\n${lead}\n${tree || "(no children)"}${note}`,
        data: { found: true, nodes: sub.nodes.length, truncated: sub.truncated }
      };
    }
  },

  {
    name: "page_text",
    description:
      "Extract the readable text of the page or one container. Use this to read articles, documentation or long content — far cheaper than a snapshot.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        selector: { type: "string", description: "CSS selector for the container to read. Defaults to the main content region." }
      }
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: { title: string; url: string; text: string; characters: number; truncated: boolean } }>(
        "page.op",
        {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "text",
          payload: { selector: args.selector }
        }
      );
      return {
        ok: true,
        summary: `${result.characters} characters`,
        content: `${result.title}\n${displayUrl(result.url)}\n\n${result.text || "(no readable text)"}`,
        data: { characters: result.characters, truncated: result.truncated }
      };
    }
  },

  {
    name: "page_find",
    description:
      "Locate elements by visible text, CSS selector, or ARIA role. Returns references you can act on. Much cheaper than a full snapshot on large pages.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to match, a CSS selector, or a role name depending on `by`." },
        by: { type: "string", enum: ["text", "selector", "role"], description: "How to interpret the query. Default text." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["query"]
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: { results: SnapshotNode[] } }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "find",
        payload: { query: args.query, by: args.by ?? "text" }
      });
      const rows = result.results;
      const text = rows.length ? renderSnapshot(rows, 6000) : "No matching elements.";
      return {
        ok: true,
        summary: `${rows.length} match${rows.length === 1 ? "" : "es"}`,
        content: text,
        data: { count: rows.length }
      };
    }
  },
];
