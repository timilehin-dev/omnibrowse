import { AgentSession, type AgentEvents } from "../agent";
import { busEvent, busRequest, isBusEnvelope, publish, type BusRequest } from "../../shared/bus";
import { chatStore, db, runStore, settingsStore } from "../../lib/db";
import {
  DEFAULT_SETTINGS,
  type ApprovalRequest,
  type Chat,
  type Job,
  type MemoryReview,
  type Run,
  type RunStatus,
  type Settings,
  type Task,
  type TaskStatus
} from "../../shared/types";
import { RPC_MARK } from "../../shared/protocol";
import type { HostBridge, ToolContext } from "../../tools/defs";
import { sandboxDriver } from "../sandbox/driver";
import { syncMcpTools } from "../mcp/manager";
import { streamCompletion } from "../../providers/openai";
import {
  buildDigest,
  extractReview,
  extractionUserPrompt,
  EXTRACTION_SYSTEM_PROMPT,
  loadPendingReviews,
  saveCandidates,
  savePendingReviews
} from "../memory/extraction";
import {
  buildSkillDigest,
  extractSkillReview,
  loadPendingSkillReviews,
  savePendingSkillReviews,
  saveSkillCandidates,
  skillExtractionUserPrompt,
  SKILL_EXTRACTION_SYSTEM_PROMPT
} from "../skills/extraction";
import { seedStarterSkills } from "../skills/seed";
import { parseHeaders } from "../../lib/providers-text";
import { fallbackTitle, generateChatTitle } from "../title";

/**
 * The agent host. Lives in the offscreen document so runs survive the side
 * panel closing. It owns every AgentSession, relays events onto the bus, and
 * is the only place that can spawn runs from inside a run (via HostBridge),
 * because chrome.runtime.sendMessage never delivers back to its sender.
 */

const DETACHED_CEILING = 8;

/**
 * How many detached runs may be in flight: the user's setting clamped to a
 * hard ceiling, so a typo can't spawn a flood of background runs (each is a
 * full agent loop + provider stream). Below the floor, the default of 2.
 */
function detachedLimit(): number {
  const raw = settings.maxConcurrentDetached;
  const value = Number.isFinite(raw) ? Math.round(raw as number) : 2;
  return Math.max(2, Math.min(DETACHED_CEILING, value));
}
const APPROVAL_TIMEOUT_MS = 90_000;
const EXTRACTION_TIMEOUT_MS = 60_000;
const TITLE_TIMEOUT_MS = 8_000;

type RunSource = "panel" | "schedule" | "task" | "trigger" | "omnibox" | "watch";

type PendingApproval = { resolve: (approved: boolean) => void };

const sessions = new Map<string, AgentSession>();
const pendingApprovals = new Map<string, PendingApproval>();
const detached = new Set<string>();
/** Durable fan-out backlog: task ids waiting for a background slot. */
const taskQueue: string[] = [];
/** Slots claimed by pumpDetached before its await resolves. */
let claimedSlots = 0;

/**
 * Start queued tasks as background slots free. The claim counter is updated
 * synchronously so two pumps cannot both reserve the same slot.
 */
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

let settings: Settings = DEFAULT_SETTINGS;
let started = false;

function newId(): string {
  return crypto.randomUUID();
}

/* ------------------------------------------------------------------ */
/* Plumbing                                                            */
/* ------------------------------------------------------------------ */

function rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      chrome.runtime.sendMessage({ [RPC_MARK]: true, method, params }, (response: unknown) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message ?? "The service worker is unavailable. Reload the extension."));
          return;
        }
        const parsed = response as { ok?: boolean; data?: unknown; error?: string } | undefined;
        if (!parsed) {
          reject(new Error(`No response from the service worker for ${method}.`));
          return;
        }
        if (!parsed.ok) {
          reject(new Error(parsed.error ?? `${method} failed.`));
          return;
        }
        resolve(parsed.data as T);
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function refreshSettings(): Promise<void> {
  try {
    const stored = await settingsStore.load();
    settings = { ...DEFAULT_SETTINGS, ...stored };
  } catch (error) {
    console.warn("[host] could not load settings", error);
    settings = DEFAULT_SETTINGS;
  }
}

