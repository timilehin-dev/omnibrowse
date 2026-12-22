// Tool contracts shared by the registry, the loop and every tool module.

import type { HandoffAction, HandoffRequest, Settings, ToolEffect, ToolOutcome } from "../../shared/types";
import type { ObjectSchema } from "../schema";

export type ToolGroup =
  | "page"
  | "tabs"
  | "task"
  | "schedule"
  | "memory"
  | "skill"
  | "system"
  | "mcp"
  | "cdp"
  | "network"
  | "storage"
  | "data"
  | "emulation"
  | "history"
  | "documents"
  | "extract";

export type ToolboxAccess = {
  load(group: ToolGroup): void;
  mounted(): ToolGroup[];
  catalog(): Array<{ group: ToolGroup; description: string; tools: string[]; loaded: boolean }>;
  search(query: string): Array<{ name: string; group: ToolGroup; description: string; score?: number }>;
};

/**
 * Present only when the loop runs inside the agent host. Tools that need to
 * spawn or inspect other runs (task_*) use this instead of messaging, because
 * chrome.runtime.sendMessage never delivers back to the sender.
 */
export type HostBridge = {
  startTask(input: { goal: string; parentTaskId?: string }): Promise<{ taskId: string; chatId: string }>;
  /**
   * Queue several detached runs at once. Every goal gets a durable `queued`
   * task row immediately; the host starts them as background slots free, so a
   * fan-out never silently drops sub-goals just because the width is narrow.
   * Older hosts may lack this — callers should fall back to startTask.
   */
  enqueueTasks?(input: {
    goals: string[];
    parentTaskId?: string;
  }): Promise<Array<{ taskId: string; chatId: string }>>;
  cancelTask(taskId: string): Promise<void>;
  getTask(taskId: string): Promise<{ id: string; status: string; result?: string; error?: string } | undefined>;
  /**
   * Execute JavaScript in the sandbox origin. The code receives `params`,
   * `call(tool, args)` (proxied to the agent's ToolContext), `console`, and
   * `sleep`. `call()` resolves with the tool's full outcome — read page text
   * from `.content` (the sandbox is an isolated blank origin with no DOM of
   * its own, so page data reaches it only through `call("page_text")` /
   * `call("page_eval")`). Returns the structured result plus any console output.
   */
  runCode(code: string, params?: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string; logs?: string[] }>;
};

export type ToolContext = {
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  settings: Settings;
  signal: AbortSignal;
  run: { id: string; chatId: string; taskId?: string; source?: import("../../shared/types").RunSource };
  toolbox: ToolboxAccess;
  host?: HostBridge;
  /** Pause for the user to complete a login/2FA/payment step in the tab. */
  requestHandoff?: (request: HandoffRequest, signal?: AbortSignal) => Promise<HandoffAction>;
};

export type ToolDefinition = {
  name: string;
  description: string;
  parameters: ObjectSchema;
  effects: ToolEffect;
  approval: "never" | "always";
  group?: ToolGroup;
  /** Per-call timeout. Defaults to 45s; long user handoffs override it. */
  timeoutMs?: number;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
};
