/**
 * Decision service: the privacy boundary, cache and confidence policy around
 * the optional external constrained classifier.
 *
 * Callers hand in a small, typed snapshot of the run — never page content.
 * `redactedState()` is the only renderer, and it reads an explicit allowlist:
 * goal, current plan step, last tool names/outcomes, active host and a progress
 * note. Extra properties (page text, snapshots, cookies, storage, memories,
 * profile, credentials, tool payloads) are ignored by construction.
 *
 * The service is best-effort. Disabled, unconfigured, timed-out, failed,
 * malformed and low-confidence calls all return a typed fallback with
 * `choice: null`; the caller keeps its deterministic local heuristic.
 */

import { DEFAULT_SETTINGS, type DecisionSettings } from "../shared/types";
import {
  DecisionError,
  decisionChoice as callDecisionChoice,
  emptyUsage,
  type DecisionUsage
} from "../providers/decision";
import { redactSecrets } from "../lib/redact";

export type DecisionToolOutcome = "ok" | "error" | "denied" | "running" | "timeout" | "skipped";

export type DecisionStateTool = {
  name: string;
  outcome?: DecisionToolOutcome;
};

/** The complete set of run facts the classifier may see. */
export type DecisionState = {
  goal?: string;
  planStep?: string;
  recentTools?: DecisionStateTool[];
  activeHost?: string;
  progressNote?: string;
};

export type DecisionSource = "provider" | "cache" | "fallback";

export type DecisionFallbackReason =
  | "disabled"
  | "unconfigured"
  | "invalid-question"
  | "empty-state"
  | "timeout"
  | "http"
  | "network"
  | "malformed"
  | "aborted"
  | "low-confidence"
  | "error";

export type DecisionChoiceResult = {
  /** The accepted choice, or null when the caller must fall back locally. */
  choice: string | null;
  /** The provider's pick even when it was below the confidence threshold. */
  suggestedChoice: string | null;
  probabilities: Record<string, number>;
  confidence: number;
  source: DecisionSource;
  reason?: DecisionFallbackReason;
  /** Safe, key-scrubbed detail for diagnostics. */
  error?: string;
  /** True when a provider request was actually attempted. */
  attempted: boolean;
  usage: DecisionUsage;
  elapsedMs: number;
  model?: string;
  questionId: string;
};

export type DecisionSettingsSource = {
  decision?: Partial<DecisionSettings> | null;
};

export type DecideChoiceOptions = {
  /** Cancels the provider call (run abort). */
  signal?: AbortSignal;
  /** Overrides the configured confidence threshold. */
  confidenceThreshold?: number;
  /** Share one cache per run; pass null to disable caching. Default: module cache. */
  cache?: DecisionCache | null;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** Usage sink; defaults to the module-level ledger. */
  usage?: DecisionUsageLedger;
};

const MAX_GOAL = 240;
const MAX_PLAN_STEP = 200;
const MAX_PROGRESS = 240;
const MAX_HOST = 120;
const MAX_TOOL_NAME = 60;
const MAX_TOOLS = 5;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_CACHE_ENTRIES = 128;

const TOOL_OUTCOMES = new Set<DecisionToolOutcome>(["ok", "error", "denied", "running", "timeout", "skipped"]);

export function normalizeDecisionSettings(value?: Partial<DecisionSettings> | null): DecisionSettings {
  const base = DEFAULT_SETTINGS.decision;
  const input = value ?? {};
  return {
    enabled: input.enabled === true,
    baseUrl: typeof input.baseUrl === "string" ? input.baseUrl.trim() : base.baseUrl,
    endpoint: typeof input.endpoint === "string" ? input.endpoint.trim() : base.endpoint,
    model: typeof input.model === "string" ? input.model.trim() : base.model,
    apiKey: typeof input.apiKey === "string" ? input.apiKey.trim() : base.apiKey,
    timeoutMs: clampNumber(input.timeoutMs, base.timeoutMs, 250, 60_000),
    confidenceThreshold: clampNumber(input.confidenceThreshold, base.confidenceThreshold, 0, 1)
  };
}

/** True when the provider has everything it needs for a network call. */
export function decisionConfigured(settings: DecisionSettingsSource): boolean {
  const config = normalizeDecisionSettings(settings.decision);
  return config.enabled && Boolean(config.model) && Boolean(config.apiKey) && Boolean(config.endpoint || config.baseUrl);
}

