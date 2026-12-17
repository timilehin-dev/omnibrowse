import type { ToolDefinition, ToolContext } from "../defs";
import type { Task, TaskStatus } from "../../shared/types";
import { db } from "../../lib/db";

/**
 * Detached task tools. They only work when the loop is running inside the
 * agent host, because spawning a run from inside a run cannot go through the
 * bus (chrome.runtime.sendMessage never echoes to the sender).
 */

const POLL_INTERVAL_MS = 400;
const MAX_WAIT_MS = 120_000;
/**
 * The tool executor races every handler against a 45s cap, so a wait never
 * blocks longer than this. A task that is still running can be polled again.
 */
const WAIT_BUDGET_MS = 40_000;

type TaskView = { id: string; status: string; result?: string; error?: string };

const TERMINAL: TaskStatus[] = ["done", "error", "cancelled"];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTerminal(status: string): boolean {
  return TERMINAL.some((value) => value === status);
}

async function readTask(ctx: ToolContext, taskId: string): Promise<TaskView | undefined> {
  if (ctx.host) {
    const fromHost = await ctx.host.getTask(taskId);
    if (fromHost) return fromHost;
  }
  const row = await db.get<Task>("tasks", taskId);
  if (!row) return undefined;
  return { id: row.id, status: row.status, result: row.result, error: row.error };
}

function waitBudget(timeoutMs: unknown): number {
  const requested = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 30_000;
  return Math.max(1_000, Math.min(requested, MAX_WAIT_MS, WAIT_BUDGET_MS));
}

async function pollTask(ctx: ToolContext, taskId: string, budgetMs: number): Promise<TaskView | undefined> {
  const deadline = Date.now() + budgetMs;
  let current = await readTask(ctx, taskId);
  while (current && !isTerminal(current.status) && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    current = await readTask(ctx, taskId);
  }
  return current;
}

