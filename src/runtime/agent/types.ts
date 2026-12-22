// Event and dependency contracts for the agent session.

import type { AgentStatus, HandoffAction, HandoffRequest, Message, Run, RunSource, Settings, ToolPart } from "../../shared/types";
import type { ApprovalRequest } from "../policy";
import type { HostBridge } from "../../tools/defs";

export type AgentEvents = {
  onDraft: (message: Message) => void;
  onDelta: (messageId: string, chunk: string) => void;
  onMessage: (message: Message) => void;
  onToolUpdate: (messageId: string, part: ToolPart) => void;
  onStatus: (status: AgentStatus) => void;
  onRun: (run: Run) => void;
  onNotice: (text: string) => void;
};

export type AgentDeps = {
  getSettings: () => Settings;
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  events: AgentEvents;
  requestApproval: (request: ApprovalRequest) => Promise<boolean>;
  requestHandoff?: (request: HandoffRequest, signal?: AbortSignal) => Promise<HandoffAction>;
  host?: HostBridge;
  /** How this run was started. Unattended runs get the stricter safety rules. */
  source?: RunSource;
};
