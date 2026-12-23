// User settings and the defaults every store merges over.

/**
 * Optional external constrained-classifier provider. It is advisory only:
 * policy, provenance and approvals stay deterministic and local. Disabled and
 * empty by default, so an unconfigured install never makes a network call.
 */
export type DecisionSettings = {
  enabled: boolean;
  /** Base URL; `/decisions` is appended unless an endpoint override is set. */
  baseUrl: string;
  /** Full endpoint override for providers with a different path. */
  endpoint: string;
  model: string;
  apiKey: string;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** Answers below this confidence fall back to local heuristics. */
  confidenceThreshold: number;
};

export type PowerSettings = {
  /** Master switch. The optional debugger permission is requested when this is enabled. */
  enabled: boolean;
  trustedInput: boolean;
  evaluate: boolean;
  upload: boolean;
  fullshot: boolean;
  pdf: boolean;
  accessibility: boolean;
  networkBodies: boolean;
  emulation: boolean;
};

export type DataSettings = {
  storage: boolean;
  cookies: boolean;
  history: boolean;
  bookmarks: boolean;
  downloads: boolean;
  clipboard: boolean;
  capture: boolean;
};

export type CapabilitySettings = {
  power: PowerSettings;
  data: DataSettings;
};

export type Settings = {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  toolMode: "auto" | "native" | "text";
  /** Allow an automatic native→text-protocol retry when a provider rejects native tool calls. */
  textProtocolFallback: boolean;
  maxSteps: number;
  approvalMode: "ask" | "allow-all";
  /** User-controlled capability packs. Power mode is granted through an optional permission. */
  capabilities: CapabilitySettings;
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
  /** Show tool steps and intermediate reasoning in the transcript. Off = deliverable-only chat. */
  showActivity: boolean;
  /** Block page-derived text from being sent to another host or outbound channel. */
  exfiltrationGuard: boolean;
  /** Ordered fallback providers, tried when the primary errors or is unreachable. */
  fallbacks: Array<{ baseUrl: string; apiKey: string; model: string }>;
  routing: { extraction?: string; compaction?: string; drift?: string };
  /** Optional constrained-classifier provider used for routing hints and gates. */
  decision: DecisionSettings;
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
  textProtocolFallback: true,
  maxSteps: 30,
  approvalMode: "ask",
  capabilities: {
    power: {
      enabled: false,
      trustedInput: true,
      evaluate: false,
      upload: false,
      fullshot: true,
      pdf: true,
      accessibility: true,
      networkBodies: false,
      emulation: true
    },
    data: {
      storage: true,
      cookies: true,
      history: true,
      bookmarks: true,
      downloads: true,
      clipboard: true,
      capture: true
    }
  },
  autonomy: "standard",
  embeddingsModel: "",
  memoryExtraction: true,
  skillProposal: true,
  parallelToolCalls: true,
  knowledgeNudge: true,
  progressNudge: true,
  planNudge: true,
  vision: false,
  showActivity: false,
  exfiltrationGuard: true,
  fallbacks: [],
  routing: {},
  decision: {
    enabled: false,
    baseUrl: "",
    endpoint: "",
    model: "",
    apiKey: "",
    timeoutMs: 2500,
    confidenceThreshold: 0.6
  },
  extraHeaders: "",
  mcpServers: [],
  costPerMTokIn: 0,
  costPerMTokOut: 0,
  maxSpendPerRun: 0,
  maxConcurrentDetached: 2
};

/** Merge stored settings without dropping newly added nested defaults. */
export function mergeSettings(stored?: Partial<Settings> | null): Settings {
  const value = stored ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...value,
    routing: { ...DEFAULT_SETTINGS.routing, ...(value.routing ?? {}) },
    decision: { ...DEFAULT_SETTINGS.decision, ...(value.decision ?? {}) },
    capabilities: {
      power: { ...DEFAULT_SETTINGS.capabilities.power, ...(value.capabilities?.power ?? {}) },
      data: { ...DEFAULT_SETTINGS.capabilities.data, ...(value.capabilities?.data ?? {}) }
    }
  };
}
