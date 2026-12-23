import type { ToolOutcome } from "../shared/types";
import { describeError } from "../shared/protocol";
import { TOOLS as PAGE_TOOLS, type ToolContext, type ToolDefinition, type ToolGroup } from "./defs";
import { TOOLS as SCHEDULE_TOOLS } from "./meta/schedule";
import { TOOLS as TRIGGER_TOOLS } from "./meta/trigger";
import { TOOLS as WATCH_TOOLS } from "./meta/watch";
import { TOOLS as TASK_TOOLS } from "./meta/task";
import { TOOLS as PLAN_TOOLS } from "./meta/plan";
import { TOOLS as MEMORY_TOOLS } from "./meta/memory";
import { TOOLS as SKILL_TOOLS } from "./meta/skill";
import { TOOLS as SYSTEM_TOOLS } from "./meta/system";
import { TOOLS as FINISH_TOOLS } from "./meta/finish";
import { TOOLS as CODE_TOOLS } from "./meta/code";
import { TOOLS as DOCUMENT_TOOLS } from "./impl/documents";
import { TOOLS as CDP_TOOLS } from "./impl/cdp";
import { TOOLS as BREADTH_TOOLS } from "./impl/breadth";
import { TOOLS as EXTRACT_TOOLS } from "./impl/extract";
import { schemaToPrompt, validateArgs } from "./schema";
import { classifyError, isRetryable, NEXT_STEP } from "./errors";
import { toolFail } from "./defs";
import { capabilityRefusal } from "./capabilities";
import { buildOps, OPS, OPS_MAP, OLD_TO_OP, OLD_TO_FACADE } from "./ops";

export { OPS, OPS_MAP, OLD_TO_OP, OLD_TO_FACADE };

export type OpenAITool = {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
};

export const GROUP_INFO: Record<ToolGroup, string> = {
  page: "Read and act on the current page",
  tabs: "Tabs and navigation",
  task: "Detached background runs and subagents",
  schedule: "Cron jobs and recurring runs",
  memory: "Long-term memory across sessions",
  skill: "Reusable procedures",
  system: "Toolbox discovery and run completion",
  mcp: "Tools from configured MCP servers",
  cdp: "Trusted input, file upload, page JS, PDF, accessibility tree — attaches the debugger",
  network: "Request log, response bodies, request blocking",
  storage: "Cookies, localStorage, site data",
  data: "Downloads, clipboard, artifacts",
  emulation: "Viewport, user agent, timezone, geolocation, throttling",
  history: "Browsing history, bookmarks, reading list",
  documents: "Read local attachments and documents found online",
  extract: "Typed row extraction from page text or documents"
};

export const ALL_TOOLS: ToolDefinition[] = [
  ...PAGE_TOOLS,
  ...SCHEDULE_TOOLS,
  ...TRIGGER_TOOLS,
  ...WATCH_TOOLS,
  ...TASK_TOOLS,
  ...PLAN_TOOLS,
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...SYSTEM_TOOLS,
  ...FINISH_TOOLS,
  ...CODE_TOOLS,
  ...DOCUMENT_TOOLS,
  ...CDP_TOOLS,
  ...BREADTH_TOOLS,
  ...EXTRACT_TOOLS
];

/**
 * Old definitions stay reachable for aliases, tests and the deletion follow-up.
 * Facades are built only after this map exists, so `ops.ts` never imports the
 * registry (which would create a cycle).
 */
const OLD_TOOL_BY_NAME = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));
buildOps((name) => OLD_TOOL_BY_NAME.get(name));

/** Model-facing built-ins: one facade per domain, plus the direct finish tool. */
export const MODEL_TOOLS: ToolDefinition[] = [
  ...OPS,
  ...ALL_TOOLS.filter((tool) => tool.name === "finish")
];

/** Mounted on every request. Everything else is one toolbox_load away. */
export const DEFAULT_GROUPS: ToolGroup[] = [
  "page",
  "tabs",
  "system",
  "task",
  "schedule",
  "memory",
  "skill",
  "documents",
  "data",
  "extract",
  "mcp"
];

