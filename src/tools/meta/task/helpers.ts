// Shared helpers for the detached task tools.

import type { Task, TaskStatus } from "../../../shared/types";
import { db } from "../../../lib/db";
import type { ToolContext } from "../../defs";

export const POLL_INTERVAL_MS = 400;
export const MAX_WAIT_MS = 120_000;
/**
 * The tool executor races every handler against a 45s cap, so a wait never
 * blocks longer than this. A task that is still running can be polled again.
 */
export const WAIT_BUDGET_MS = 40_000;

export type TaskView = { id: string; status: string; result?: string; error?: string };

export const TERMINAL: TaskStatus[] = ["done", "error", "cancelled"];

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTerminal(status: string): boolean {
  return TERMINAL.some((value) => value === status);
}

export async function readTask(ctx: ToolContext, taskId: string): Promise<TaskView | undefined> {
  if (ctx.host) {
    const fromHost = await ctx.host.getTask(taskId);
    if (fromHost) return fromHost;
  }
  const row = await db.get<Task>("tasks", taskId);
  if (!row) return undefined;
  return { id: row.id, status: row.status, result: row.result, error: row.error };
}

export function waitBudget(timeoutMs: unknown): number {
  const requested = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 30_000;
  return Math.max(1_000, Math.min(requested, MAX_WAIT_MS, WAIT_BUDGET_MS));
}

export async function pollTask(ctx: ToolContext, taskId: string, budgetMs: number): Promise<TaskView | undefined> {
  const deadline = Date.now() + budgetMs;
  let current = await readTask(ctx, taskId);
  while (current && !isTerminal(current.status) && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    current = await readTask(ctx, taskId);
  }
  return current;
}

export function describeTask(task: TaskView): string {
  const lines = [`Task ${task.id}: ${task.status}.`];
  if (task.result) lines.push(`Result:\n${task.result}`);
  if (task.error) lines.push(`Error: ${task.error}`);
  if (!task.result && !task.error && !isTerminal(task.status)) lines.push("It is still running in the background.");
  return lines.join("\n");
}

/**
 * A fan-out launches N detached background runs at once. The width is the user's
 * "Max background runs" setting (settings.maxConcurrentDetached), clamped to a
 * hard 8 so a typo can't spawn a flood; each child is a full agent run that
 * spends tokens and obeys the same autonomy policy. A panel parent isn't
 * counted against the cap, so it may fan out the full width.
 */
export const FANOUT_CEILING = 8;

/** The live fan-out width for this run's settings, clamped to [2, FANOUT_CEILING]. */
export function fanoutWidth(settings: ToolContext["settings"]): number {
  const raw = (settings as { maxConcurrentDetached?: number } | undefined)?.maxConcurrentDetached;
  const value = Number.isFinite(raw as number) ? Math.round(raw as number) : 2;
  return Math.max(2, Math.min(FANOUT_CEILING, value));
}

export async function startDetached(ctx: ToolContext, goal: string): Promise<{ taskId: string; chatId: string }> {
  return ctx.host!.startTask({ goal, parentTaskId: ctx.run.taskId });
}

export async function startFanout(
  ctx: ToolContext,
  goals: string[],
  budget: number
): Promise<{ started: string[]; rows: Array<{ id: string; status: string; result?: string; error?: string }> }> {
  // A queuing host creates every task row up front and starts them as slots
  // free — no sub-goal is lost to a narrow width. Older hosts get the legacy
  // all-at-once path, whose cap failures are reported rather than hidden.
  if (ctx.host?.enqueueTasks) {
    const created = await ctx.host.enqueueTasks({ goals, parentTaskId: ctx.run.taskId });
    const startedIds = created.map((entry) => entry.taskId);
    const polls = await Promise.all(startedIds.map((id) => pollTask(ctx, id, budget)));
    const rows = polls.map((view, index) =>
      view
        ? { id: view.id, status: view.status, result: view.result, error: view.error }
        : { id: startedIds[index] ?? "?", status: "queued" }
    );
    return { started: startedIds, rows };
  }

  const starts = await Promise.allSettled(goals.map((goal) => startDetached(ctx, goal)));
  const started: string[] = [];
  const rows: Array<{ id: string; status: string; result?: string; error?: string }> = [];
  for (const settle of starts) {
    if (settle.status === "fulfilled") {
      started.push(settle.value.taskId);
    }
  }
  // Wait for every task that did start.
  const polls = await Promise.all(started.map((id) => pollTask(ctx, id, budget)));
  for (const view of polls) {
    rows.push(view ? { id: view.id, status: view.status, result: view.result, error: view.error } : { id: "?", status: "unknown" });
  }
  return { started, rows };
}

export const MISSING_HOST =
  "Detached tasks need the background agent host, and this run is not inside it. Tell the user to reload the extension, then retry. " +
  "If the request can be done inline, do it with the page tools instead.";
