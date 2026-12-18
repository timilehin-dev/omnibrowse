/**
 * Renders `docs/TOOLS.md` from the live registry.
 *
 * The registry is the single source of truth: every model-facing tool, its
 * group, effect, approval and facade ops come from the same definitions the
 * runtime mounts. `scripts/tools-doc.mjs` writes the file; `--check` compares
 * it so docs cannot drift.
 */

import { DEFAULT_GROUPS, GROUP_INFO, MODEL_TOOLS, TOOL_BY_NAME, groupOf } from "./registry";
import { OP_ARG_ALIASES, OPS_MAP } from "./ops";
import type { ToolDefinition } from "./defs/types";

export const TOOLS_DOC_PATH = "docs/TOOLS.md";

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function opsFor(tool: ToolDefinition): Record<string, string> | undefined {
  return (OPS_MAP as Record<string, Record<string, string>>)[tool.name];
}

function requiredArgsForOp(oldName: string): string[] {
  const old = TOOL_BY_NAME.get(oldName);
  if (!old) return [];
  const aliases = OP_ARG_ALIASES[oldName] ?? {};
  return (old.parameters.required ?? []).map((key) => aliases[key] ?? key);
}

function requiredList(keys: string[]): string {
  return keys.length > 0 ? keys.map((key) => `\`${key}\``).join(", ") : "—";
}

export function renderToolsDoc(): string {
  const lines: string[] = [];
  const defaults = new Set(DEFAULT_GROUPS);

  lines.push("# Model-facing tools");
  lines.push("");
  lines.push("Generated from the tool registry by `node scripts/tools-doc.mjs`. Do not edit by hand.");
  lines.push("");
  lines.push(
    `${MODEL_TOOLS.length} tools. Groups marked as mounted by default are present on every request; the rest are one \`toolbox_load\` away.`
  );
  lines.push("");
  lines.push("| Tool | Group | Effect | Approval | Mounted by default |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const tool of MODEL_TOOLS) {
    const group = groupOf(tool);
    lines.push(
      `| \`${tool.name}\` | \`${group}\` | \`${tool.effects}\` | \`${tool.approval}\` | ${defaults.has(group) ? "yes" : "no"} |`
    );
  }

  for (const tool of MODEL_TOOLS) {
    const group = groupOf(tool);
    const ops = opsFor(tool);
    lines.push("");
    lines.push(`## \`${tool.name}\``);
    lines.push("");
    lines.push(`**Group:** \`${group}\` — ${cell(GROUP_INFO[group])}`);
    lines.push("");
    lines.push(
      `**Effect:** \`${tool.effects}\` · **Approval:** \`${tool.approval}\` · **Mounted by default:** ${defaults.has(group) ? "yes" : "no"}`
    );
    lines.push("");
    lines.push(cell(tool.description));
    lines.push("");

    if (ops) {
      const opNames = Object.keys(ops);
      lines.push(`**Required args:** \`op\`, plus the per-op arguments below.`);
      lines.push("");
      lines.push("| Op | Required args |");
      lines.push("| --- | --- |");
      for (const op of opNames) {
        lines.push(`| \`${op}\` | ${requiredList(requiredArgsForOp(ops[op] ?? ""))} |`);
      }
    } else {
      lines.push(`**Required args:** ${requiredList(tool.parameters.required ?? [])}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export type ToolsDocStatus = { ok: true } | { ok: false; reason: "missing" | "stale" };

export function toolsDocStatus(current: string | null): ToolsDocStatus {
  if (current === null) return { ok: false, reason: "missing" };
  return current === renderToolsDoc() ? { ok: true } : { ok: false, reason: "stale" };
}