/**
 * Tools registered at runtime — currently MCP server tools. They join the same
 * lookup, catalog and schema paths as the built-in tools.
 */
const DYNAMIC_TOOLS: ToolDefinition[] = [];

export function registerDynamicTools(tools: ToolDefinition[]): void {
  for (const tool of tools) {
    const index = DYNAMIC_TOOLS.findIndex((existing) => existing.name === tool.name);
    if (index >= 0) DYNAMIC_TOOLS[index] = tool;
    else DYNAMIC_TOOLS.push(tool);
  }
  rebuildToolIndex();
}

export function clearDynamicTools(): void {
  DYNAMIC_TOOLS.length = 0;
  rebuildToolIndex();
}

function registeredTools(): ToolDefinition[] {
  return [...MODEL_TOOLS, ...DYNAMIC_TOOLS];
}

export function groupOf(tool: ToolDefinition): ToolGroup {
  if (tool.group) return tool.group;
  if (tool.name.startsWith("tab_") || tool.name === "navigate") return "tabs";
  return "page";
}

export const TOOL_BY_NAME = new Map<string, ToolDefinition>();

function rebuildToolIndex(): void {
  TOOL_BY_NAME.clear();
  // Old names stay callable as aliases; facade names are what the model sees.
  for (const tool of ALL_TOOLS) TOOL_BY_NAME.set(tool.name, tool);
  for (const tool of OPS) TOOL_BY_NAME.set(tool.name, tool);
  for (const tool of DYNAMIC_TOOLS) TOOL_BY_NAME.set(tool.name, tool);
}
rebuildToolIndex();

export function allGroups(): ToolGroup[] {
  return Object.keys(GROUP_INFO) as ToolGroup[];
}

export function toolsInGroup(group: ToolGroup): ToolDefinition[] {
  return registeredTools().filter((tool) => groupOf(tool) === group);
}

export function toOpenAITools(mounted: Iterable<ToolGroup>): OpenAITool[] {
  const set = new Set(mounted);
  return registeredTools().filter((tool) => set.has(groupOf(tool))).map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  }));
}

export function toolPromptIndex(mounted: Iterable<ToolGroup>): string {
  const set = new Set(mounted);
  return registeredTools().filter((tool) => set.has(groupOf(tool)))
    .map((tool) => schemaToPrompt(tool.name, tool.description, tool.parameters))
    .join("\n");
}

export function catalog(mounted: Iterable<ToolGroup>): Array<{
  group: ToolGroup;
  description: string;
  tools: string[];
  loaded: boolean;
}> {
  const set = new Set(mounted);
  return allGroups()
    .map((group) => ({
      group,
      description: GROUP_INFO[group],
      tools: toolsInGroup(group).map((tool) => tool.name),
      loaded: set.has(group)
    }))
    .filter((entry) => entry.tools.length > 0);
}

export function toolCatalogPrompt(mounted: Iterable<ToolGroup>): string {
  const entries = catalog(mounted);
  const loaded = entries.filter((entry) => entry.loaded).map((entry) => entry.group);
  const pending = entries.filter((entry) => !entry.loaded);
  const lines = [`Loaded: ${loaded.join(", ") || "(none)"}.`];
  if (pending.length > 0) {
    lines.push("Loadable with toolbox_load(group):");
    for (const entry of pending) {
      lines.push(`- ${entry.group} — ${entry.description} (${entry.tools.length} tools)`);
    }
  }
  return lines.join("\n");
}

function opSearchText(tool: ToolDefinition): string {
  const ops = OPS_MAP[tool.name as keyof typeof OPS_MAP];
  if (!ops) return "";
  return Object.entries(ops)
    .map(([op, oldName]) => {
      const old = OLD_TOOL_BY_NAME.get(oldName);
      return `${op} ${oldName} ${old?.description ?? ""}`;
    })
    .join(" ");
}

