// Wait for and fan out detached tasks.

import type { ToolDefinition } from "../../defs";
import { FANOUT_CEILING, MISSING_HOST, WAIT_BUDGET_MS, describeTask, fanoutWidth, isTerminal, pollTask, startFanout, waitBudget } from "./helpers";

export const TASK_WAIT_TOOLS: ToolDefinition[] = [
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
