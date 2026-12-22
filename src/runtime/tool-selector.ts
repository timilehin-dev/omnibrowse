/**
 * Two-stage tool-family selector.
 *
 * Stage 1 asks the optional decision model which family of tools the next step
 * most likely needs; stage 2 ranks the tools inside that family (plus the
 * always-mounted core groups) with the local lexical search. The result only
 * decides what is mounted up front — `toolbox_load` can still add any family —
 * and it is advisory: every failure path returns the default groups.
 *
 * The classifier only ever sees the typed `DecisionState` summary (goal, plan
 * step, recent tool names/outcomes, active host, progress note). Page text and
 * tool payloads are not part of that type.
 */

import type { Settings } from "../shared/types";
import { DecisionCache, decideChoice, decisionConfigured, normalizeDecisionSettings } from "./decisions";
import type { DecisionState } from "./decisions";
import { DEFAULT_GROUPS, GROUP_INFO, allGroups, catalog, searchTools, toolsInGroup } from "../tools/registry";
import type { ToolGroup } from "../tools/defs";

/** Mounted on every request, whatever the classifier says. */
export const CORE_GROUPS: readonly ToolGroup[] = ["page", "tabs", "system", "task"];

/**
 * Deterministic intent hints. They supplement the classifier (and work when it
 * is disabled) so a clearly named capability is mounted without a toolbox_load
 * round trip. The patterns are deliberately narrow: a false positive costs
 * schema tokens on every step, so generic words like "inspect" do not match.
 */
const INTENT_GROUPS: ReadonlyArray<[ToolGroup, RegExp]> = [
  ["network", /\b(?:network|xhr|fetch|api|endpoint|response body|request body|http status|payload)\b/i],
  ["cdp", /\b(?:accessibility|accessibility tree|aria tree|screen reader|computed style|box model|trusted click|file upload)\b/i],
  ["storage", /\b(?:cookie|cookies|localstorage|local storage|sessionstorage|session storage|site data|indexeddb)\b/i],
  ["emulation", /\b(?:emulate|emulation|viewport|user agent|timezone|geolocation|offline|throttle|bandwidth|latency)\b/i]
];

