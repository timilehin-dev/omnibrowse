import type {
  AgentStatus,
  ApprovalRequest,
  HandoffAction,
  HandoffRequest,
  Job,
  LearningReview,
  MemoryReview,
  Message,
  Run,
  SkillReview,
  Task,
  ToolPart
} from "./types";

export const BUS_MARK = "__omnibrowse_bus_v2";

/** Everything the agent host pushes to whoever is watching. */
export type HostEvent =
  | { type: "message"; message: Message }
  | { type: "delta"; messageId: string; chunk: string }
  | { type: "tool"; messageId: string; part: ToolPart }
  | { type: "status"; chatId: string; status: AgentStatus }
  | { type: "notice"; text: string }
  | { type: "run"; run: Run }
  | { type: "approval"; request: ApprovalRequest }
  | { type: "approval.cleared"; requestId: string }
  | { type: "handoff"; request: HandoffRequest }
  | { type: "handoff.cleared"; requestId: string }
  | { type: "job"; job: Job }
  | { type: "task"; task: Task }
  | { type: "chat"; chatId: string }
  | { type: "memory"; review: MemoryReview }
  | { type: "skill"; review: SkillReview }
  | { type: "learning"; review: LearningReview };

export type BusRequest =
  | { kind: "run.start"; chatId: string; text: string; source?: "panel" | "schedule" | "task" | "trigger" | "omnibox" | "watch"; jobId?: string }
  | { kind: "run.cancel"; chatId: string }
  | { kind: "run.continue"; chatId: string; runId: string }
  | { kind: "approval.respond"; requestId: string; approved: boolean }
  | { kind: "handoff.respond"; requestId: string; action: HandoffAction }
  | { kind: "memory.save"; reviewId: string; selected: string[] }
  | { kind: "memory.dismiss"; reviewId: string }
  | { kind: "skill.save"; reviewId: string; selected: string[] }
  | { kind: "skill.dismiss"; reviewId: string }
  | { kind: "learning.save"; reviewId: string; selected: string[] }
  | { kind: "learning.dismiss"; reviewId: string }
  | { kind: "host.ready" };

export type BusEnvelope =
  | ({ [BUS_MARK]: true; dir: "request" } & BusRequest)
  | { [BUS_MARK]: true; dir: "event"; event: HostEvent };

export function isBusEnvelope(value: unknown): value is BusEnvelope {
  return typeof value === "object" && value !== null && (value as Record<string, unknown>)[BUS_MARK] === true;
}

export function busRequest(request: BusRequest): BusEnvelope {
  return { [BUS_MARK]: true, dir: "request", ...request };
}

export function busEvent(event: HostEvent): BusEnvelope {
  return { [BUS_MARK]: true, dir: "event", event };
}

/**
 * Broadcasts to every other extension context. chrome.runtime.sendMessage never
 * echoes back to the sender, so the panel and the host can share this channel
 * without filtering their own messages.
 */
export async function publish(envelope: BusEnvelope): Promise<void> {
  try {
    await chrome.runtime.sendMessage(envelope);
  } catch {
    // No listener (panel closed, host not yet created) is not an error.
  }
}
