// Shared host state: settings, sessions, approvals and bus plumbing.

import type { AgentEvents } from "../agent";
import { busEvent, publish } from "../../shared/bus";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  type ApprovalRequest,
  type HandoffAction,
  type HandoffRequest,
  type Run,
  type RunStatus,
  type Settings
} from "../../shared/types";
import { RPC_MARK } from "../../shared/protocol";
import { settingsStore } from "../../lib/db";
import { syncMcpTools } from "../mcp/manager";

export type RunSource = "panel" | "schedule" | "task" | "trigger" | "omnibox" | "watch";
type PendingApproval = { resolve: (approved: boolean) => void };
type PendingHandoff = { chatId: string; resolve: (action: HandoffAction) => void };

export const sessions = new Map<string, import("../agent").AgentSession>();
export const pendingApprovals = new Map<string, PendingApproval>();
export const pendingHandoffs = new Map<string, PendingHandoff>();
export let settings: Settings = DEFAULT_SETTINGS;

const APPROVAL_TIMEOUT_MS = 90_000;
const HANDOFF_TIMEOUT_MS = 5 * 60_000;

export function newId(): string {
  return crypto.randomUUID();
}

export function rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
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

export async function refreshSettings(): Promise<void> {
  try {
    const stored = await settingsStore.load();
    settings = mergeSettings(stored);
  } catch (error) {
    console.warn("[host] could not load settings", error);
    settings = DEFAULT_SETTINGS;
  }
}

export async function panelPresent(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.SIDE_PANEL] });
    return contexts.length > 0;
  } catch {
    return false;
  }
}

export function eventsFor(chatId: string, track: (run: Run) => void): AgentEvents {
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

export async function requestApproval(request: ApprovalRequest, source: RunSource): Promise<boolean> {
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

/**
 * Pause a panel run while the user completes a login, 2FA or payment step.
 * No secret ever crosses this channel: the card only carries an instruction.
 */
export async function requestHandoff(
  request: HandoffRequest,
  source: RunSource,
  signal?: AbortSignal
): Promise<HandoffAction> {
  if (source !== "panel") {
    await publish(busEvent({
      type: "notice",
      text: "A user handoff is only available in an attended panel run. Run this task from the side panel, or complete the step yourself and retry."
    }));
    return "cancel";
  }

  await publish(busEvent({ type: "status", chatId: request.chatId, status: "waiting-handoff" }));
  await publish(busEvent({ type: "handoff", request }));

  return new Promise<HandoffAction>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (action: HandoffAction): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      pendingHandoffs.delete(request.id);
      void publish(busEvent({ type: "handoff.cleared", requestId: request.id }));
      void publish(busEvent({ type: "status", chatId: request.chatId, status: "acting" }));
      resolve(action);
    };
    const onAbort = (): void => finish("cancel");
    timer = setTimeout(() => {
      void publish(busEvent({ type: "notice", text: "The user handoff timed out after 5 minutes. The run continues without it." }));
      finish("cancel");
    }, HANDOFF_TIMEOUT_MS);
    pendingHandoffs.set(request.id, { chatId: request.chatId, resolve: finish });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function recordJobResult(jobId: string, status: RunStatus): Promise<void> {
  try {
    await rpc("job.recordResult", { jobId, status });
  } catch (error) {
    console.warn("[host] could not record job result", jobId, error);
  }
}

export async function notifyFinished(source: RunSource, text: string, status: RunStatus, error?: string): Promise<void> {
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
    // Notifications are best-effort.
  }
}

let mcpSyncKey = "";

export function syncMcp(current: Settings): void {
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