async function panelPresent(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.SIDE_PANEL] });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

function eventsFor(chatId: string, track: (run: Run) => void): AgentEvents {
  return {
    onDraft: (message) => {
      void publish(busEvent({ type: "message", message }));
    },
    onDelta: (messageId, chunk) => {
      void publish(busEvent({ type: "delta", messageId, chunk }));
    },
    onMessage: (message) => {
      void publish(busEvent({ type: "message", message }));
    },
    onToolUpdate: (messageId, part) => {
      void publish(busEvent({ type: "tool", messageId, part }));
    },
    onStatus: (status) => {
      void publish(busEvent({ type: "status", chatId, status }));
    },
    onRun: (run) => {
      track(run);
      void publish(busEvent({ type: "run", run }));
    },
    onNotice: (text) => {
      void publish(busEvent({ type: "notice", text }));
    }
  };
}

/* ------------------------------------------------------------------ */
/* Approvals                                                           */
/* ------------------------------------------------------------------ */

function waitForApproval(request: ApprovalRequest): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(request.id);
      void publish(busEvent({ type: "approval.cleared", requestId: request.id }));
      resolve(false);
    }, APPROVAL_TIMEOUT_MS);

    pendingApprovals.set(request.id, {
      resolve: (approved) => {
        clearTimeout(timer);
        pendingApprovals.delete(request.id);
        resolve(approved);
      }
    });
  });
}

async function requestApproval(request: ApprovalRequest, source: RunSource): Promise<boolean> {
  if (settings.autonomy === "full") return true;

  const attended = source === "panel" ? true : await panelPresent();

  if (settings.autonomy === "strict" && !attended) {
    await publish(
      busEvent({
        type: "notice",
        text: `Denied ${request.tool}: autonomy is strict and no side panel is open to approve it. Open the panel, or switch autonomy to standard in Settings.`
      })
    );
    return false;
  }

  await publish(busEvent({ type: "approval", request }));
  return waitForApproval(request);
}

/* ------------------------------------------------------------------ */
/* Run lifecycle                                                       */
/* ------------------------------------------------------------------ */

async function recordJobResult(jobId: string, status: RunStatus): Promise<void> {
  try {
    // Job state and the circuit breaker live in the service worker, which owns
    // the alarms. The host only reports the outcome.
    await rpc("job.recordResult", { jobId, status });
  } catch (error) {
    console.warn("[host] could not record job result", jobId, error);
  }
}

async function notifyFinished(source: RunSource, text: string, status: RunStatus, error?: string): Promise<void> {
  if (source === "panel") return;
  const label =
    status === "done" ? "Completed" : status === "cancelled" ? "Cancelled" : status === "budget" ? "Stopped at the step limit" : status === "over-budget" ? "Stopped at the spend cap" : status === "drift" ? "Stopped — goal drift" : "Failed";
  const detail = error ? ` — ${error}` : "";
  try {
    await rpc("notify.show", {
      title: source === "schedule" ? "Scheduled run finished" : "Background task finished",
      message: `${label}: ${text.slice(0, 120)}${detail}`
    });
  } catch {
    // Notifications are best-effort; a missing icon or permission is not fatal.
  }
}

type StartRunInput = {
  chatId: string;
  text: string;
  source?: RunSource;
  jobId?: string;
  taskId?: string;
};

type StartRunResult = { run: Run | null; error?: string };

/**
 * Registers MCP server tools when the configured servers change. Fire-and-forget:
 * a slow server must not delay a run, and its tools simply appear from the next
 * step onwards.
 */
