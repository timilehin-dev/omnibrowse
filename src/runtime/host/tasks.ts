// Detached task creation, queuing and the host bridge.

import type { Chat, Run, RunStatus, Task, TaskStatus } from "../../shared/types";
import { busEvent, publish } from "../../shared/bus";
import { chatStore, db } from "../../lib/db";
import type { HostBridge, ToolContext } from "../../tools/defs";
import { fallbackTitle } from "../title";
import { sandboxDriver } from "../sandbox/driver";
import { lastAssistantText } from "./text";
import { newId, rpc, sessions, settings } from "./state";
import type { RunSource } from "./state";

const DETACHED_CEILING = 8;
const detached = new Set<string>();
const taskQueue: string[] = [];
let claimedSlots = 0;

function detachedLimit(): number {
  const raw = settings.maxConcurrentDetached;
  const value = Number.isFinite(raw) ? Math.round(raw as number) : 2;
  return Math.max(2, Math.min(DETACHED_CEILING, value));
}

function taskStatusFor(status: RunStatus): TaskStatus {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  return "error";
}

function buildSandboxContext(chatId: string, source: RunSource): ToolContext {
  const run = {
    id: `sandbox-${chatId}-${Date.now().toString(36)}`,
    chatId,
    source
  } as ToolContext["run"];

  return {
    rpc,
    settings,
    signal: new AbortController().signal,
    run,
    toolbox: {
      load: () => {},
      mounted: () => ["page", "tabs", "skill"],
      catalog: () => [],
      search: () => []
    }
  };
}

async function createDetachedTask(goal: string, parentTaskId?: string): Promise<{ task: Task; chatId: string }> {
  const now = Date.now();
  const chat: Chat = {
    id: newId(),
    title: fallbackTitle(goal) || "Background task",
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    messageCount: 0,
    model: settings.model
  };
  await chatStore.save(chat);

  const parent = parentTaskId ? await db.get<Task>("tasks", parentTaskId) : undefined;
  const task: Task = {
    id: newId(),
    chatId: chat.id,
    parentTaskId,
    goal,
    status: "queued",
    createdAt: now,
    depth: parent ? parent.depth + 1 : 0
  };
  await db.put("tasks", task);
  await publish(busEvent({ type: "task", task }));
  return { task, chatId: chat.id };
}

export type TaskManager = {
  bridge: HostBridge;
  pumpDetached: () => void;
  buildSandboxContext: (chatId: string, source: RunSource) => ToolContext;
  taskStatusFor: (status: RunStatus) => TaskStatus;
  /** Mark a task running again before a Continue action resumes its run. */
  markTaskRunning: (taskId: string) => Promise<boolean>;
  /** Persist a finished run's status/result onto its task row. */
  settleTask: (taskId: string, status: RunStatus, run: Run | null) => Promise<void>;
};

export function createTaskManager(startRun: (input: {
  chatId: string;
  text: string;
  source?: RunSource;
  jobId?: string;
  taskId?: string;
}) => Promise<{ run: import("../../shared/types").Run | null; error?: string }>): TaskManager {
  async function markTaskRunning(taskId: string): Promise<boolean> {
    const task = await db.get<Task>("tasks", taskId);
    if (!task || task.status === "cancelled") return false;
    task.status = "running";
    task.startedAt = task.startedAt ?? Date.now();
    task.endedAt = undefined;
    task.error = undefined;
    task.result = undefined;
    task.runStatus = "running";
    await db.put("tasks", task);
    await publish(busEvent({ type: "task", task }));
    return true;
  }

  async function settleTask(taskId: string, status: RunStatus, run: Run | null): Promise<void> {
    const task = await db.get<Task>("tasks", taskId);
    if (!task || task.status === "cancelled") return;
    task.status = taskStatusFor(status);
    task.runStatus = status;
    if (run?.id) task.runId = run.id;
    task.endedAt = Date.now();
    task.error =
      status === "done" || status === "cancelled"
        ? undefined
        : run?.error ?? `Run ended with status ${status}.`;
    task.result = status === "done" ? await lastAssistantText(task.chatId) : undefined;
    await db.put("tasks", task);
    await publish(busEvent({ type: "task", task }));
  }

  async function runDetachedTask(task: Task): Promise<void> {
    try {
      task.status = "running";
      task.runStatus = "running";
      task.startedAt = Date.now();
      task.endedAt = undefined;
      task.error = undefined;
      await db.put("tasks", task);
      await publish(busEvent({ type: "task", task }));

      const started = await startRun({ chatId: task.chatId, text: task.goal, source: "task", taskId: task.id });
      await settleTask(task.id, started.run?.status ?? "error", started.run ?? null);
    } catch (error) {
      console.warn("[host] detached task failed", task.id, error);
      const message = error instanceof Error ? error.message : String(error);
      task.status = "error";
      task.runStatus = "error";
      task.endedAt = Date.now();
      task.error = message;
      await db.put("tasks", task);
      await publish(busEvent({ type: "task", task }));
    }
  }

  function pumpDetached(): void {
    while (taskQueue.length > 0 && detached.size + claimedSlots < detachedLimit()) {
      const taskId = taskQueue.shift()!;
      claimedSlots += 1;
      void (async () => {
        try {
          const task = await db.get<Task>("tasks", taskId);
          if (!task || task.status === "cancelled") return;
          detached.add(taskId);
          await runDetachedTask(task);
        } catch (error) {
          console.warn("[host] queued task failed", taskId, error);
        } finally {
          detached.delete(taskId);
          claimedSlots -= 1;
          pumpDetached();
        }
      })();
    }
  }

  const bridge: HostBridge = {
    async runCode(code, params) {
      return sandboxDriver.runCode(code, params);
    },

    async startTask({ goal, parentTaskId }) {
      const limit = detachedLimit();
      if (detached.size + claimedSlots >= limit) {
        throw new Error(
          `Too many detached tasks are already running (limit ${limit}). Wait for one to finish, or cancel one with task_cancel. If you want more to run at once, raise "Max background runs" in Settings.`
        );
      }

      const { task, chatId } = await createDetachedTask(goal, parentTaskId);
      detached.add(task.id);
      void runDetachedTask(task).finally(() => {
        detached.delete(task.id);
        pumpDetached();
      });

      return { taskId: task.id, chatId };
    },

    async enqueueTasks({ goals, parentTaskId }) {
      const created: Array<{ taskId: string; chatId: string }> = [];
      for (const goal of goals) {
        const { task, chatId } = await createDetachedTask(goal, parentTaskId);
        taskQueue.push(task.id);
        created.push({ taskId: task.id, chatId });
      }
      pumpDetached();
      return created;
    },

    async cancelTask(taskId) {
      const queuedIndex = taskQueue.indexOf(taskId);
      if (queuedIndex >= 0) taskQueue.splice(queuedIndex, 1);
      const task = await db.get<Task>("tasks", taskId);
      if (!task) return;

      sessions.get(task.chatId)?.cancel();

      if (task.status === "queued" || task.status === "running") {
        task.status = "cancelled";
        task.endedAt = Date.now();
        await db.put("tasks", task);
        await publish(busEvent({ type: "task", task }));
      }
    },

    async getTask(taskId) {
      const task = await db.get<Task>("tasks", taskId);
      if (!task) return undefined;
      return { id: task.id, status: task.status, result: task.result, error: task.error };
    }
  };

  return { bridge, pumpDetached, buildSandboxContext, taskStatusFor, markTaskRunning, settleTask };
}
