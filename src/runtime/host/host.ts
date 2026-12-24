// The agent host. Lives in the offscreen document so runs survive the side
// panel closing. It owns every AgentSession, relays events onto the bus, and
// is the only place that can spawn runs from inside a run (via HostBridge),
// because chrome.runtime.sendMessage never delivers back to its sender.

import { AgentSession } from "../agent";
import { busEvent, busRequest, publish } from "../../shared/bus";
import { runStore } from "../../lib/db";
import type { Run, RunStatus } from "../../shared/types";
import type { HostBridge } from "../../tools/defs";
import { sandboxDriver } from "../sandbox/driver";
import { seedStarterSkills } from "../skills/seed";
import { loadPendingLearningReviews } from "../learning";
import {
  maybeExtractLearning,
  dismissLearningReview,
  dismissMemoryReview,
  dismissSkillReview,
  saveLearningReview,
  saveMemoryReview,
  saveSkillReview
} from "./extraction";
import { maybeTitleChat } from "./titles";
import {
  eventsFor,
  newId,
  notifyFinished,
  recordJobResult,
  refreshSettings,
  requestApproval,
  requestHandoff,
  rpc,
  sessions,
  pendingApprovals,
  pendingHandoffs,
  settings,
  syncMcp
} from "./state";
import type { RunSource } from "./state";
import { createTaskManager } from "./tasks";
import { createResume } from "./resume";
import { createBusHandler } from "./bus";

type StartRunInput = {
  chatId: string;
  text: string;
  source?: RunSource;
  jobId?: string;
  taskId?: string;
};

type StartRunResult = { run: Run | null; error?: string };

async function startRun(input: StartRunInput): Promise<StartRunResult> {
  const chatId = input.chatId;
  const source: RunSource = input.source ?? "panel";

  if (sessions.has(chatId)) {
    await publish(
      busEvent({ type: "notice", text: "A run is already in progress in this chat. Wait for it to finish, or stop it first." })
    );
    return { run: null, error: "run already in progress" };
  }

  await refreshSettings();
  syncMcp(settings);

  let lastRun: Run | undefined;
  let startError = "";

  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events: eventsFor(chatId, (run) => {
      if (input.taskId && run.taskId === undefined) {
        run.taskId = input.taskId;
        void runStore.save(run);
      }
      lastRun = run;
    }),
    requestApproval: (request) => requestApproval(request, source),
    requestHandoff: (request, signal) => requestHandoff(request, source, signal),
    host: bridge,
    source
  });

  sessions.set(chatId, session);
  sandboxDriver.bindContext(buildSandboxContext(chatId, source));

  try {
    await session.send(chatId, input.text);
  } catch (error) {
    startError = error instanceof Error ? error.message : String(error);
    console.warn("[host] run could not start", error);
    await publish(busEvent({ type: "notice", text: startError }));
    await publish(busEvent({ type: "status", chatId, status: "idle" }));
  } finally {
    sessions.delete(chatId);
  }

  const run = lastRun ?? null;
  const status: RunStatus = run?.status ?? "error";
  const error = run?.error ?? (startError || undefined);

  await publish(busEvent({ type: "chat", chatId }));

  if (source === "schedule" && input.jobId) await recordJobResult(input.jobId, status);
  await notifyFinished(source, input.text, status, error);

  if (run && status === "done") void maybeTitleChat(chatId, input.text, settings);
  if (run) void maybeExtractLearning(run, status, settings);

  return { run, error };
}

async function continueRun(input: { chatId: string; runId: string }): Promise<StartRunResult> {
  const { chatId, runId } = input;
  const stop = async (text: string, error: string, run: Run | null = null): Promise<StartRunResult> => {
    await publish(busEvent({ type: "notice", text }));
    await publish(busEvent({ type: "status", chatId, status: "idle" }));
    await publish(busEvent({ type: "chat", chatId }));
    return { run, error };
  };

  if (sessions.has(chatId)) {
    return stop("A run is already in progress in this chat. Wait for it to finish, or stop it first.", "run already in progress");
  }

  const run = await runStore.get(runId).catch(() => undefined);
  if (!run || run.chatId !== chatId) {
    return stop("That run is no longer available to continue.", "run not found");
  }
  if (run.status === "running") {
    return stop("That run is already in progress.", "run already in progress", run);
  }
  if (run.status === "done") {
    return stop("That run already finished; send a new message to keep working.", "run already done", run);
  }

  await refreshSettings();
  syncMcp(settings);

  if (run.taskId && !(await manager.markTaskRunning(run.taskId))) {
    return stop("That task was cancelled and cannot be continued.", "task cancelled", run);
  }

  const source: RunSource = run.source ?? "panel";
  run.extraSteps = (run.extraSteps ?? 0) + Math.max(1, settings.maxSteps);

  let lastRun: Run | undefined;
  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events: eventsFor(chatId, (next) => {
      lastRun = next;
    }),
    requestApproval: (request) => requestApproval(request, source),
    requestHandoff: (request, signal) => requestHandoff(request, source, signal),
    host: bridge,
    source
  });

  sessions.set(chatId, session);
  sandboxDriver.bindContext(buildSandboxContext(chatId, source));

  try {
    await session.resume(run);
  } finally {
    sessions.delete(chatId);
  }

  const final = lastRun ?? run;
  if (final.taskId) await manager.settleTask(final.taskId, final.status, final);
  await publish(busEvent({ type: "chat", chatId }));
  await notifyFinished(source, final.goal, final.status, final.error);
  if (final.status === "done") void maybeTitleChat(chatId, final.goal, settings);
  void maybeExtractLearning(final, final.status, settings);
  return { run: final, error: final.error };
}

const manager = createTaskManager(startRun);
const bridge: HostBridge = manager.bridge;
const buildSandboxContext = manager.buildSandboxContext;
const { resumePendingRuns } = createResume(manager);

const onBusMessage = createBusHandler({
  startRun,
  continueRun,
  resumePendingRuns,
  sessions,
  pendingApprovals,
  pendingHandoffs,
  saveMemoryReview,
  dismissMemoryReview,
  saveSkillReview,
  dismissSkillReview,
  saveLearningReview,
  dismissLearningReview,
  publishIdle: async (chatId) => {
    await publish(busEvent({ type: "status", chatId, status: "idle" }));
  }
});

let started = false;

export async function startHost(): Promise<void> {
  if (started) return;
  started = true;

  chrome.runtime.onMessage.addListener(onBusMessage);
  await refreshSettings();
  void syncMcp(settings);

  // First host start: seed the starter skill kit so the skill index is useful
  // from step one. Idempotent - the kv marker makes it a once-per-install act,
  // and a user's own edits or deletions of a starter are never clobbered.
  void seedStarterSkills().catch((error: unknown) => {
    console.warn("[host] could not seed starter skills", error);
  });

  // Tell the panel a host is alive so it can stop showing a loading state.
  await publish(busRequest({ kind: "host.ready" }));

  // Re-surface any learning review that was still pending when the host died.
  // The loader also folds in cards left under the two legacy keys.
  for (const review of await loadPendingLearningReviews()) {
    await publish(busEvent({ type: "learning", review }));
  }

  // Resume any run that was still "running" when the host last died.
  void resumePendingRuns().catch((error: unknown) => {
    console.warn("[host] could not resume pending runs", error);
  });
}

export { resumePendingRuns };
