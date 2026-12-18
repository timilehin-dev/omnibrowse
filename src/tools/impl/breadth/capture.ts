// MHTML capture and request blocking.

import type { ToolDefinition } from "../../defs";
import { resolveTab, tabIdParam } from "./helpers";

export const CAPTURE_TOOLS: ToolDefinition[] = [
  {
    name: "page_mhtml",
    group: "data",
    description:
      "Capture the current page as a self-contained MHTML archive (HTML plus every inlined resource) and report its size. Useful to confirm a page can be archived; the archive itself stays in the extension.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const result = await ctx.rpc<{ bytes: number; kb: number; type: string }>("page.mhtml", { tabId });
      return {
        ok: true,
        summary: `MHTML ${result.kb} KB`,
        content: `Captured tab ${tabId} as a ${result.kb} KB MHTML archive (${result.type}), with images, CSS and fonts inlined. Only the size is reported — the blob is not written to disk, so tell the user to use Save page as… if they need the file.`,
        data: result
      };
    }
  },

  {
    name: "net_block",
    group: "network",
    description:
      "Block or unblock network requests matching a pattern for this browser session. Use it to stop tracking, ads or a noisy API while testing. Patterns use Chrome's filter syntax: \"||ads.example.com^\" blocks a domain, \"*/analytics/*\" matches a path. Rules are session-scoped and vanish when Chrome restarts.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        urlPattern: { type: "string", description: "Chrome urlFilter pattern, e.g. ||doubleclick.net^ or */track/*." },
        action: { type: "string", enum: ["block", "allow"], description: "block adds the rule, allow removes it." }
      },
      required: ["urlPattern", "action"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ urlPattern: string; action: string; ruleId?: number; removed?: number; note?: string }>(
        "net.block",
        { urlPattern: args.urlPattern, action: args.action }
      );

      const content =
        result.action === "block"
          ? `Blocking requests matching "${result.urlPattern}" (rule ${result.ruleId}). Existing requests are not cancelled — reload the tab to apply it.`
          : `Removed the block on "${result.urlPattern}" (${result.removed ?? 0} rule(s) dropped). Reload the tab to fetch those requests again.`;

      return {
        ok: true,
        summary: `${result.action} ${result.urlPattern}`,
        content: `${content}${result.note ? ` ${result.note}` : ""}`,
        data: result
      };
    }
  }
];
