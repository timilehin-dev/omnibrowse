// Tab and navigation tools.

import type { TabInfo } from "../../shared/types";
import { displayUrl, isScriptableUrl } from "../../lib/url";
import type { ToolDefinition } from "./types";
import { observeAfter, tabIdParam, waitForComplete } from "./helpers";

export const TAB_TOOLS: ToolDefinition[] = [
  {
    name: "tab_list",
    description: "List open tabs with their ids, titles and URLs. Call this when the target tab is unclear.",
    effects: "read",
    approval: "never",
    parameters: { type: "object", properties: {} },
    handler: async (_args, ctx) => {
      const { tabs } = await ctx.rpc<{ tabs: TabInfo[] }>("tabs.list");
      const lines = tabs.map(
        (tab) =>
          `${tab.id}${tab.active ? " *" : ""} [win ${tab.windowId}] ${tab.title || "(untitled)"} — ${displayUrl(tab.url)}${
            isScriptableUrl(tab.url) ? "" : " (not scriptable)"
          }`
      );
      return {
        ok: true,
        summary: `${tabs.length} tabs`,
        content: `Open tabs (* = active in its window):\n${lines.join("\n")}`,
        data: { tabs }
      };
    }
  },

  {
    name: "tab_new",
    description: "Open a new tab, optionally at a URL. Use this for any new page the user did not ask to replace their current tab with.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open. Omit for a blank tab." },
        active: { type: "boolean", description: "Focus the new tab. Default true." }
      }
    },
    handler: async (args, ctx) => {
      const { tab } = await ctx.rpc<{ tab: TabInfo }>("tabs.create", { url: args.url, active: args.active !== false });
      const loaded = await waitForComplete(ctx, tab.id);
      const status = loaded.complete ? "" : " The page is still loading, so wait or snapshot again before reading it.";
      return {
        ok: true,
        summary: `opened tab ${tab.id}`,
        content: `Opened tab ${tab.id}${loaded.url ? ` at ${displayUrl(loaded.url)}` : ""}.${status}`,
        data: { tabId: tab.id, complete: loaded.complete }
      };
    }
  },

  {
    name: "tab_switch",
    description:
      "Activate a tab and focus its window. Most page tools default to the active tab, so switch before reading a different tab.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: { type: "number", description: "Tab to activate." } },
      required: ["tabId"]
    },
    handler: async (args, ctx) => {
      const { tab } = await ctx.rpc<{ tab: TabInfo }>("tabs.activate", { tabId: args.tabId });
      const loaded = await waitForComplete(ctx, tab.id, 5000);
      const status = loaded.complete ? "" : " It is still loading.";
      return {
        ok: true,
        summary: `switched to ${tab.id}`,
        content: `Switched to tab ${tab.id}: ${tab.title} — ${displayUrl(tab.url)}.${status}`,
        data: { tabId: tab.id, complete: loaded.complete }
      };
    }
  },

  {
    name: "tab_close",
    description: "Close a tab. This discards the page and cannot be undone.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: { tabId: { type: "number", description: "Tab to close." } },
      required: ["tabId"]
    },
    handler: async (args, ctx) => {
      await ctx.rpc("tabs.close", { tabId: args.tabId });
      return {
        ok: true,
        summary: `closed tab ${String(args.tabId)}`,
        content: `Closed tab ${String(args.tabId)}.`,
        data: {}
      };
    }
  },

  {
    name: "navigate",
    description:
      "Open a URL. By default this opens a NEW tab and leaves the user's current tab untouched — use it for research, lookups, or any task that needs another page. Pass tabId to navigate a specific tab in place, or sameTab: true only when the user explicitly asked to replace the current tab. Use this instead of typing into the address bar. Waits for the page to finish loading.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL, or a domain like example.com." },
        tabId: { ...tabIdParam, description: "Navigate this existing tab in place instead of opening a new one." },
        sameTab: { type: "boolean", description: "Reuse the active tab. Default false: open a new tab and leave the user's page open." }
      },
      required: ["url"]
    },
    handler: async (args, ctx) => {
      const explicitTabId = typeof args.tabId === "number" ? args.tabId : undefined;
      const reuse = explicitTabId !== undefined || args.sameTab === true;
      const { tab } = reuse
        ? await ctx.rpc<{ tab: TabInfo }>("tabs.navigate", { url: args.url, tabId: explicitTabId })
        : await ctx.rpc<{ tab: TabInfo }>("tabs.create", { url: args.url, active: true });
      const loaded = await waitForComplete(ctx, tab.id);
      const lead = reuse
        ? `Navigated to ${displayUrl(loaded.url)}.`
        : `Opened a new tab (${tab.id}) at ${displayUrl(loaded.url)}; the previous tab was left open.`;
      const observed = await observeAfter(ctx, tab.id, 0, lead);
      const suffix = loaded.complete ? "" : "\nThe page had not finished loading after 12s — treat the content above as partial.";
      return {
        ok: true,
        summary: reuse ? `navigated to ${displayUrl(loaded.url)}` : `opened tab ${tab.id} at ${displayUrl(loaded.url)}`,
        content: observed.content + suffix,
        data: { ...observed.data, complete: loaded.complete, newTab: !reuse }
      };
    }
  }
];
