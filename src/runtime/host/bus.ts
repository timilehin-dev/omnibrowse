// Bus request dispatch for the host.

import { isBusEnvelope, type BusRequest } from "../../shared/bus";
import type { HandoffAction } from "../../shared/types";

export type BusDeps = {
  startRun: (input: { chatId: string; text: string; source?: import("./state").RunSource; jobId?: string }) => Promise<unknown>;
  continueRun: (input: { chatId: string; runId: string }) => Promise<unknown>;
  resumePendingRuns: () => Promise<void>;
  sessions: Map<string, { cancel: () => void }>;
  pendingApprovals: Map<string, { resolve: (approved: boolean) => void }>;
  pendingHandoffs: Map<string, { chatId: string; resolve: (action: HandoffAction) => void }>;
  saveMemoryReview: (reviewId: string, selected: string[]) => Promise<void>;
  dismissMemoryReview: (reviewId: string) => Promise<void>;
  saveSkillReview: (reviewId: string, selected: string[]) => Promise<void>;
  dismissSkillReview: (reviewId: string) => Promise<void>;
  saveLearningReview: (reviewId: string, selected: string[]) => Promise<void>;
  dismissLearningReview: (reviewId: string) => Promise<void>;
  publishIdle: (chatId: string) => Promise<void>;
};

async function handleRequest(deps: BusDeps, request: BusRequest): Promise<void> {
  switch (request.kind) {
    case "run.start": {
      await deps.startRun({
        chatId: request.chatId,
        text: request.text,
        source: request.source ?? "panel",
        jobId: request.jobId
      });
      return;
    }

    case "run.cancel": {
      const session = deps.sessions.get(request.chatId);
      if (session) {
        session.cancel();
      } else {
        await deps.publishIdle(request.chatId);
      }
      return;
    }

    case "run.continue": {
      await deps.continueRun({ chatId: request.chatId, runId: request.runId });
      return;
    }

    case "approval.respond": {
      const pending = deps.pendingApprovals.get(request.requestId);
      if (pending) pending.resolve(request.approved);
      return;
    }

    case "handoff.respond": {
      const pending = deps.pendingHandoffs.get(request.requestId);
      if (!pending) return;
      pending.resolve(request.action);
      if (request.action === "cancel") deps.sessions.get(pending.chatId)?.cancel();
      return;
    }

    case "memory.save": {
      await deps.saveMemoryReview(request.reviewId, request.selected);
      return;
    }

    case "memory.dismiss": {
      await deps.dismissMemoryReview(request.reviewId);
      return;
    }

    case "skill.save": {
      await deps.saveSkillReview(request.reviewId, request.selected);
      return;
    }

    case "skill.dismiss": {
      await deps.dismissSkillReview(request.reviewId);
      return;
    }

    case "learning.save": {
      await deps.saveLearningReview(request.reviewId, request.selected);
      return;
    }

    case "learning.dismiss": {
      await deps.dismissLearningReview(request.reviewId);
      return;
    }

    case "host.ready":
    default:
      return;
  }
}

export function createBusHandler(deps: BusDeps): (message: unknown) => boolean {
  return (message: unknown): boolean => {
    if (!isBusEnvelope(message) || message.dir !== "request") return false;
    void handleRequest(deps, message).catch((error: unknown) => {
      console.warn("[host] request failed", error);
    });
    return false;
  };
}
