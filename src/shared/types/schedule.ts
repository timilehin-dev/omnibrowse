import type { RunStatus } from "./core";
// Scheduled jobs and detached task rows.

/* ------------------------------------------------------------------ */
/* Autonomy                                                            */
/* ------------------------------------------------------------------ */

export type Schedule =
  | { kind: "once"; at: number }
  | { kind: "interval"; everyMs: number }
  | { kind: "cron"; expr: string };

export type Job = {
  id: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  timezone: string;
  enabled: boolean;
  catchUp: "skip" | "once";
  /** Each job keeps its own transcript so runs stay inspectable. */
  chatId: string;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: RunStatus;
  runCount: number;
  failureCount: number;
};

export type TaskStatus = "queued" | "running" | "done" | "error" | "cancelled";

export type Task = {
  id: string;
  chatId: string;
  parentTaskId?: string;
  goal: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  result?: string;
  error?: string;
  depth: number;
  /** The run that produced this task's latest result, so it can be continued. */
  runId?: string;
  /** The run's own status; `budget` and `over-budget` are resumable stops. */
  runStatus?: RunStatus;
};
