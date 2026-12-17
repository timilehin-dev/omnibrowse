import type { ToolDefinition } from "../defs";
import { deleteTrigger, listTriggers, saveTrigger, setTriggerEnabled } from "../../runtime/triggers";

/** Event-driven scheduling: browser events that start a normal agent run. */
export const TOOLS: ToolDefinition[] = [
  {
    name: "trigger_create",
    group: "schedule",
    description:
      "Start a run automatically when a browser event happens: a navigation to a URL containing a pattern, a bookmark being added, or the browser becoming active after idle. Use it for watch-and-act work that a cron schedule cannot express. Every trigger has a cooldown (default 5 minutes) so a noisy event cannot flood runs.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label shown in the Ledger." },
        event: {
          type: "string",
          enum: ["navigation", "bookmark", "idle"],
          description: "Which browser event starts the run."
        },
        prompt: { type: "string", description: "A complete, self-contained instruction for the triggered run." },
        pattern: { type: "string", description: "For navigation/bookmark: a substring of the URL to match. Empty matches every URL." },
        cooldownMs: { type: "number", description: "Minimum gap between fires, 30s to 24h. Default 300000." }
      },
      required: ["name", "event", "prompt"]
    },
    handler: async (args) => {
      const event = String(args.event ?? "");
      if (!["navigation", "bookmark", "idle"].includes(event)) {
        throw new Error('event must be "navigation", "bookmark" or "idle".');
      }
      const trigger = await saveTrigger({
        name: String(args.name ?? ""),
        event: event as "navigation" | "bookmark" | "idle",
        prompt: String(args.prompt ?? ""),
        pattern: String(args.pattern ?? ""),
        cooldownMs: typeof args.cooldownMs === "number" ? args.cooldownMs : undefined
      });
      return {
        ok: true,
        summary: `trigger ${trigger.id.slice(0, 8)}`,
        content:
          `Created "${trigger.name}" for ${trigger.event}${trigger.pattern ? ` matching ${trigger.pattern}` : ""}. ` +
          `It will start a run with a ${Math.round(trigger.cooldownMs / 1000)}s cooldown. Manage it from the Ledger notebook.`,
        data: { trigger }
      };
    }
  },
  {
    name: "trigger_list",
    group: "schedule",
    description: "List browser-event triggers with their state, last fire and cooldown.",
    effects: "read",
    approval: "never",
    parameters: { type: "object", properties: {}, required: [] },
    handler: async () => {
      const triggers = await listTriggers();
      if (triggers.length === 0) {
        return { ok: true, summary: "no triggers", content: "No event triggers are configured.", data: { triggers: [] } };
      }
      const lines = triggers.map(
        (trigger) =>
          `- ${trigger.id.slice(0, 8)} ${trigger.name}: ${trigger.event}${trigger.pattern ? ` (${trigger.pattern})` : ""}, ` +
          `${trigger.enabled ? "enabled" : "disabled"}, cooldown ${Math.round(trigger.cooldownMs / 1000)}s, ` +
          `last ${trigger.lastFiredAt ? new Date(trigger.lastFiredAt).toLocaleString() : "never"}`
      );
      return { ok: true, summary: `${triggers.length} triggers`, content: lines.join("\n"), data: { triggers } };
    }
  },
  {
    name: "trigger_update",
    group: "schedule",
    description: "Enable or disable a browser-event trigger by id.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Trigger id from trigger_list." },
        enabled: { type: "boolean", description: "true to arm it, false to pause it." }
      },
      required: ["id", "enabled"]
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("id is required.");
      const enabled = args.enabled === true;
      await setTriggerEnabled(id, enabled);
      return {
        ok: true,
        summary: enabled ? "enabled" : "disabled",
        content: `Trigger ${id} is now ${enabled ? "enabled" : "disabled"}.`,
        data: { id, enabled }
      };
    }
  },
  {
    name: "trigger_delete",
    group: "schedule",
    description: "Remove a browser-event trigger permanently.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Trigger id from trigger_list." } },
      required: ["id"]
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("id is required.");
      await deleteTrigger(id);
      return { ok: true, summary: `deleted ${id.slice(0, 8)}`, content: `Trigger ${id} was removed.`, data: { id } };
    }
  }
];