let mcpSyncKey = "";
function syncMcp(current: Settings): void {
  const key = JSON.stringify(current.mcpServers ?? []);
  if (key === mcpSyncKey) return;
  mcpSyncKey = key;
  void syncMcpTools(current.mcpServers ?? [])
    .then((result) => {
      if (result.errors.length > 0) {
        void publish(busEvent({ type: "notice", text: `Some MCP servers failed to connect: ${result.errors.join("; ")}` }));
      }
    })
    .catch((error) => {
      console.warn("[host] mcp sync failed", error);
    });
}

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
    host: bridge,
    source
  });

  sessions.set(chatId, session);

  // Bind the sandbox driver to this run's context so skill code can call
  // tools through the same policy and approval gates.
  sandboxDriver.bindContext(buildSandboxContext(chatId, source));

  try {
    await session.send(chatId, input.text);
  } catch (error) {
    // Pre-flight failures (no API key, bad settings) never reach the loop, so
    // no status event is emitted. Surface them and release the panel.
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

  // Best-effort, non-blocking: name the conversation from its first exchange.
  if (run && status === "done") void maybeTitleChat(chatId, input.text);
  // Best-effort, non-blocking: suggest durable memories from the finished run.
  if (run) void maybeExtractMemory(run, status);
  // And, for runs that were long or recovered from a mistake, a reusable skill.
  if (run) void maybeExtractSkill(run, status);

  return { run, error };
}

/* ------------------------------------------------------------------ */
/* Detached tasks                                                      */
/* ------------------------------------------------------------------ */

async function lastAssistantText(chatId: string): Promise<string | undefined> {
  const messages = await chatStore.messages(chatId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "assistant") continue;
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
    if (text) return text.slice(0, 4000);
  }
  return undefined;
}

function taskStatusFor(status: RunStatus): TaskStatus {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  return "error";
}

async function runDetachedTask(task: Task): Promise<void> {
  try {
    task.status = "running";
    task.startedAt = Date.now();
    await db.put("tasks", task);
    await publish(busEvent({ type: "task", task }));

    const started = await startRun({ chatId: task.chatId, text: task.goal, source: "task", taskId: task.id });

    const fresh = await db.get<Task>("tasks", task.id);
    if (!fresh) return;
    // cancelTask may have finalised the row while the run was unwinding.
    if (fresh.status === "cancelled") return;

    const status: RunStatus = started.run?.status ?? "error";
    fresh.status = taskStatusFor(status);
    fresh.endedAt = Date.now();
    fresh.error =
      status === "error" || status === "budget" || status === "over-budget" || status === "drift"
        ? started.error ?? `Run ended with status ${status}.`
        : undefined;
    fresh.result = status === "done" ? await lastAssistantText(fresh.chatId) : undefined;

    await db.put("tasks", fresh);
    await publish(busEvent({ type: "task", task: fresh }));
  } catch (error) {
    console.warn("[host] detached task failed", task.id, error);
    const message = error instanceof Error ? error.message : String(error);
    task.status = "error";
    task.endedAt = Date.now();
    task.error = message;
    await db.put("tasks", task);
    await publish(busEvent({ type: "task", task }));
  }
}

/**
 * Build a minimal ToolContext for the sandbox driver so that code skills
 * can call the same tools the agent loop uses, with the same policy gates.
 */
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

