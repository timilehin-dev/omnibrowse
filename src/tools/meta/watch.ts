import type { ToolDefinition } from "../defs";
import {
  deleteWatch,
  listWatches,
  saveWatch,
  setWatchEnabled
} from "../../runtime/watches";

/**
 * Page watches: observe a selector's text on a matching page and start a run
 * when it changes. The DOM observation itself is done by the content-script
 * observer (content/observer.ts); these tools manage the watch records the
 * observer reads, and are what a run or the Ledger uses to arm or inspect
 * them. Cooldown per watch so a noisy element cannot flood runs.
 */
export const TOOLS: ToolDefinition[] = [
  {
    name: "watch_create",
    group: "schedule",
    description:
      "Watch a page element and start a run when its text changes. Give a CSS selector (or a visible-text pattern) to observe, optionally a URL substring to restrict which pages it applies to, and a self-contained instruction for the run that fires on a real change. It has a cooldown (default 5 minutes) so a busy element cannot flood runs. Manage it from the Ledger notebook.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label shown in the Ledger." },
        target: { type: "string", description: "A CSS selector, or a visible-text pattern, to observe for changes." },
        prompt: { type: "string", description: "A complete instruction for the run started when the watched text changes." },
        pattern: { type: "string", description: "Optional URL substring to restrict the watch to matching pages. Empty means every page." },
        cooldownMs: { type: "number", description: "Minimum gap between fires, 30s to 24h. Default 300000." }
      },
      required: ["name", "target", "prompt"]
    },
    handler: async (args) => {
      const watch = await saveWatch({
        name: String(args.name ?? ""),
        target: String(args.target ?? ""),
        prompt: String(args.prompt ?? ""),
        pattern: String(args.pattern ?? ""),
        cooldownMs: typeof args.cooldownMs === "number" ? args.cooldownMs : undefined
      });
      return {
        ok: true,
        summary: `watch ${watch.id.slice(0, 8)}`,
        content:
          `Created "${watch.name}" watching ${watch.target}${watch.pattern ? ` on pages matching ${watch.pattern}` : ""}. ` +
          `When that text changes it starts a run, with a ${Math.round(watch.cooldownMs / 1000)}s cooldown. Manage it from the Ledger notebook.`,
        data: { watch }
      };
    }
  },
  {
    name: "watch_list",
    group: "schedule",
    description: "List page watches with their target, scope, state and last fire.",
    effects: "read",
    approval: "never",
    parameters: { type: "object", properties: {}, required: [] },
    handler: async () => {
      const watches = await listWatches();
      if (watches.length === 0) {
        return { ok: true, summary: "no watches", content: "No page watches are configured.", data: { watches: [] } };
      }
      const lines = watches.map(
        (watch) =>
          `- ${watch.id.slice(0, 8)} ${watch.name}: watch ${watch.target}${watch.pattern ? ` (${watch.pattern})` : ""}, ` +
          `${watch.enabled ? "enabled" : "disabled"}, cooldown ${Math.round(watch.cooldownMs / 1000)}s, ` +
          `last ${watch.lastFiredAt ? new Date(watch.lastFiredAt).toLocaleString() : "never"}`
      );
      return { ok: true, summary: `${watches.length} watches`, content: lines.join("\n"), data: { watches } };
    }
  },
  {
    name: "watch_update",
    group: "schedule",
    description: "Enable or disable a page watch by id. A disabled watch never fires.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Watch id from watch_list." },
        enabled: { type: "boolean", description: "true to arm it, false to pause it." }
      },
      required: ["id", "enabled"]
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("id is required.");
      const enabled = args.enabled === true;
      await setWatchEnabled(id, enabled);
      return {
        ok: true,
        summary: enabled ? "enabled" : "disabled",
        content: `Watch ${id} is now ${enabled ? "enabled" : "disabled"}.`,
        data: { id, enabled }
      };
    }
  },
  {
    name: "watch_delete",
    group: "schedule",
    description: "Remove a page watch permanently.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Watch id from watch_list." } },
      required: ["id"]
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("id is required.");
      await deleteWatch(id);
      return { ok: true, summary: `deleted ${id.slice(0, 8)}`, content: `Watch ${id} was removed.`, data: { id } };
    }
  }
];
