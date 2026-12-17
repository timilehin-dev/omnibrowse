export type Role = "system" | "user" | "assistant" | "tool";

export type ToolEffect = "read" | "write" | "destructive" | "external";

export type ApprovalState = "not-required" | "pending" | "approved" | "denied" | "expired";

export type ToolOutcome = {
  ok: boolean;
  summary: string;
  content?: string;
  data?: unknown;
  error?: string;
  retryable?: boolean;
  ms?: number;
};

export type ToolPart = {
  type: "tool";
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "ok" | "error" | "denied";
  outcome?: ToolOutcome;
  approval: ApprovalState;
  startedAt: number;
  finishedAt?: number;
};

export type TextPart = { type: "text"; text: string };

export type Part = TextPart | ToolPart;

export type Message = {
  id: string;
  chatId: string;
  seq: number;
  role: "user" | "assistant";
  parts: Part[];
  createdAt: number;
  runId?: string;
  model?: string;
  usage?: { prompt: number; completion: number };
};

export type Chat = {
  id: string;
  title: string;
  /** Set when the user renames the chat, so auto-titling never overwrites it. */
  titleLocked?: boolean;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived: boolean;
  model?: string;
  messageCount: number;
};

export type RunStatus = "running" | "done" | "error" | "cancelled" | "budget" | "over-budget" | "drift";

/** Where a run was started. Unattended runs get the stricter safety rules. */
export type RunSource = "panel" | "schedule" | "task" | "trigger" | "omnibox" | "watch";

/**
 * A page watch: watch a selector (or a text pattern) on a matching page and
 * start a run when its text actually changes. The content observer detects the
 * change, debounces it, and this record keeps the cooldown, the last-seen text
 * and the fire history. Managed from the Ledger notebook.
 */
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

export type Run = {
  id: string;
  chatId: string;
  goal: string;
  status: RunStatus;
  model: string;
  startedAt: number;
  endedAt?: number;
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  taskId?: string;
  source?: RunSource;
  error?: string;
};

export type Settings = {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  toolMode: "auto" | "native" | "text";
  maxSteps: number;
  approvalMode: "ask" | "allow-all";
  textProtocolDisabled: boolean;
  /** How much an unattended run (schedule or detached task) may do without a human. */
  autonomy: "strict" | "standard" | "full";
  /** Empty disables semantic memory search. */
  embeddingsModel: string;
  memoryExtraction: boolean;
  /** Offer a skill candidate after a run that was long or involved recovery. */
  skillProposal: boolean;
  /** Run independent read-only tool calls in a step concurrently. */
  parallelToolCalls: boolean;
  /** Nudge the model to consolidate knowledge mid-run when it has gone quiet on memory/skills. */
  knowledgeNudge: boolean;
  /** Periodic progress check: every few steps the model restates goal and position, which kills long-run drift. */
  progressNudge: boolean;
  /** One reminder when a multi-step run has no sub-goal plan yet: write the checklist so the run has a recovery anchor. */
  planNudge: boolean;
  /** When a screenshot tool runs, attach its image to the next model call so a vision-capable endpoint can actually see it. Off = text-only reasoning. */
  vision: boolean;
  /** Block page-derived text from being sent to another host or outbound channel. */
  exfiltrationGuard: boolean;
  /** Ordered fallback providers, tried when the primary errors or is unreachable. */
  fallbacks: Array<{ baseUrl: string; apiKey: string; model: string }>;
  routing: { extraction?: string; compaction?: string; drift?: string };
  extraHeaders: string;
  /** Remote MCP servers whose tools are registered for every run. */
  mcpServers: Array<{ name: string; url: string; headers: Record<string, string> }>;
  costPerMTokIn: number;
  costPerMTokOut: number;
  /** Hard stop for a run's estimated cost, in the same currency as the per-million prices. 0 disables the guard. */
  maxSpendPerRun: number;
  /** How many detached background runs may be in flight at once (fan-out width). Default 2, hard ceiling 8. */
  maxConcurrentDetached: number;
  /** Token budget for the agent's wire context. Defaults to 40,000. */
  contextBudget?: number;
  /** Re-check goal drift every N steps (Phase 4). Defaults to 8; a second consecutive drift stops the run. */
  driftEvery?: number;
};

