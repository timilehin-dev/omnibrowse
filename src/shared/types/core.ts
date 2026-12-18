// Core message, run and tool shapes shared by every bundle.

export type Role = "system" | "user" | "assistant" | "tool";

export type ToolEffect = "read" | "write" | "destructive" | "external";

export type ApprovalState = "not-required" | "pending" | "approved" | "denied" | "expired";

export type ToolOutcome = {
  ok: boolean;
  summary: string;
  content?: string;
  data?: unknown;
  error?: string;
  retryable?: boolean;
  ms?: number;
};

export type ToolPart = {
  type: "tool";
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "ok" | "error" | "denied";
  outcome?: ToolOutcome;
  approval: ApprovalState;
  startedAt: number;
  finishedAt?: number;
};

export type TextPart = { type: "text"; text: string };

export type Part = TextPart | ToolPart;

export type Message = {
  id: string;
  chatId: string;
  seq: number;
  role: "user" | "assistant";
  parts: Part[];
  createdAt: number;
  runId?: string;
  model?: string;
  usage?: { prompt: number; completion: number };
};

export type Chat = {
  id: string;
  title: string;
  /** Set when the user renames the chat, so auto-titling never overwrites it. */
  titleLocked?: boolean;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived: boolean;
  model?: string;
  messageCount: number;
};

export type RunStatus = "running" | "done" | "error" | "cancelled" | "budget" | "over-budget" | "drift";

/** Where a run was started. Unattended runs get the stricter safety rules. */
export type RunSource = "panel" | "schedule" | "task" | "trigger" | "omnibox" | "watch";

/**
 * A page watch: watch a selector (or a text pattern) on a matching page and
 * start a run when its text actually changes. The content observer detects the
 * change, debounces it, and this record keeps the cooldown, the last-seen text
 * and the fire history. Managed from the Ledger notebook.
 */

export type Run = {
  id: string;
  chatId: string;
  goal: string;
  status: RunStatus;
  model: string;
  startedAt: number;
  endedAt?: number;
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  taskId?: string;
  source?: RunSource;
  error?: string;
};
