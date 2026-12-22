// Tab, snapshot and model-turn shapes exchanged with the browser layer.

export type Watch = {
  id: string;
  name: string;
  /** CSS selector to observe, or a visible-text pattern to search for. */
  target: string;
  /** URL substring to match; empty means every page. */
  pattern: string;
  /** Self-contained instruction for the run started on a change. */
  prompt: string;
  cooldownMs: number;
  enabled: boolean;
  createdAt: number;
  lastFiredAt?: number;
  /** The text snapshot that triggered the last fire, so identical repeats don't re-fire. */
  lastSeen?: string;
};

/** A browser event that starts a run without a human at the panel. */
export type Trigger = {
  id: string;
  name: string;
  event: "navigation" | "bookmark" | "idle";
  prompt: string;
  pattern: string;
  cooldownMs: number;
  enabled: boolean;
  createdAt: number;
  lastFiredAt?: number;
};

export type SnapshotNode = {
  ref: string;
  role: string;
  name: string;
  depth: number;
  value?: string;
  options?: string[];
  interactive?: boolean;
  flags: string[];
};

export type TabInfo = {
  id: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  pinned: boolean;
  status: string;
  audible: boolean;
  discarded: boolean;
  index: number;
};

export type ToolCallRequest = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

export type AgentStatus = "idle" | "thinking" | "acting" | "waiting-approval" | "waiting-handoff";

export type ApprovalRequest = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
};

/** A pause where the user must act in the tab (login, 2FA, payment). */
export type HandoffRequest = {
  id: string;
  chatId: string;
  reason: "login" | "2fa" | "payment" | "other";
  instruction: string;
};

export type HandoffAction = "continue" | "cancel";

export type ModelTurn = {
  text: string;
  toolCalls: ToolCallRequest[];
  finishReason: string | null;
  usage?: { prompt: number; completion: number };
};
