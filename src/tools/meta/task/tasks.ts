// Create, inspect, list and cancel detached tasks.

import type { Task } from "../../../shared/types";
import { db } from "../../../lib/db";
import type { ToolDefinition } from "../../defs";
import { MISSING_HOST, describeTask, isTerminal, pollTask, readTask, startDetached, waitBudget } from "./helpers";

export const TASK_TOOLS: ToolDefinition[] = [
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
];
