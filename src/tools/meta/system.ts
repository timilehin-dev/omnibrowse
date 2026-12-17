import type { ToolDefinition, ToolGroup } from "../defs";
import type { SitePolicy } from "../../shared/types";
import { searchAudit } from "../../runtime/audit";

export const TOOLS: ToolDefinition[] = [
  {
    name: "toolbox_load",
    group: "system",
    description:
      "Mount an extra tool group for the rest of this run. Groups are listed in your system prompt. Load one before using a capability you do not currently have, for example network inspection, cookies, downloads, or trusted input.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        group: {
          type: "string",
          description: "Group to mount, e.g. cdp, network, storage, data, emulation, history."
        }
      },
      required: ["group"]
    },
    handler: async (args, ctx) => {
      const group = String(args.group ?? "").trim();
      const entries = ctx.toolbox.catalog();
      const match = entries.find((entry) => entry.group === group);

      if (!match) {
        const available = entries.filter((entry) => !entry.loaded).map((entry) => entry.group);
        throw new Error(
          `Unknown group "${group}". Not currently loaded: ${available.join(", ") || "(none)"}.`
        );
      }
      if (match.loaded) {
        return {
          ok: true,
          summary: `${group} already loaded`,
          content: `The ${group} group is already available: ${match.tools.join(", ")}.`,
          data: { group }
        };
      }

      ctx.toolbox.load(match.group as ToolGroup);
      return {
        ok: true,
        summary: `loaded ${group}`,
        content: `Loaded ${group} — ${match.description}. New tools: ${match.tools.join(", ")}. They are available from your next step.`,
        data: { group, tools: match.tools }
      };
    }
  },

  {
    name: "tool_search",
    group: "system",
    description:
      "Find tools by keyword when you are unsure what exists or which group holds it. Returns matching tools and mounts their groups so they can be called immediately.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'cookie', 'download pdf', 'screenshot', 'schedule'." }
      },
      required: ["query"]
    },
    handler: async (args, ctx) => {
      const query = String(args.query ?? "");
      const matches = ctx.toolbox.search(query);
      if (matches.length === 0) {
        return {
          ok: true,
          summary: "no matches",
          content: `No tool matches "${query}". Loaded groups: ${ctx.toolbox.mounted().join(", ")}.`,
          data: { matches: [] }
        };
      }

      const groups = [...new Set(matches.map((match) => match.group))];
      for (const group of groups) ctx.toolbox.load(group);

      const lines = matches.map((match) => `- ${match.name} [${match.group}] — ${match.description}`);
      return {
        ok: true,
        summary: `${matches.length} tools`,
        content: `${lines.join("\n")}\n\nTheir groups (${groups.join(", ")}) are now loaded.`,
        data: { matches }
      };
    }
  },

  {
    name: "site_policy",
    group: "system",
    description:
      "Inspect or change which websites the agent may automate. Use block for sites it must never touch, ask for sites that need confirmation, and allow to remove a restriction. The browser enforces block before any page tool runs, including in unattended schedules.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "set", "clear"],
          description: "list shows the current policies; set or clear changes one host."
        },
        host: { type: "string", description: "Hostname such as github.com. Not needed for list." },
        policy: {
          type: "string",
          enum: ["allow", "ask", "block"],
          description: "Required for set. block refuses all automation on the host."
        }
      },
      required: ["action"]
    },
    handler: async (args, ctx) => {
      const action = String(args.action ?? "list").trim();

      if (action === "list") {
        const { policies } = await ctx.rpc<{ policies: SitePolicy[] }>("site.policy.list");
        const lines = policies.length
          ? policies.map((row) => `${row.host} — ${row.policy}${row.notes ? ` (${row.notes})` : ""}`)
          : ["No site restrictions. Every host is currently allow."];
        return {
          ok: true,
          summary: `${policies.length} policies`,
          content: `Site automation policies:\n${lines.join("\n")}`,
          data: { policies }
        };
      }

      const host = String(args.host ?? "").trim();
      if (!host) {
        throw new Error('A host is required for "set" and "clear", e.g. github.com.');
      }

      if (action === "clear") {
        await ctx.rpc("site.policy.delete", { host });
        return {
          ok: true,
          summary: `cleared ${host}`,
          content: `${host} now uses the default policy (allow).`,
          data: { host }
        };
      }

      const policy = String(args.policy ?? "");
      if (!["allow", "ask", "block"].includes(policy)) {
        throw new Error('policy must be "allow", "ask" or "block".');
      }
      await ctx.rpc("site.policy.set", { host, policy });
      return {
        ok: true,
        summary: `${host} → ${policy}`,
        content:
          policy === "block"
            ? `${host} is now blocked. The browser will refuse every page action there, including in unattended runs.`
            : policy === "ask"
              ? `${host} now requires approval before each action. Unattended runs will be denied after the approval timeout.`
              : `${host} is allowed again.`,
        data: { host, policy }
      };
    }
  },
  {
    name: "audit_search",
    group: "system",
    description:
      "Search the durable, redacted action history. Use it when the user asks what the agent did, which tools it ran, whether an action failed, or to confirm a site was changed — the chat transcript is not a reliable audit trail after compaction.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to match in tool names or outcome summaries. Empty means recent history." },
        limit: { type: "number", description: "Maximum entries, up to 100. Default 20.", minimum: 1, maximum: 100 }
      },
      required: []
    },
    handler: async (args) => {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const entries = await searchAudit(query, limit);
      if (entries.length === 0) {
        return {
          ok: true,
          summary: "no audit entries",
          content: query ? `No recorded actions match "${query}".` : "No actions have been recorded yet.",
          data: { entries: [] }
        };
      }
      const lines = entries.map(
        (entry) => `- ${new Date(entry.at).toLocaleString()} ${entry.kind}:${entry.name} — ${entry.ok ? "ok" : "failed"} — ${entry.detail}`
      );
      return {
        ok: true,
        summary: `${entries.length} audit entries`,
        content: lines.join("\n"),
        data: { entries }
      };
    }
  }
];
