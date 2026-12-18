// Resolve and run a skill.

import { getSkill } from "../../../runtime/skills/store";
import type { ToolDefinition } from "../../defs";
import { bumpUses, describeEmptySandboxResult, renderSkill } from "./helpers";
import { tool } from "../../defs";
import { toolOk, toolFail } from "../../defs";

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

export const SKILL_RUN_TOOLS: ToolDefinition[] = [
  tool("skill", "skill_run", "Resolve a skill into concrete instructions: fills {{param}} placeholders in the body and returns the procedure for you to execute with your normal tools. If the skill carries a code body, it is executed in the sandbox runner and its result is returned alongside the resolved procedure.", "read", "never", {
        name: { type: "string", description: "Skill name or id." },
        params: {
          type: "object",
          description: "Values for the skill's placeholders, e.g. { \"owner\": \"acme\", \"repo\": \"api\" }."
        }
      }, ["name"], async (args, ctx) => {
      const key = String(args.name ?? "").trim();
      if (!key) {
        return toolFail("missing name", "missing name", "skill_run needs a skill name or id.");
      }

      const found = await getSkill(key);
      if (!found) {
        return toolFail("no such skill", "not found", `No skill named "${key}". Use skill_list to see what exists.`);
      }

      const rawParams = args.params && typeof args.params === "object" ? (args.params as Record<string, unknown>) : {};
      const values: Record<string, string> = {};
      for (const [param, value] of Object.entries(rawParams)) {
        values[param] = typeof value === "string" ? value : JSON.stringify(value);
      }

      const missingRequired = found.params
        .filter((param) => param.required && !(param.name in values))
        .map((param) => param.name);
      if (missingRequired.length > 0) {
        return toolFail("missing parameters", `missing params: ${missingRequired.join(", ")}`, `skill_run for "${found.name}" needs: ${missingRequired.join(", ")}. Re-issue the call with a params object containing them.`);
      }

      const unresolved = new Set<string>();
      const body = (found.body || "").replace(PLACEHOLDER, (whole, param: string) => {
        if (param in values) return values[param];
        unresolved.add(param);
        return whole;
      });

      const skill = await bumpUses(found);

      // If the skill carries a code body and we are running inside the offscreen
      // host, execute it in the sandbox runner so the code path is live.
      const codeSection: string[] = [];
      if (found.code && ctx.host) {
        const codeResult = await ctx.host.runCode(found.code, values);
        if (codeResult.ok) {
          const dataText =
            typeof codeResult.data === "string"
              ? codeResult.data
              : JSON.stringify(codeResult.data ?? null, null, 2);
          codeSection.push(
            `Sandbox result: ${dataText}${codeResult.logs?.length ? `\nLogs:\n${codeResult.logs.join("\n")}` : ""}`
          );
          const empty = describeEmptySandboxResult(codeResult.data);
          if (empty) codeSection.push(`Note: ${empty}`);
        } else {
          codeSection.push(`Sandbox execution failed: ${codeResult.error}`);
        }
      } else if (found.code && !ctx.host) {
        codeSection.push(
          "This skill has a code body, but the sandbox runner is only available when the agent runs in the background host. Execute the procedural steps above with your normal tools instead."
        );
      }

      const notes: string[] = [];
      if (unresolved.size > 0) {
        notes.push(`Unfilled placeholders: ${[...unresolved].join(", ")}. Decide sensible values or ask the user.`);
      }
      notes.push(
        found.code && ctx.host
          ? "The sandbox result above is authoritative. Do not re-execute the code or duplicate its tool calls."
          : "Execute these steps with your normal tools, verifying after each action. Do not call skill_run again for the same skill."
      );

      const contentParts: string[] = [
        `Procedure "${skill.name}" (v${skill.version}), resolved with your parameters:\n\n${body}`
      ];
      if (codeSection.length > 0) contentParts.push(codeSection.join("\n"));
      contentParts.push(notes.join(" "));

      return toolOk(found.code && ctx.host ? `executed ${skill.name}` : `resolved ${skill.name}`, contentParts.join("\n\n"), {
          id: skill.id,
          name: skill.name,
          unresolved: [...unresolved],
          codeExecuted: Boolean(found.code && ctx.host)
        });
    }),
];