/**
 * Render the allowlisted run summary. Every field is read explicitly, so any
 * other property on the input is never serialised.
 */
export function redactedState(state: DecisionState | null | undefined): string {
  if (!state || typeof state !== "object") return "";
  const lines: string[] = [];

  const goal = safeText(state.goal, MAX_GOAL);
  if (goal) lines.push(`Goal: ${goal}`);

  const planStep = safeText(state.planStep, MAX_PLAN_STEP);
  if (planStep) lines.push(`Plan step: ${planStep}`);

  const host = safeHost(state.activeHost);
  if (host) lines.push(`Active host: ${host}`);

  const tools = safeTools(state.recentTools);
  if (tools.length > 0) {
    const rendered = tools.map((tool) => (tool.outcome ? `${tool.name} (${tool.outcome})` : tool.name));
    lines.push(`Recent tools: ${rendered.join(", ")}`);
  }

  const progress = safeText(state.progressNote, MAX_PROGRESS);
  if (progress) lines.push(`Progress note: ${progress}`);

  return lines.join("\n");
}

function safeText(value: unknown, max: number): string {
  const text = redactSecrets(String(value ?? ""))
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Reduce a URL or bare host to its host, so paths and queries never travel. */
function safeHost(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.host.slice(0, MAX_HOST);
  } catch {
    return raw.replace(/[^\w.:-]/g, "").slice(0, MAX_HOST);
  }
}

function safeTools(value: unknown): DecisionStateTool[] {
  if (!Array.isArray(value)) return [];
  const tools: DecisionStateTool[] = [];
  for (const entry of value.slice(-MAX_TOOLS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = safeText(record.name, MAX_TOOL_NAME);
    if (!name) continue;
    const outcome = typeof record.outcome === "string" && TOOL_OUTCOMES.has(record.outcome as DecisionToolOutcome)
      ? (record.outcome as DecisionToolOutcome)
      : undefined;
    tools.push({ name, ...(outcome ? { outcome } : {}) });
  }
  return tools;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Stable cache key: model + redacted state + question + criteria. */
export function decisionCacheKey(input: {
  model: string;
  state: string;
  questionId: string;
  instructions: string;
  criteria: Record<string, string>;
}): string {
  const criteria = JSON.stringify(
    Object.keys(input.criteria)
      .sort()
      .map((label) => [label, input.criteria[label]])
  );
  return hash([input.model, input.state, input.questionId, input.instructions, criteria].join("\u0000"));
}

function hash(text: string): string {
  return `${fnv1a(text, 0x811c9dc5).toString(16).padStart(8, "0")}${fnv1a(text, 0x9e3779b9).toString(16).padStart(8, "0")}`;
}

function fnv1a(text: string, seed: number): number {
  let hashValue = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hashValue ^= text.charCodeAt(index);
    hashValue = Math.imul(hashValue, 0x01000193);
  }
  return hashValue >>> 0;
}

type CacheEntry = { value: DecisionChoiceResult; expiresAt: number };

/** Small TTL cache; keyed by content, so a catalog or state change misses. */
export class DecisionCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly maxEntries = DEFAULT_CACHE_ENTRIES) {}

  get(key: string, now = Date.now()): DecisionChoiceResult | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: DecisionChoiceResult, ttlMs: number, now = Date.now()): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: now + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const defaultDecisionCache = new DecisionCache();

export type DecisionUsageTotals = {
  calls: number;
  providerCalls: number;
  cacheHits: number;
  fallbacks: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  byReason: Record<string, number>;
};

function emptyTotals(): DecisionUsageTotals {
  return {
    calls: 0,
    providerCalls: 0,
    cacheHits: 0,
    fallbacks: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cost: 0,
    byReason: {}
  };
}

export class DecisionUsageLedger {
  private totals = emptyTotals();

  record(result: DecisionChoiceResult): void {
    this.totals.calls += 1;
    if (result.attempted) this.totals.providerCalls += 1;
    if (result.source === "cache") this.totals.cacheHits += 1;
    if (result.source === "fallback") {
      this.totals.fallbacks += 1;
      const reason = result.reason ?? "error";
      this.totals.byReason[reason] = (this.totals.byReason[reason] ?? 0) + 1;
    }
    this.totals.inputTokens += result.usage.inputTokens;
    this.totals.outputTokens += result.usage.outputTokens;
    this.totals.totalTokens += result.usage.totalTokens;
    this.totals.cost += result.usage.cost;
  }