/** Groups implied by the goal, plan step, progress note or recent tool names. */
export function inferToolGroups(input: DecisionState): ToolGroup[] {
  const text = [
    input.goal,
    input.planStep,
    input.progressNote,
    ...(input.recentTools ?? []).map((tool) => tool.name)
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  return INTENT_GROUPS.filter(([, pattern]) => pattern.test(text)).map(([group]) => group);
}

export const TOOL_SELECTION_TOP_K = 6;
const FAMILY_QUESTION_ID = "tool-family";
const FAMILY_INSTRUCTIONS = "Pick the tool family most likely needed for the next step";
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_CACHE_ENTRIES = 64;

export type ToolSelectionSource = "decision" | "fallback" | "disabled";

export type ToolSelection = {
  /** Groups to mount. Core groups are always present. */
  groups: ToolGroup[];
  /** The classifier's family, or null when the default groups were used. */
  primary: ToolGroup | null;
  /** Lexically ranked tool names inside the selected families (telemetry/order). */
  ranked: string[];
  source: ToolSelectionSource;
  confidence: number;
  reason?: string;
};

/** One stage-1 question as handed to the (injectable) decision call. */
export type ToolFamilyRequest = {
  settings: Settings;
  state: DecisionState;
  questionId: string;
  instructions: string;
  criteria: Record<string, string>;
  signal?: AbortSignal;
  cache?: DecisionCache | null;
  confidenceThreshold: number;
};

/** The subset of a decision result the selector acts on. */
export type ToolFamilyDecision = {
  choice: string | null;
  confidence: number;
  source?: "provider" | "cache" | "fallback";
  reason?: string;
};

export type ToolFamilyDecider = (request: ToolFamilyRequest) => Promise<ToolFamilyDecision>;

export type ToolSelectionOptions = {
  /** Run cancellation; forwarded to the provider call. */
  signal?: AbortSignal;
  /** Clock for the selection cache (tests). Default: Date.now. */
  now?: () => number;
  ttlMs?: number;
  topK?: number;
  /** Overrides the configured confidence threshold. */
  confidenceThreshold?: number;
  /** Replaces the decision call (tests). */
  decide?: ToolFamilyDecider;
  /** Cache for the provider call itself; pass null to disable. */
  decisionCache?: DecisionCache | null;
  /** Cache for whole selections; pass null to disable. Default: module cache. */
  cache?: ToolSelectionCache | null;
};

const defaultDecider: ToolFamilyDecider = async (request) => {
  const result = await decideChoice(
    request.settings,
    request.state,
    request.questionId,
    request.instructions,
    request.criteria,
    {
      signal: request.signal,
      cache: request.cache,
      confidenceThreshold: request.confidenceThreshold
    }
  );
  return {
    choice: result.choice,
    confidence: result.confidence,
    source: result.source,
    reason: result.reason
  };
};

/** Groups the classifier may choose from: every non-core group that has tools. */
export function selectableToolGroups(): ToolGroup[] {
  return allGroups().filter(
    (group) => !CORE_GROUPS.includes(group) && toolsInGroup(group).length > 0
  );
}

/**
 * Ask the classifier for a family and rank that family's tools.
 *
 * Never throws: disabled, unconfigured, low-confidence, timed-out, failed and
 * invalid answers all return the core/default groups plus intent hints.
 */
export async function selectToolGroups(
  settings: Settings,
  input: DecisionState,
  options: ToolSelectionOptions = {}
): Promise<ToolSelection> {
  const now = options.now ?? Date.now;
  const topK = Math.max(1, Math.floor(options.topK ?? TOOL_SELECTION_TOP_K));
  const intent = inferToolGroups(input);
  const withIntent = (groups: readonly ToolGroup[]): ToolGroup[] => [...new Set([...groups, ...intent])];
  const fallback = (
    reason: string,
    confidence = 0,
    source: ToolSelectionSource = "fallback"
  ): ToolSelection => {
    const groups = withIntent([...CORE_GROUPS, ...DEFAULT_GROUPS]);
    return {
      groups,
      primary: null,
      ranked: source === "disabled" ? [] : rankSafely(input.goal ?? "", groups, topK),
      source,
      confidence,
      reason
    };
  };

  try {
    if (!decisionConfigured(settings)) return fallback("disabled", 0, "disabled");

    const selectable = selectableToolGroups();
    if (selectable.length === 0) return fallback("no-groups");

    const cache = options.cache === undefined ? defaultSelectionCache : options.cache;
    const key = selectionCacheKey(input);
    const hit = cache?.get(key, now());
    if (hit) return hit;

    const threshold = options.confidenceThreshold ?? normalizeDecisionSettings(settings.decision).confidenceThreshold;
    const criteria: Record<string, string> = {};
    for (const group of selectable) criteria[group] = GROUP_INFO[group];

    const decide = options.decide ?? defaultDecider;
    const decision = await decide({
      settings,
      state: input,
      questionId: FAMILY_QUESTION_ID,
      instructions: FAMILY_INSTRUCTIONS,
      criteria,
      signal: options.signal,
      cache: options.decisionCache,
      confidenceThreshold: threshold
    });

    let result: ToolSelection;
    if (!decision.choice) {
      result = fallback(decision.reason ?? "no-choice", decision.confidence);
    } else if (!Number.isFinite(decision.confidence) || decision.confidence < threshold) {
      result = fallback("low-confidence", Number.isFinite(decision.confidence) ? decision.confidence : 0);
    } else if (!selectable.includes(decision.choice as ToolGroup)) {
      result = fallback("invalid-choice", decision.confidence);
    } else {
      const primary = decision.choice as ToolGroup;
      const groups = withIntent([...CORE_GROUPS, primary]);
      result = {
        groups,
        primary,
        ranked: rankSafely(input.goal ?? "", groups, topK),
        source: "decision",
        confidence: decision.confidence
      };
    }

    // Cache misses on every step would otherwise hammer a struggling provider.
    cache?.set(key, result, options.ttlMs ?? DEFAULT_CACHE_TTL_MS, now());
    return result;
  } catch {
    return fallback("error");
  }
}

function rankSafely(goal: string, groups: readonly ToolGroup[], topK: number): string[] {
  try {
    return rankTools(goal, groups, topK);
  } catch {
    return [];
  }
}

/**
 * Lexical ranking inside the selected families. `searchTools` supplies the
 * relevance order; the family's own tools fill the remaining slots so the list
 * is always useful for telemetry even when the goal matches no description.
 */
function rankTools(goal: string, groups: readonly ToolGroup[], topK: number): string[] {
  const selected = new Set(groups);
  const pool: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const tool of toolsInGroup(group)) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      pool.push(tool.name);
    }
  }
  if (pool.length === 0) return [];

  const ranked: string[] = [];
  const taken = new Set<string>();
  for (const hit of searchTools(goal)) {
    if (!selected.has(hit.group) || taken.has(hit.name)) continue;
    taken.add(hit.name);
    ranked.push(hit.name);
    if (ranked.length >= topK) return ranked;
  }
  for (const name of pool) {
    if (taken.has(name)) continue;
    taken.add(name);
    ranked.push(name);
    if (ranked.length >= topK) break;
  }
  return ranked;
}

/** Hash of the inputs that should change the family, plus the catalog shape. */
export function selectionCacheKey(input: DecisionState): string {
  const tools = (input.recentTools ?? []).map((tool) => tool.name).join(",");
  return hash(
    [input.goal ?? "", input.planStep ?? "", tools, catalogVersion()].join("\u0000")
  );
}

/** Fingerprint of the registered catalog; dynamic MCP tools change it. */
export function catalogVersion(): string {
  return hash(catalog([]).map((entry) => `${entry.group}:${entry.tools.join(",")}`).join("|"));
}

function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(16).padStart(8, "0");
}

type CacheEntry = { value: ToolSelection; expiresAt: number };

/** Small TTL cache keyed by goal + plan step + recent tools + catalog version. */
export class ToolSelectionCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly maxEntries = DEFAULT_CACHE_ENTRIES) {}

  get(key: string, now = Date.now()): ToolSelection | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: ToolSelection, ttlMs: number, now = Date.now()): void {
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

export const defaultSelectionCache = new ToolSelectionCache();
