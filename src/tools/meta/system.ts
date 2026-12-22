import type { ToolDefinition, ToolGroup } from "../defs";
import type { HandoffRequest, SitePolicy } from "../../shared/types";
import { searchAudit } from "../../runtime/audit";
import { tool } from "../defs";
import { toolFail, toolOk } from "../defs";
import { inferToolGroups } from "../intent";

const HANDOFF_TIMEOUT_MS = 5 * 60_000;

export const TOOLS: ToolDefinition[] = [
  tool("system", "toolbox_load", "Mount an extra tool group for the rest of this run. Groups are listed in your system prompt. Load one before using a capability you do not currently have, for example network inspection, cookies, downloads, or trusted input.", "write", "always", {
        group: {
          type: "string",
          description: "Group to mount, e.g. cdp, network, storage, data, emulation, history."
        }
      }, ["group"], async (args, ctx) => {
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
        return toolOk(`${group} already loaded`, `The ${group} group is already available: ${match.tools.join(", ")}.`, { group });
      }

      ctx.toolbox.load(match.group as ToolGroup);
      return toolOk(`loaded ${group}`, `Loaded ${group} — ${match.description}. New tools: ${match.tools.join(", ")}. They are available from your next step.`, { group, tools: match.tools });
    }),

  tool("system", "handoff", "Pause this run when a login, 2FA or payment step needs the user. The user completes it in the tab, then the run resumes. Never ask for or accept credentials, codes or card details in the chat; navigate to the step and hand off.", "read", "never", {
        reason: {
          type: "string",
          enum: ["login", "2fa", "payment", "other"],
          description: "Why the user is needed: login, 2fa, payment or other."
        },
        instruction: {
          type: "string",
          description: "Short, concrete instruction for the user, e.g. Sign in, then continue. Do not include credentials."
        }
      }, ["reason", "instruction"], async (args, ctx) => {
      const reason = String(args.reason ?? "other") as HandoffRequest["reason"];
      const instruction = String(args.instruction ?? "").trim();
      if (!ctx.requestHandoff) {
        return toolFail("handoff unavailable", "no handoff channel", "This run cannot pause for a user handoff. Ask the user to run it from the side panel.");
      }
      const request: HandoffRequest = {
        id: crypto.randomUUID(),
        chatId: ctx.run.chatId,
        reason,
        instruction
      };
      const action = await ctx.requestHandoff(request, ctx.signal);
      if (action === "continue") {
        return toolOk("handoff complete", `The user completed the ${reason} step. Continue with the task; re-observe the page before acting.`, { requestId: request.id, action });
      }
      return toolFail("handoff cancelled", "the user did not complete the handoff", "The user cancelled or the handoff timed out. Ask what they would prefer before retrying, or report the blocker.", { requestId: request.id, action });
    }, HANDOFF_TIMEOUT_MS),

  tool("system", "tool_search", "Find tools by keyword when you are unsure what exists or which group holds it. Returns matching tools and mounts the strongest matching group so it can be called immediately.", "read", "never", {
        query: { type: "string", description: "Keywords, e.g. 'cookie', 'download pdf', 'screenshot', 'schedule'." }
      }, ["query"], async (args, ctx) => {
      const query = String(args.query ?? "");
      const matches = ctx.toolbox.search(query);
      if (matches.length === 0) {
        return toolOk("no matches", `No tool matches "${query}". Loaded groups: ${ctx.toolbox.mounted().join(", ")}.`, { matches: [] });
      }

      // A broad query can match several families. Mount one: the explicit
      // intent hint when it is present, otherwise the best-scoring match.
      const strongest = Math.max(...matches.map((match) => match.score ?? 1));
      const top = matches.filter((match) => (match.score ?? strongest) >= Math.max(1, strongest));
      const topGroups = [...new Set(top.map((match) => match.group))];
      const allGroups = [...new Set(matches.map((match) => match.group))];
      const hinted = inferToolGroups({ goal: query }).find((group) => allGroups.includes(group));
      const chosen = hinted ?? (topGroups[0] as ToolGroup);
      ctx.toolbox.load(chosen);

      const lines = matches.map((match) => `- ${match.name} [${match.group}] — ${match.description}`);
      const weaker = allGroups.filter((group) => group !== chosen);
      const tail = weaker.length
        ? `\n\nAlso matched ${weaker.join(", ")}; call toolbox_load if you need one of those.`
        : "";
      return toolOk(`${matches.length} tools`, `${lines.join("\n")}\n\nMounted (${chosen}).${tail}`, { matches, mounted: [chosen] });
    }),

  tool("system", "site_policy", "Inspect or change which websites the agent may automate. Use block for sites it must never touch, ask for sites that need confirmation, and allow to remove a restriction. The browser enforces block before any page tool runs, including in unattended schedules.", "destructive", "always", {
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
      }, ["action"], async (args, ctx) => {
      const action = String(args.action ?? "list").trim();

      if (action === "list") {
        const { policies } = await ctx.rpc<{ policies: SitePolicy[] }>("site.policy.list");
        const lines = policies.length
          ? policies.map((row) => `${row.host} — ${row.policy}${row.notes ? ` (${row.notes})` : ""}`)
          : ["No site restrictions. Every host is currently allow."];
        return toolOk(`${policies.length} policies`, `Site automation policies:\n${lines.join("\n")}`, { policies });
      }

      const host = String(args.host ?? "").trim();
      if (!host) {
        throw new Error('A host is required for "set" and "clear", e.g. github.com.');
      }

      if (action === "clear") {
        await ctx.rpc("site.policy.delete", { host });
        return toolOk(`cleared ${host}`, `${host} now uses the default policy (allow).`, { host });
      }

      const policy = String(args.policy ?? "");
      if (!["allow", "ask", "block"].includes(policy)) {
        throw new Error('policy must be "allow", "ask" or "block".');
      }
      await ctx.rpc("site.policy.set", { host, policy });
      return toolOk(`${host} → ${policy}`, policy === "block"
            ? `${host} is now blocked. The browser will refuse every page action there, including in unattended runs.`
            : policy === "ask"
              ? `${host} now requires approval before each action. Unattended runs will be denied after the approval timeout.`
              : `${host} is allowed again.`, { host, policy });
    }),
  tool("system", "audit_search", "Search the durable, redacted action history. Use it when the user asks what the agent did, which tools it ran, whether an action failed, or to confirm a site was changed — the chat transcript is not a reliable audit trail after compaction.", "read", "never", {
        query: { type: "string", description: "Words to match in tool names or outcome summaries. Empty means recent history." },
        limit: { type: "number", description: "Maximum entries, up to 100. Default 20.", minimum: 1, maximum: 100 }
      }, [], async (args) => {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const entries = await searchAudit(query, limit);
      if (entries.length === 0) {
        return toolOk("no audit entries", query ? `No recorded actions match "${query}".` : "No actions have been recorded yet.", { entries: [] });
      }
      const lines = entries.map(
        (entry) => `- ${new Date(entry.at).toLocaleString()} ${entry.kind}:${entry.name} — ${entry.ok ? "ok" : "failed"} — ${entry.detail}`
      );
      return toolOk(`${entries.length} audit entries`, lines.join("\n"), { entries });
    })
];
