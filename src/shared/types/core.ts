// Core message, run and tool shapes shared by every bundle.

import type { FinishReport } from "./finish";

export type ToolEffect = "read" | "write" | "destructive" | "external";

export type ApprovalState = "not-required" | "pending" | "approved" | "denied" | "expired";

export type ToolArtifactKind = "text" | "json" | "image" | "file";

/**
 * A compact pointer to a tool result whose full body lives in the artifacts
 * store. The id is content-addressed, so the same result read twice shares one
 * row. `bytes` is the UTF-8 size of the stored body, not the digest length.
 */
export type ToolArtifactRef = {
  id: string;
  kind: ToolArtifactKind;
  bytes: number;
  digest: string;
};

export type ToolOutcome = {
  ok: boolean;
  summary: string;
  content?: string;
  data?: unknown;
  error?: string;
  retryable?: boolean;
  ms?: number;
  /** Set when the full result was moved into the artifacts store. */
  artifact?: ToolArtifactRef;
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
  /** True on the one assistant message that carries the run's deliverable. */
  final?: boolean;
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
  /** Set when the run ended with an explicit finish report. */
  report?: FinishReport;
  /** Extra steps granted by a Continue action, on top of the current setting. */
  extraSteps?: number;
};