/** Create the chat + durable task row shared by startTask and enqueueTasks. */
async function createDetachedTask(
  goal: string,
  parentTaskId?: string
): Promise<{ task: Task; chatId: string }> {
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

/* ------------------------------------------------------------------ */
/* Resume across host restart                                          */
/* ------------------------------------------------------------------ */

/**
 * Re-enter a run that was left `running` when the host died. The transcript
 * (every committed step and tool result) is already in the messages store, so
 * the agent resumes from there instead of re-sending the goal or re-running
 * the last successful tool. The session is registered before the await so a
 * second resume pass never starts a duplicate run for the same chat.
 */
async function resumeRun(run: Run): Promise<void> {
  const chatId = run.chatId;
  const source: RunSource = run.source ?? "panel";

  if (sessions.has(chatId) || resuming.has(chatId)) return; // a live session for this chat already exists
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
    host: bridge,
    source
  });

  // Register before the await so a concurrent pass skips this chat.
  sessions.set(chatId, session);
  sandboxDriver.bindContext(buildSandboxContext(chatId, source));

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

  // Reconcile a detached task row the host left `running`.
  if (run.taskId) {
    const task = await db.get<Task>("tasks", run.taskId);
    if (task && (task.status === "running" || task.status === "queued")) {
      task.status = taskStatusFor(status);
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

/**
 * Find every run still marked `running` (left in flight when the host last
 * died) and resume each one from its checkpoint. Idempotent per host boot:
 * a run that has already settled is no longer `running`, so a second call
 * finds nothing. Called from `startHost`, so offscreen re-creation and any
 * service-worker wake that boots the host both trigger resume exactly once.
 */
/** Chats with a resume in flight, and a guard so two scans never overlap. */
const resuming = new Set<string>();
let resumeScan: Promise<void> | null = null;

export async function resumePendingRuns(): Promise<void> {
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
      // Fire-and-forget each resume; one stuck run must not block the others.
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

/* ------------------------------------------------------------------ */
/* Chat titles                                                         */
/* ------------------------------------------------------------------ */

/**
 * Replace the provisional title of a brand-new chat with a short model-written
 * one. Runs once, after the first successful reply, and never touches a chat
 * the user renamed or a chat that already has more than one user turn.
 */
async function maybeTitleChat(chatId: string, prompt: string): Promise<void> {
  try {
    const chat = await chatStore.get(chatId);
    if (!chat || chat.titleLocked) return;

    const messages = await chatStore.messages(chatId);
    if (messages.filter((message) => message.role === "user").length !== 1) return;

    const reply = await lastAssistantText(chatId);
    if (!reply) return;

    const complete = async (turns: Parameters<typeof streamCompletion>[0]["messages"]): Promise<string> => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
      try {
        const turn = await streamCompletion({
          config: {
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.routing?.extraction || settings.model,
            temperature: 0,
            maxTokens: 32,
            headers: parseHeaders(settings.extraHeaders)
          },
          messages: turns,
          signal: controller.signal
        });
        return turn.text;
      } finally {
        window.clearTimeout(timer);
      }
    };

    const title = await generateChatTitle({ text: prompt, reply, complete });
    const fresh = await chatStore.get(chatId);
    if (!fresh || fresh.titleLocked) return;
    if (!title || title === fresh.title) return;

    fresh.title = title;
    await chatStore.save(fresh);
    await publish(busEvent({ type: "chat", chatId }));
  } catch (error) {
    console.warn("[host] chat title failed", error);
  }
}

/* ------------------------------------------------------------------ */
/* Memory extraction                                                   */
/* ------------------------------------------------------------------ */

async function maybeExtractMemory(run: Run, status: RunStatus): Promise<void> {
  const messages = await chatStore.messages(run.chatId);
  const digest = buildDigest(messages, run);

  const provider = async (summary: string): Promise<string> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), EXTRACTION_TIMEOUT_MS);
    try {
      const turn = await streamCompletion({
        config: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.routing?.extraction || settings.model,
          temperature: 0,
          maxTokens: 512,
          headers: parseHeaders(settings.extraHeaders)
        },
        messages: [
          { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
          { role: "user", content: extractionUserPrompt(summary) }
        ],
        signal: controller.signal
      });
      return turn.text;
    } finally {
      window.clearTimeout(timer);
    }
  };

  const result = await extractReview({
    run,
    settings,
    status,
    digest,
    provider,
    publish: async (review) => {
      await publish(busEvent({ type: "memory", review }));
    }
  });
  if (!result.saved && result.reason === "provider-error") {
    console.warn("[host] memory extraction failed");
  }
}

/* ------------------------------------------------------------------ */
/* Skill proposal                                                      */
/* ------------------------------------------------------------------ */

async function maybeExtractSkill(run: Run, status: RunStatus): Promise<void> {
  const messages = await chatStore.messages(run.chatId);
  const digest = buildSkillDigest(messages, run);

  const provider = async (summary: string): Promise<string> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), EXTRACTION_TIMEOUT_MS);
    try {
      const turn = await streamCompletion({
        config: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.routing?.extraction || settings.model,
          temperature: 0,
          maxTokens: 700,
          headers: parseHeaders(settings.extraHeaders)
        },
        messages: [
          { role: "system", content: SKILL_EXTRACTION_SYSTEM_PROMPT },
          { role: "user", content: skillExtractionUserPrompt(summary) }
        ],
        signal: controller.signal
      });
      return turn.text;
    } finally {
      window.clearTimeout(timer);
    }
  };

  const result = await extractSkillReview({
    run,
    messages,
    settings,
    status,
    digest,
    provider,
    publish: async (review) => {
      await publish(busEvent({ type: "skill", review }));
    }
  });
  if (!result.saved && result.reason === "provider-error") {
    console.warn("[host] skill extraction failed");
  }
}