export const DEFAULT_SETTINGS: Settings = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini",
  temperature: 0.2,
  maxTokens: 2048,
  toolMode: "auto",
  maxSteps: 30,
  approvalMode: "ask",
  textProtocolDisabled: false,
  autonomy: "standard",
  embeddingsModel: "",
  memoryExtraction: true,
  skillProposal: true,
  parallelToolCalls: true,
  knowledgeNudge: true,
  progressNudge: true,
  planNudge: true,
  vision: false,
  exfiltrationGuard: true,
  fallbacks: [],
  routing: {},
  extraHeaders: "",
  mcpServers: [],
  costPerMTokIn: 0,
  costPerMTokOut: 0,
  maxSpendPerRun: 0,
  maxConcurrentDetached: 2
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

export type SnapshotPayload = {
  url: string;
  title: string;
  nodes: SnapshotNode[];
  total: number;
  truncated: boolean;
  generation: number;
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

export type AgentStatus = "idle" | "thinking" | "acting" | "waiting-approval";

export type ApprovalRequest = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
};

export type ModelTurn = {
  text: string;
  toolCalls: ToolCallRequest[];
  finishReason: string | null;
  usage?: { prompt: number; completion: number };
};

/* ------------------------------------------------------------------ */
/* Autonomy                                                            */
/* ------------------------------------------------------------------ */

export type Schedule =
  | { kind: "once"; at: number }
  | { kind: "interval"; everyMs: number }
  | { kind: "cron"; expr: string };

export type Job = {
  id: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  timezone: string;
  enabled: boolean;
  catchUp: "skip" | "once";
  /** Each job keeps its own transcript so runs stay inspectable. */
  chatId: string;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: RunStatus;
  runCount: number;
  failureCount: number;
};

export type TaskStatus = "queued" | "running" | "done" | "error" | "cancelled";

export type Task = {
  id: string;
  chatId: string;
  parentTaskId?: string;
  goal: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  result?: string;
  error?: string;
  depth: number;
};

/* ------------------------------------------------------------------ */
/* Memory                                                              */
/* ------------------------------------------------------------------ */

export type MemoryKind = "fact" | "preference" | "entity" | "episode" | "procedure";

export type Memory = {
  id: string;
  kind: MemoryKind;
  text: string;
  tags: string[];
  /** "global" | "site:<host>" | "project:<name>" */
  scope: string;
  strength: number;
  createdAt: number;
  lastUsedAt: number;
  sourceRunId?: string;
  embedding?: number[];
};

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

export type SkillParam = { name: string; description: string; required?: boolean };

export type Skill = {
  id: string;
  name: string;
  description: string;
  whenToUse: string;
  params: SkillParam[];
  body: string;
  code?: string;
  version: number;
  tags: string[];
  /** agentskills.io: only offer this skill when every listed toolset is mounted. */
  requiresToolsets?: string[];
  /** agentskills.io: hide this skill once any of these toolsets is available. */
  fallbackForToolsets?: string[];
  createdAt: number;
  updatedAt: number;
  uses: number;
  successes: number;
};

/* ------------------------------------------------------------------ */
/* Policy, artifacts, providers                                        */
/* ------------------------------------------------------------------ */

export type SitePolicy = {
  host: string;
  policy: "allow" | "ask" | "block";
  notes?: string;
  updatedAt: number;
};

/* ------------------------------------------------------------------ */
/* Memory extraction                                                   */
/* ------------------------------------------------------------------ */

export type MemoryCandidate = {
  text: string;
  kind: MemoryKind;
  scope: string;
  tags: string[];
};

/** Durable statements a run suggested. Nothing is stored until the user saves it. */
export type MemoryReview = {
  id: string;
  runId: string;
  chatId: string;
  candidates: MemoryCandidate[];
};

/** A reusable procedure a complex run suggested. Nothing is saved until the user confirms. */
export type SkillCandidate = {
  name: string;
  description: string;
  whenToUse: string;
  body: string;
};

export type SkillReview = {
  id: string;
  runId: string;
  chatId: string;
  candidates: SkillCandidate[];
};

export type Artifact = {
  id: string;
  runId?: string;
  name: string;
  mime: string;
  kind: "text" | "json" | "image" | "file";
  size: number;
  text?: string;
  /** Raw bytes for binary documents (docx/xlsx/pdf); decoded on ingestion. */
  base64?: string;
  sourceUrl?: string;
  createdAt: number;
};

export type ModelProfile = {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  toolMode: "auto" | "native" | "text";
};