function describeTask(task: TaskView): string {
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
const FANOUT_CEILING = 8;

/** The live fan-out width for this run's settings, clamped to [2, FANOUT_CEILING]. */
function fanoutWidth(settings: ToolContext["settings"]): number {
  const raw = (settings as { maxConcurrentDetached?: number } | undefined)?.maxConcurrentDetached;
  const value = Number.isFinite(raw as number) ? Math.round(raw as number) : 2;
  return Math.max(2, Math.min(FANOUT_CEILING, value));
}

async function startDetached(ctx: ToolContext, goal: string): Promise<{ taskId: string; chatId: string }> {
  return ctx.host!.startTask({ goal, parentTaskId: ctx.run.taskId });
}

async function startFanout(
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

const MISSING_HOST =
  "Detached tasks need the background agent host, and this run is not inside it. Tell the user to reload the extension, then retry. " +
  "If the request can be done inline, do it with the page tools instead.";

export const TOOLS: ToolDefinition[] = [
  {
    name: "task_create",
    group: "task",
    description:
      "Hand a self-contained goal to a detached background run that works in its own chat while you continue. Use it for long or independent side-quests (research, monitoring, bulk extraction). The goal must stand alone: the child cannot see this conversation.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "A complete, self-contained instruction. State the site, the outcome, and what to report back."
        },
        wait: {
          type: "boolean",
          description: "Block until the task finishes (up to the timeout) instead of returning its id immediately. Default false."
        },
        timeoutMs: {
          type: "number",
          description: "How long to wait when wait is true, in milliseconds. Default 30000, capped at 120000.",
          minimum: 1000,
          maximum: 120000
        }
      },
      required: ["goal"]
    },
    handler: async (args, ctx) => {
      const goal = String(args.goal ?? "").trim();
      if (!goal) {
        return {
          ok: false,
          summary: "missing goal",
          error: "goal is required",
          content: "task_create needs a goal. Describe the outcome the background run should produce, in full."
        };
      }
      if (!ctx.host) {
        return { ok: false, summary: "no background host", error: "host unavailable", content: MISSING_HOST };
      }

      let started: { taskId: string; chatId: string };
      try {
        started = await ctx.host.startTask({ goal, parentTaskId: ctx.run.taskId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          summary: "could not start task",
          error: message,
          content: `The task was not started: ${message}`
        };
      }

      const wantsWait = args.wait === true;
      if (!wantsWait) {
        return {
          ok: true,
          summary: `started ${started.taskId.slice(0, 8)}`,
          content: `Started background task ${started.taskId} in chat ${started.chatId}. It runs independently — poll it with task_status or task_wait, and keep working on your own goal meanwhile.`,
          data: { taskId: started.taskId, chatId: started.chatId, status: "queued" }
        };
      }

      const budget = waitBudget(args.timeoutMs);
      const task = await pollTask(ctx, started.taskId, budget);
      if (!task) {
        return {
          ok: false,
          summary: "task vanished",
          error: "task not found",
          content: `Task ${started.taskId} started but could not be read back. Check task_list.`,
          data: { taskId: started.taskId }
        };
      }

      if (!isTerminal(task.status)) {
        return {
          ok: true,
          summary: `still running ${task.status}`,
          content: `Task ${started.taskId} is still ${task.status} after ${Math.round(budget / 1000)}s. It keeps running in the background — call task_wait on it again, or continue and check later.`,
          data: { taskId: task.id, chatId: started.chatId, status: task.status }
        };
      }

      return {
        ok: task.status === "done",
        summary: `${task.status} ${task.id.slice(0, 8)}`,
        content: describeTask(task),
        error: task.status === "done" ? undefined : task.error ?? `task ${task.status}`,
        data: { taskId: task.id, chatId: started.chatId, status: task.status, result: task.result }
      };
    }
  },

  {
    name: "task_status",
    group: "task",
    description:
      "Check one detached task: its status, its result if it finished, or the error that stopped it. Use it after task_create without wait, or when a result is missing.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { taskId: { type: "string", description: "Task id returned by task_create." } },
      required: ["taskId"]
    },
    handler: async (args, ctx) => {
      const taskId = String(args.taskId ?? "").trim();
      if (!taskId) {
        return { ok: false, summary: "missing taskId", error: "taskId is required", content: "Pass the task id from task_create." };
      }

      const task = await readTask(ctx, taskId);
      if (!task) {
        return {
          ok: false,
          summary: "unknown task",
          error: "not found",
          content: `No task with id "${taskId}". Call task_list to see recent tasks.`
        };
      }

      return {
        ok: true,
        summary: `${taskId.slice(0, 8)} ${task.status}`,
        content: describeTask(task),
        data: task
      };
    }
  },

  {
    name: "task_list",
    group: "task",
    description:
      "List recent detached tasks, newest first, with status and the start of each goal. Use it when you lost a task id or want to see what is still running.",
    effects: "read",
    approval: "never",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      const tasks = (await db.all<Task>("tasks")).sort((a, b) => b.createdAt - a.createdAt).slice(0, 25);
      if (tasks.length === 0) {
        return { ok: true, summary: "no tasks", content: "No detached tasks have been created yet.", data: { tasks: [] } };
      }

      const lines = tasks.map((task) => {
        const tail = task.error ? ` — error: ${task.error}` : task.result ? ` — ${task.result.slice(0, 120)}` : "";
        return `- ${task.id} [${task.status}] depth ${task.depth} — ${task.goal.slice(0, 100)}${tail}`;
      });

      return {
        ok: true,
        summary: `${tasks.length} tasks`,
        content: `Recent tasks (newest first):\n${lines.join("\n")}`,
        data: { tasks }
      };
    }
  },

  {
    name: "task_cancel",
    group: "task",
    description:
      "Stop a detached task that is queued or running. Its chat and transcript stay; only the run stops. Cancelling an already finished task is a no-op.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: { taskId: { type: "string", description: "Task id to cancel." } },
      required: ["taskId"]
    },
    handler: async (args, ctx) => {
      const taskId = String(args.taskId ?? "").trim();
      if (!taskId) {
        return { ok: false, summary: "missing taskId", error: "taskId is required", content: "Pass the task id from task_list." };
      }
      if (!ctx.host) {
        return { ok: false, summary: "no background host", error: "host unavailable", content: MISSING_HOST };
      }

      const before = await readTask(ctx, taskId);
      if (!before) {
        return {
          ok: false,
          summary: "unknown task",
          error: "not found",
          content: `No task with id "${taskId}". Call task_list to see recent tasks.`
        };
      }
      if (isTerminal(before.status)) {
        return {
          ok: true,
          summary: `already ${before.status}`,
          content: `Task ${taskId} already finished (${before.status}); nothing to cancel.`,
          data: before
        };
      }

      await ctx.host.cancelTask(taskId);
      const after = (await readTask(ctx, taskId)) ?? before;

      return {
        ok: true,
        summary: `cancel requested`,
        content: `Cancellation sent for task ${taskId}. Status is now ${after.status}; the run stops at its next step.`,
        data: after
      };
    }
  },

  {
    name: "task_wait",
    group: "task",
    description:
      "Block until a detached task finishes or the wait budget runs out, then return its result. Use it when you genuinely need the child's output before continuing; otherwise keep working and poll later.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id returned by task_create." },
        timeoutMs: {
          type: "number",
          description: "Maximum time to block, in milliseconds. Default 30000, capped at 120000.",
          minimum: 1000,
          maximum: 120000
        }
      },
      required: ["taskId"]
    },
    handler: async (args, ctx) => {
      const taskId = String(args.taskId ?? "").trim();
      if (!taskId) {
        return { ok: false, summary: "missing taskId", error: "taskId is required", content: "Pass the task id from task_create." };
      }

      const budget = waitBudget(args.timeoutMs);
      const task = await pollTask(ctx, taskId, budget);
      if (!task) {
        return {
          ok: false,
          summary: "unknown task",
          error: "not found",
          content: `No task with id "${taskId}". Call task_list to see recent tasks.`
        };
      }

      if (!isTerminal(task.status)) {
        return {
          ok: true,
          summary: `still ${task.status}`,
          content: `Task ${taskId} is still ${task.status} after ${Math.round(budget / 1000)}s. It keeps running — call task_wait again, or do something else and check task_status later.`,
          data: task
        };
      }

      return {
        ok: task.status === "done",
        summary: `${task.status} ${taskId.slice(0, 8)}`,
        content: describeTask(task),
        error: task.status === "done" ? undefined : task.error ?? `task ${task.status}`,
        data: task
      };
    }
  },

  {
    name: "task_fanout",
    group: "task",
    description:
      "Split one goal into several independent sub-goals and run them as detached background runs, then report every result. Use it when a task is a genuinely parallel whole that does not need the parts to know about each other - \"check these five stores and compare\", \"extract the pricing from several pages\". Each sub-goal must be self-contained: the children cannot see this conversation. Send 2 to 8 sub-goals; every one gets a durable queued task and the host starts them as background slots free (at most \"Max background runs\" at once, default 2). Nothing is silently dropped - a narrow width only makes the fan-out take longer. Children still running when the wait budget ends are reported with their task ids so you can poll them with task_wait. Each child obeys the same autonomy and spend rules as any background run.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "The one goal being split, so the report names what was parallelised."
        },
        goals: {
          type: "array",
          description: "The self-contained sub-goals to run, 2 to 8, each a complete instruction a child can act on alone. All are queued; the host starts up to 'Max background runs' at a time.",
          items: { type: "string", description: "One complete, self-contained instruction." }
        },
        timeoutMs: {
          type: "number",
          description: "How long to wait for all of them to finish before reporting. Default 30000, capped at 120000.",
          minimum: 1000,
          maximum: 120000
        }
      },
      required: ["goal", "goals"]
    },
    handler: async (args, ctx) => {
      if (!ctx.host) {
        return { ok: false, summary: "no background host", error: "host unavailable", content: MISSING_HOST };
      }
      const goal = String(args.goal ?? "").trim();
      const width = fanoutWidth(ctx.settings);
      const goals = (Array.isArray(args.goals) ? args.goals : [])
        .map((entry) => String(entry ?? "").trim())
        .filter(Boolean)
        .slice(0, FANOUT_CEILING);
      if (goals.length < 2) {
        return {
          ok: false,
          summary: "need at least two sub-goals",
          error: "goals must have two or more entries",
          content: `task_fanout splits one goal into 2 to ${FANOUT_CEILING} self-contained sub-goals. Give at least two complete instructions the children can each act on alone.`
        };
      }

      const budget = waitBudget(args.timeoutMs);
      const { started, rows } = await startFanout(ctx, goals, budget);

      if (started.length < goals.length) {
        // Only an old host without a queue can reach this: the modern host
        // creates every task row up front. Report exactly what is missing.
        const missing = goals.slice(started.length);
        return {
          ok: false,
          summary: `started ${started.length} of ${goals.length}`,
          error: "fan-out partially started",
          content:
            `Only ${started.length} of ${goals.length} sub-goals could start (the host caps concurrent background runs at ${width}). ` +
            `Not started: ${missing.map((entry) => entry.slice(0, 80)).join(" | ")}. ` +
            'Retry those once a background run frees up, or raise "Max background runs" in Settings.',
          data: { started, rows, goal, missing }
        };
      }

      const queued = rows.filter((row) => row.status === "queued").length;
      const lines: string[] = [
        `Fan-out "${goal}": ${started.length} sub-goal${started.length === 1 ? "" : "s"} queued; ` +
          `${Math.min(width, started.length)} run at a time.`
      ];
      if (queued > 0) lines.push(`${queued} still queued behind the background-run limit.`);
      rows.forEach((row, index) => {
        const which = goals[index] ?? `sub-goal ${index + 1}`;
        const status = row.status;
        const tail = isTerminal(status)
          ? row.result
            ? `Result: ${row.result}`
            : row.error
              ? `Error: ${row.error}`
              : `Finished (${status}).`
          : status === "queued"
            ? `Queued, waiting for a background slot (${row.id}).`
            : `Still ${status} after ${Math.round(budget / 1000)}s - keep polling with task_wait (${row.id}).`;
        lines.push(`\n[${index + 1}] ${which.slice(0, 120)}\n  ${status.toUpperCase()}: ${tail}`);
      });

      const finished = rows.every((row) => isTerminal(row.status));
      const allDone = rows.every((row) => row.status === "done");
      return {
        ok: allDone,
        summary: finished ? (allDone ? "all done" : "finished with errors") : "still running",
        content: lines.join("\n"),
        data: { started, rows, goal }
      };
    }
  }
];
