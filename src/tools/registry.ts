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
import { TOOLS as CODE_TOOLS } from "./meta/code";
import { TOOLS as DOCUMENT_TOOLS } from "./impl/documents";
import { TOOLS as CDP_TOOLS } from "./impl/cdp";
import { TOOLS as BREADTH_TOOLS } from "./impl/breadth";
import { TOOLS as EXTRACT_TOOLS } from "./impl/extract";
import { schemaToPrompt, validateArgs } from "./schema";
import { classifyError, isRetryable, NEXT_STEP } from "./errors";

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
  system: "Toolbox discovery",
  mcp: "Tools from configured MCP servers",
  cdp: "Trusted input, file upload, page JS, PDF, accessibility tree — attaches the debugger",
  network: "Request log, response bodies, request blocking",
  storage: "Cookies, localStorage, site data",
  data: "Downloads, clipboard, artifacts",
  emulation: "Viewport, user agent, timezone, geolocation, throttling",
  history: "Browsing history, bookmarks, reading list",
  documents: "Read local attachments and documents found online"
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
  ...CODE_TOOLS,
  ...DOCUMENT_TOOLS,
  ...CDP_TOOLS,
  ...BREADTH_TOOLS,
  ...EXTRACT_TOOLS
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
  return [...ALL_TOOLS, ...DYNAMIC_TOOLS];
}

export function groupOf(tool: ToolDefinition): ToolGroup {
  if (tool.group) return tool.group;
  if (tool.name.startsWith("tab_") || tool.name === "navigate") return "tabs";
  return "page";
}

export const TOOL_BY_NAME = new Map<string, ToolDefinition>();

function rebuildToolIndex(): void {
  TOOL_BY_NAME.clear();
  for (const tool of registeredTools()) TOOL_BY_NAME.set(tool.name, tool);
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

export function searchTools(query: string): Array<{ name: string; group: ToolGroup; description: string }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const words = needle.split(/\s+/);
  return registeredTools().map((tool) => {
    const haystack = `${tool.name} ${tool.description}`.toLowerCase();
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
      description: entry.tool.description
    }));
}

export function isKnownTool(name: string): boolean {
  return TOOL_BY_NAME.has(name);
}

export function toolEffects(name: string): { effects: string; approval: "never" | "always" } {
  const tool = TOOL_BY_NAME.get(name);
  return { effects: tool?.effects ?? "write", approval: tool?.approval ?? "never" };
}

export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const started = Date.now();
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) {
    return {
      ok: false,
      summary: "unknown tool",
      content: `There is no tool named "${name}". Call toolbox_load if it belongs to a group you have not loaded.`,
      error: `unknown tool ${name}`
    };
  }

  const validation = validateArgs(tool.parameters, rawArgs);
  if (!validation.ok) {
    return {
      ok: false,
      summary: "invalid arguments",
      content: `${validation.error} Re-issue the call with corrected arguments.`,
      error: validation.error
    };
  }

  if (ctx.signal.aborted) {
    return { ok: false, summary: "cancelled", content: "The run was cancelled before this tool executed.", error: "cancelled" };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const timeoutMs = 45_000;
    const cancelled = new Promise<ToolOutcome>((resolve) => {
      onAbort = () =>
        resolve({
          ok: false,
          summary: "cancelled",
          content: `${name} was cancelled before it finished. The run was stopped by the user.`,
          error: "cancelled"
        });
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
    const outcome = await Promise.race([
      tool.handler(validation.value, ctx),
      new Promise<ToolOutcome>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, summary: "timeout", content: `${name} did not finish within ${timeoutMs / 1000}s.`, error: "timeout" }),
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
