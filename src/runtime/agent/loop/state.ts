// Mutable state shared by the phases of one agent run.

import type { AgentDeps } from "../types";
import type { FinishReport, Message, Run, RunStatus, Settings, TabInfo } from "../../../shared/types";
import type { ToolGroup, ToolboxAccess } from "../../../tools/defs";
import type { RunContext } from "../../run-context";
import type { Message as ChatMessage } from "../../../shared/types";
import type { ToolPart } from "../../../shared/types";
import type { RunState } from "../run-state";
import type { ToolSelection } from "../../tool-selector";

export type LoopState = {
  deps: AgentDeps;
  signal: AbortSignal;
  chatId: string;
  run: Run;
  /** Explicit reducer-owned run state: notes, counters, plan ref and summary. */
  runState: RunState;
  /** Set only by a successful `finish` call; ends the loop. */
  finishReport: FinishReport | null;
  /** One continuation nudge has been spent on a prose-only turn. */
  proseNudged: boolean;
  settings: Settings;
  mode: "native" | "text";
  /** Loaded only in text mode, so the native path never evaluates the adapter. */
  textProtocolInstructions: ((toolIndex: string) => string) | null;
  step: number;
  repeats: Map<string, number>;
  failures: Map<string, number>;
  mounted: Set<ToolGroup>;
  /** What the selector chose at seed time (core groups always included). */
  toolSelection: ToolSelection;
  toolbox: ToolboxAccess;
  contextBudget: number;
  transcriptOffset: number;
  trimmed: { messages: ChatMessage[]; dropped: ChatMessage[]; trimmed: boolean };
  context: RunContext;
  driftEvery: number;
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
