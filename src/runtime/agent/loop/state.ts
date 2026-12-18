// Mutable state shared by the phases of one agent run.

import type { AgentDeps } from "../types";
import type { Message, Run, RunStatus, Settings, TabInfo } from "../../../shared/types";
import type { ToolGroup, ToolboxAccess } from "../../../tools/defs";
import type { RunContext } from "../../run-context";
import type { Message as ChatMessage } from "../../../shared/types";
import type { ToolPart } from "../../../shared/types";

export type LoopState = {
  deps: AgentDeps;
  signal: AbortSignal;
  chatId: string;
  run: Run;
  settings: Settings;
  mode: "native" | "text";
  step: number;
  repeats: Map<string, number>;
  failures: Map<string, number>;
  mounted: Set<ToolGroup>;
  toolbox: ToolboxAccess;
  contextBudget: number;
  transcriptOffset: number;
  trimmed: { messages: ChatMessage[]; dropped: ChatMessage[]; trimmed: boolean };
  context: RunContext;
  summary: string | null;
  callsSinceKnowledge: number;
  nudge: string;
  stepsSinceProgress: number;
  progressNote: string;
  driftEvery: number;
  stepsSinceDrift: number;
  driftStreak: number;
  driftNote: string;
  driftTurns: Array<{ text?: string; tools?: string[]; outcome?: string }>;
  budgetNote: string;
  planNote: string;
  planNudged: boolean;
  pendingVision: { kind: "send"; url: string; detail: "auto" | "low"; costNote: string } | null;
  documents: { soul: string; memory: string; user: string };
  stableHead: string | null;
  stableHeadKey: string;
  buildStableHead: () => string;
};

export type StepData = {
  tab: TabInfo | null;
  planBlockText: string;
  hasPlan: boolean;
  chatPlan: Awaited<ReturnType<typeof import("../../planner").loadPlan>>;
  draft: Message;
  storedText: string;
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  partsToRun: ToolPart[];
  targetHost: string;
  lastOutcome: import("../../checkpoint").ToolOutcomeDigest | null;
};

export type { RunStatus };
