// Resume runs that were left in flight when the host died.

import type { Run, RunStatus } from "../../shared/types";
import { busEvent, publish } from "../../shared/bus";
import { db } from "../../lib/db";
import { AgentSession } from "../agent";
import { sandboxDriver } from "../sandbox/driver";
import { lastAssistantText } from "./text";
import {
  eventsFor,
  notifyFinished,
  recordJobResult,
  refreshSettings,
  requestApproval,
  requestHandoff,
  rpc,
  sessions,
  settings,
  syncMcp
} from "./state";
import type { RunSource } from "./state";
import type { TaskManager } from "./tasks";

export function createResume(manager: TaskManager): { resumePendingRuns: () => Promise<void> } {
  const resuming = new Set<string>();
  let resumeScan: Promise<void> | null = null;

  async function resumeRun(run: Run): Promise<void> {
    const chatId = run.chatId;
    const source: RunSource = run.source ?? "panel";

    if (sessions.has(chatId) || resuming.has(chatId)) return;
    resuming.add(chatId);

    await refreshSettings();
    syncMcp(settings);

    let lastRun: Run | undefined;

    const session = new AgentSession({
      getSettings: () => settings,
      rpc,
      events: eventsFor(chatId, (run) => {
        lastRun = run;
      }),
      requestApproval: (request) => requestApproval(request, source),
      requestHandoff: (request, signal) => requestHandoff(request, source, signal),
      host: manager.bridge,
      source
    });

    sessions.set(chatId, session);
    sandboxDriver.bindContext(manager.buildSandboxContext(chatId, source));

    await publish(
      busEvent({ type: "notice", text: `Resuming interrupted run: ${run.goal.slice(0, 80) || "task"}` })
    );

    try {
      await session.resume(run);
    } finally {
      sessions.delete(chatId);
      resuming.delete(chatId);
    }

    const status: RunStatus = lastRun?.status ?? "error";
    await publish(busEvent({ type: "chat", chatId }));

    if (run.taskId) {
      const task = await db.get<import("../../shared/types").Task>("tasks", run.taskId);
      if (task && (task.status === "running" || task.status === "queued")) {
        task.status = manager.taskStatusFor(status);
        task.endedAt = Date.now();
        task.error = status === "error" ? lastRun?.error ?? `Run ended with status ${status}.` : undefined;
        task.result = status === "done" ? await lastAssistantText(chatId) : undefined;
        await db.put("tasks", task);
        await publish(busEvent({ type: "task", task }));
      }
    }

    if (run.taskId && source === "schedule") await recordJobResult(run.taskId, status);
    await notifyFinished(source, run.goal, status, lastRun?.error);
  }

  async function resumePendingRuns(): Promise<void> {
    if (resumeScan) return resumeScan;
    resumeScan = (async () => {
      let running: Run[] = [];
      try {
        running = (await db.all<Run>("runs")).filter((row) => row.status === "running");
      } catch (error) {
        console.warn("[host] could not list running runs", error);
        return;
      }
      if (running.length === 0) return;

      await publish(
        busEvent({
          type: "notice",
          text: `Resuming ${running.length} interrupted run${running.length === 1 ? "" : "s"} from where it left off.`,
        })
      );

      for (const run of running) {
        void resumeRun(run).catch((error: unknown) => {
          console.warn("[host] resume failed", run.id, error);
        });
      }
    })();
    try {
      await resumeScan;
    } finally {
      resumeScan = null;
    }
  }

  return { resumePendingRuns };
}