  snapshot(): DecisionUsageTotals {
    return { ...this.totals, byReason: { ...this.totals.byReason } };
  }

  reset(): void {
    this.totals = emptyTotals();
  }
}

export const decisionUsage = new DecisionUsageLedger();

/**
 * Ask one choice question, applying cache, confidence and fallback policy.
 *
 * `criteria` is the choice catalog (`{ label: description }`). A result with
 * `choice: null` means "use the local heuristic"; `suggestedChoice` still shows
 * what the classifier would have picked.
 */
export async function decideChoice(
  settings: DecisionSettingsSource,
  state: DecisionState,
  questionId: string,
  instructions: string,
  criteria: Record<string, string>,
  options: DecideChoiceOptions = {}
): Promise<DecisionChoiceResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const config = normalizeDecisionSettings(settings?.decision);
  const ledger = options.usage ?? decisionUsage;

  const finish = (result: DecisionChoiceResult): DecisionChoiceResult => {
    ledger.record(result);
    return result;
  };

  const fallback = (
    reason: DecisionFallbackReason,
    extra: { attempted?: boolean; error?: string } = {}
  ): DecisionChoiceResult =>
    finish({
      choice: null,
      suggestedChoice: null,
      probabilities: {},
      confidence: 0,
      source: "fallback",
      reason,
      attempted: extra.attempted ?? false,
      error: extra.error,
      usage: emptyUsage(),
      elapsedMs: now() - startedAt,
      questionId
    });

  if (!config.enabled) return fallback("disabled");
  if (!config.model || !config.apiKey || !(config.endpoint || config.baseUrl)) return fallback("unconfigured");
  if (!questionId.trim() || !instructions.trim() || Object.keys(criteria ?? {}).length === 0) {
    return fallback("invalid-question");
  }

  const stateText = redactedState(state);
  if (!stateText) return fallback("empty-state");

  const cache = options.cache === undefined ? defaultDecisionCache : options.cache;
  const cacheKey = decisionCacheKey({ model: config.model, state: stateText, questionId, instructions, criteria });

  if (cache) {
    const hit = cache.get(cacheKey, now());
    if (hit) {
      return finish({
        ...hit,
        source: "cache",
        reason: undefined,
        error: undefined,
        attempted: false,
        usage: emptyUsage(),
        elapsedMs: now() - startedAt,
        questionId
      });
    }
  }

  let answer: Awaited<ReturnType<typeof callDecisionChoice>>;
  try {
    answer = await callDecisionChoice(
      {
        baseUrl: config.baseUrl,
        endpoint: config.endpoint,
        model: config.model,
        apiKey: config.apiKey,
        timeoutMs: options.timeoutMs ?? config.timeoutMs
      },
      { state: stateText, questionId, instructions, criteria },
      { signal: options.signal, timeoutMs: options.timeoutMs ?? config.timeoutMs, fetch: options.fetch }
    );
  } catch (error) {
    return fallback(fallbackReason(error), {
      attempted: true,
      error: redactSecrets(error instanceof Error ? error.message : String(error))
    });
  }

  const threshold = clampNumber(options.confidenceThreshold, config.confidenceThreshold, 0, 1);
  const base = {
    suggestedChoice: answer.answer.choice,
    probabilities: answer.answer.probabilities,
    confidence: answer.answer.confidence,
    usage: answer.usage,
    model: answer.model,
    questionId,
    attempted: true
  };

  if (!Number.isFinite(answer.answer.confidence) || answer.answer.confidence < threshold) {
    return finish({
      ...base,
      choice: null,
      source: "fallback",
      reason: "low-confidence",
      elapsedMs: now() - startedAt
    });
  }

  const accepted: DecisionChoiceResult = {
    ...base,
    choice: answer.answer.choice,
    source: "provider",
    elapsedMs: now() - startedAt
  };
  cache?.set(cacheKey, accepted, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS, now());
  return finish(accepted);
}

function fallbackReason(error: unknown): DecisionFallbackReason {
  if (error instanceof DecisionError) {
    switch (error.kind) {
      case "timeout":
        return "timeout";
      case "http":
        return "http";
      case "malformed":
        return "malformed";
      case "network":
        return "network";
      case "aborted":
        return "aborted";
      case "config":
        return "unconfigured";
    }
  }
  return "error";
}