async function saveSkillReview(reviewId: string, selected: string[]): Promise<void> {
  const pending = await loadPendingSkillReviews();
  const index = pending.findIndex((review) => review.id === reviewId);
  if (index === -1) return;
  const [review] = pending.splice(index, 1);
  await savePendingSkillReviews(pending);
  try {
    const saved = review ? await saveSkillCandidates(review, selected) : 0;
    if (saved > 0) {
      await publish(
        busEvent({
          type: "notice",
          text: `Saved ${saved} skill${saved === 1 ? "" : "s"} from that run.`
        })
      );
    }
  } catch (error) {
    console.warn("[host] failed to save skills", error);
  }
}

async function dismissSkillReview(reviewId: string): Promise<void> {
  const pending = await loadPendingSkillReviews();
  const remaining = pending.filter((review) => review.id !== reviewId);
  if (remaining.length !== pending.length) await savePendingSkillReviews(remaining);
}

async function saveMemoryReview(reviewId: string, selected: string[]): Promise<void> {
  const pending = await loadPendingReviews();
  const index = pending.findIndex((review) => review.id === reviewId);
  if (index === -1) return;
  const [review] = pending.splice(index, 1);
  await savePendingReviews(pending);
  try {
    const saved = await saveCandidates(review, selected);
    if (saved.length > 0) {
      await publish(
        busEvent({
          type: "notice",
          text: `Saved ${saved.length} memory${saved.length === 1 ? "" : "s"} from that run.`
        })
      );
    }
  } catch (error) {
    console.warn("[host] failed to save memories", error);
  }
}

async function dismissMemoryReview(reviewId: string): Promise<void> {
  const pending = await loadPendingReviews();
  const remaining = pending.filter((review) => review.id !== reviewId);
  if (remaining.length !== pending.length) await savePendingReviews(remaining);
}

/* ------------------------------------------------------------------ */
/* Bus requests                                                        */
/* ------------------------------------------------------------------ */

async function handleRequest(request: BusRequest): Promise<void> {
  switch (request.kind) {
    case "run.start": {
      await startRun({
        chatId: request.chatId,
        text: request.text,
        source: request.source ?? "panel",
        jobId: request.jobId
      });
      return;
    }

    case "run.cancel": {
      const session = sessions.get(request.chatId);
      if (session) {
        session.cancel();
      } else {
        // The host may have restarted or the run may already be gone. Tell
        // the panel this chat is idle so Stop can never leave a stuck state.
        await publish(busEvent({ type: "status", chatId: request.chatId, status: "idle" }));
      }
      return;
    }

    case "approval.respond": {
      const pending = pendingApprovals.get(request.requestId);
      if (pending) pending.resolve(request.approved);
      return;
    }

    case "memory.save": {
      await saveMemoryReview(request.reviewId, request.selected);
      return;
    }

    case "memory.dismiss": {
      await dismissMemoryReview(request.reviewId);
      return;
    }

    case "skill.save": {
      await saveSkillReview(request.reviewId, request.selected);
      return;
    }

    case "skill.dismiss": {
      await dismissSkillReview(request.reviewId);
      return;
    }

    case "host.ready": {
      // The panel announces itself; nothing to do but stay quiet.
      return;
    }

    default:
      return;
  }
}

function onBusMessage(message: unknown): boolean {
  if (!isBusEnvelope(message) || message.dir !== "request") return false;
  void handleRequest(message).catch((error: unknown) => {
    console.warn("[host] request failed", error);
  });
  return false;
}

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

  // Re-surface any memory review that was still pending when the host died.
  for (const review of await loadPendingReviews()) {
    await publish(busEvent({ type: "memory", review }));
  }

  // Resume any run that was still "running" when the host last died (a browser
  // or offscreen restart). Idempotent: a settled run is no longer running, so a
  // second boot finds none and a run resumes exactly once.
  void resumePendingRuns().catch((error: unknown) => {
    console.warn("[host] could not resume pending runs", error);
  });
}