export function searchTools(query: string): Array<{ name: string; group: ToolGroup; description: string }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const words = needle.split(/\s+/);
  return registeredTools().map((tool) => {
    // Facades also match their op names and the old capability descriptions, so
    // "cookie" or "page_snapshot" still reaches the facade that owns it.
    const haystack = `${tool.name} ${tool.description} ${opSearchText(tool)}`.toLowerCase();
    let score = 0;
    for (const word of words) if (haystack.includes(word)) score += 1;
    if (tool.name.toLowerCase().includes(needle)) score += 3;
    return { tool, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((entry) => ({
      name: entry.tool.name,
      group: groupOf(entry.tool),
      description: entry.tool.description,
      score: entry.score
    }));
}

export type ToolTarget = {
  /** Facade the call went through, or null for a direct or old tool name. */
  facade: string | null;
  /** Op inside that facade, or null when no valid op was supplied. */
  op: string | null;
  /** The old tool that will actually run. */
  target: string;
};

/**
 * Work out which old tool a call will reach. Policy is per-op, so a facade call
 * must be judged by the op it names — otherwise `memory({op:"list"})` inherits
 * the effects of `memory_delete`. Anything that is not a facade call, or a
 * facade call without a known op, resolves to the name itself, which keeps the
 * facade's conservative whole-family fallback.
 */
export function resolveToolTarget(name: string, args?: unknown): ToolTarget {
  const ops = Object.hasOwn(OPS_MAP, name) ? OPS_MAP[name as keyof typeof OPS_MAP] : undefined;
  const op = args !== null && typeof args === "object" ? (args as Record<string, unknown>).op : undefined;
  if (ops && typeof op === "string" && Object.hasOwn(ops, op)) {
    return { facade: name, op, target: ops[op] };
  }
  return { facade: null, op: null, target: name };
}

export function toolEffects(name: string, args?: unknown): { effects: string; approval: "never" | "always" } {
  const tool = TOOL_BY_NAME.get(resolveToolTarget(name, args).target);
  return { effects: tool?.effects ?? "write", approval: tool?.approval ?? "never" };
}

export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const started = Date.now();
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) {
    return toolFail("unknown tool", `unknown tool ${name}`, `There is no tool named "${name}". Call toolbox_load if it belongs to a group you have not loaded.`);
  }

  const validation = validateArgs(tool.parameters, rawArgs);
  if (!validation.ok) {
    return toolFail("invalid arguments", validation.error, `${validation.error} Re-issue the call with corrected arguments.`);
  }

  const target = resolveToolTarget(name, validation.value).target;
  const refusal = capabilityRefusal(target, ctx.settings);
  if (refusal) {
    return toolFail("capability disabled", refusal, `${refusal} Ask the user to change it in Settings → Capabilities.`);
  }

  if (ctx.signal.aborted) {
    return toolFail("cancelled", "cancelled", "The run was cancelled before this tool executed.");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const timeoutMs = tool.timeoutMs ?? 45_000;
    const cancelled = new Promise<ToolOutcome>((resolve) => {
      onAbort = () =>
        resolve(toolFail("cancelled", "cancelled", `${name} was cancelled before it finished. The run was stopped by the user.`));
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
    const outcome = await Promise.race([
      tool.handler(validation.value, ctx),
      new Promise<ToolOutcome>((resolve) => {
        timer = setTimeout(
          () => resolve(toolFail("timeout", "timeout", `${name} did not finish within ${timeoutMs / 1000}s.`)),
          timeoutMs
        );
      }),
      cancelled
    ]);
    return { ...outcome, ms: Date.now() - started };
  } catch (error) {
    const message = describeError(error);
    const cls = classifyError(error);
    const nextStep = NEXT_STEP[cls];
    return {
      ok: false,
      summary: `failed (${cls})`,
      content: `${name} failed (${cls}): ${message}\nNext: ${nextStep}`,
      error: message,
      retryable: isRetryable(cls),
      ms: Date.now() - started
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
  }
}
