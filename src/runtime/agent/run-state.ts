// Explicit, reducer-owned state for one agent run.
//
// The loop used to carry a dozen loose mutable fields (notes, counters, the
// rolling summary, recent turns, the pending screenshot). They were easy to
// forget to clear and impossible to persist coherently. This module makes the
// run state one typed value, updated only through pure events, so the loop can
// read it with selectors and a checkpoint can serialise it without loss.
//
// Ephemeral channels (the one-shot notes and the pending vision payload) are
// deliberately excluded from `serializeRunState`: a resumed run must not replay
// a nudge or a screenshot it already consumed. Everything else — goal, plan
// reference, facts, entities, decisions, open questions, recent actions,
// evidence/artifact ids, counters and the rolling summary — is durable.

export const RUN_STATE_VERSION = 1;

export type RunPlanRef = {
  chatId: string;
  /** The plan item the loop is working on, or null when there is no plan. */
  itemId: string | null;
  goal?: string;
};

export type RunFact = {
  id: string;
  text: string;
  sourceUrl?: string;
  tool?: string;
  at: number;
};

export type RunEntity = {
  id: string;
  name: string;
  kind?: string;
  note?: string;
  at: number;
};

export type RunDecision = { id: string; text: string; at: number };
export type RunOpenQuestion = { id: string; text: string; at: number };

/** One step's summary of what was said and which tools ran (drift digest input). */
export type RunAction = {
  step: number;
  at: number;
  text?: string;
  tools?: string[];
  outcome?: string;
};

export type RunCounters = {
  callsSinceKnowledge: number;
  stepsSinceProgress: number;
  stepsSinceDrift: number;
  driftStreak: number;
  /** True once the "write a plan" nudge has been shown; reset by a drift replan. */
  planNudged: boolean;
};

export type NumericCounterKey = "callsSinceKnowledge" | "stepsSinceProgress" | "stepsSinceDrift" | "driftStreak";

/** The one-shot system notes the loop injects on exactly one model call. */
export type NoteChannel = "nudge" | "progress" | "drift" | "budget" | "plan";

export type RunNotes = Record<NoteChannel, string>;

export type PendingVision = {
  kind: "send";
  url: string;
  detail: "auto" | "low";
  costNote: string;
};

export type RunState = {
  version: number;
  goal: string;
  plan: RunPlanRef;
  facts: RunFact[];
  entities: RunEntity[];
  decisions: RunDecision[];
  openQuestions: RunOpenQuestion[];
  recentActions: RunAction[];
  evidenceIds: string[];
  artifactIds: string[];
  counters: RunCounters;
  notes: RunNotes;
  pendingVision: PendingVision | null;
  summary: string | null;
};

/** The durable half of `RunState`, safe to persist in a checkpoint. */
export type RunStateSnapshot = Omit<RunState, "notes" | "pendingVision">;

const MAX_FACTS = 40;
const MAX_ENTITIES = 40;
const MAX_DECISIONS = 40;
const MAX_OPEN_QUESTIONS = 20;
const MAX_ACTIONS = 12;
const MAX_EVIDENCE_IDS = 40;
const MAX_ARTIFACT_IDS = 40;

function emptyNotes(): RunNotes {
  return { nudge: "", progress: "", drift: "", budget: "", plan: "" };
}

function emptyCounters(): RunCounters {
  return {
    callsSinceKnowledge: 0,
    stepsSinceProgress: 0,
    stepsSinceDrift: 0,
    driftStreak: 0,
    planNudged: false
  };
}

function boundedPush<T>(list: T[], item: T, max: number): T[] {
  const next = [...list, item];
  return next.length > max ? next.slice(next.length - max) : next;
}

function uniqueIds(list: string[], ids: string[], max: number): string[] {
  const seen = new Set(list);
  const out = [...list];
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > max ? out.slice(out.length - max) : out;
}

export function createRunState(input: { goal: string; chatId: string }): RunState {
  return {
    version: RUN_STATE_VERSION,
    goal: String(input.goal ?? ""),
    plan: { chatId: input.chatId, itemId: null },
    facts: [],
    entities: [],
    decisions: [],
    openQuestions: [],
    recentActions: [],
    evidenceIds: [],
    artifactIds: [],
    counters: emptyCounters(),
    notes: emptyNotes(),
    pendingVision: null,
    summary: null
  };
}

// ---------------------------------------------------------------------------
// Selectors

export function noteOf(state: RunState, channel: NoteChannel): string {
  return state.notes[channel] ?? "";
}

export function summaryOf(state: RunState): string | null {
  return state.summary;
}

export function planRefOf(state: RunState): RunPlanRef {
  return state.plan;
}

export function countersOf(state: RunState): RunCounters {
  return state.counters;
}

export function recentActionsOf(state: RunState): RunAction[] {
  return state.recentActions;
}

export function pendingVisionOf(state: RunState): PendingVision | null {
  return state.pendingVision;
}

export function evidenceIdsOf(state: RunState): string[] {
  return state.evidenceIds;
}

export function artifactIdsOf(state: RunState): string[] {
  return state.artifactIds;
}

export function factsOf(state: RunState): RunFact[] {
  return state.facts;
}

export function entitiesOf(state: RunState): RunEntity[] {
  return state.entities;
}

export function decisionsOf(state: RunState): RunDecision[] {
  return state.decisions;
}

export function openQuestionsOf(state: RunState): RunOpenQuestion[] {
  return state.openQuestions;
}

// ---------------------------------------------------------------------------
// Pure updaters. Each returns a new state and never mutates the input.

export function setNote(state: RunState, channel: NoteChannel, text: string): RunState {
  return { ...state, notes: { ...state.notes, [channel]: String(text ?? "") } };
}

export function clearNote(state: RunState, channel: NoteChannel): RunState {
  return setNote(state, channel, "");
}

/**
 * Clear a note and reset the counter that armed it. This is the only way a
 * note leaves the state, so a nudge can never be delivered twice or linger
 * across steps. An empty note is left alone (no counter reset), matching the
 * old loop's `if (note) { push; clear; reset }` behaviour.
 */
export function consumeNote(state: RunState, channel: NoteChannel): RunState {
  if (!noteOf(state, channel)) return state;
  const cleared = clearNote(state, channel);
  switch (channel) {
    case "nudge":
      return setCounter(cleared, "callsSinceKnowledge", 0);
    case "progress":
      return setCounter(cleared, "stepsSinceProgress", 0);
    case "drift":
      return setCounter(cleared, "stepsSinceDrift", 0);
    case "plan":
      return setPlanNudged(cleared, true);
    case "budget":
      return cleared;
  }
}

export function setSummary(state: RunState, summary: string | null): RunState {
  return { ...state, summary: summary === null ? null : String(summary) };
}

export function setPlanRef(state: RunState, plan: RunPlanRef): RunState {
  return {
    ...state,
    plan: {
      chatId: String(plan.chatId ?? state.plan.chatId),
      itemId: plan.itemId === null || plan.itemId === undefined ? null : String(plan.itemId),
      ...(plan.goal !== undefined
        ? { goal: String(plan.goal) }
        : state.plan.goal
          ? { goal: state.plan.goal }
          : {})
    }
  };
}

export function setCounter(state: RunState, key: NumericCounterKey, value: number): RunState {
  const next = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return { ...state, counters: { ...state.counters, [key]: next } };
}

export function incrCounter(state: RunState, key: NumericCounterKey, by = 1): RunState {
  return setCounter(state, key, state.counters[key] + by);
}

export function setPlanNudged(state: RunState, value: boolean): RunState {
  return { ...state, counters: { ...state.counters, planNudged: value === true } };
}

export function recordAction(state: RunState, action: RunAction): RunState {
  return { ...state, recentActions: boundedPush(state.recentActions, action, MAX_ACTIONS) };
}

export function addEvidenceIds(state: RunState, ids: string[]): RunState {
  return { ...state, evidenceIds: uniqueIds(state.evidenceIds, ids, MAX_EVIDENCE_IDS) };
}

export function addArtifactIds(state: RunState, ids: string[]): RunState {
  return { ...state, artifactIds: uniqueIds(state.artifactIds, ids, MAX_ARTIFACT_IDS) };
}

export function addFact(state: RunState, fact: RunFact): RunState {
  return { ...state, facts: boundedPush(state.facts, fact, MAX_FACTS) };
}

export function addEntity(state: RunState, entity: RunEntity): RunState {
  return { ...state, entities: boundedPush(state.entities, entity, MAX_ENTITIES) };
}

export function addDecision(state: RunState, decision: RunDecision): RunState {
  return { ...state, decisions: boundedPush(state.decisions, decision, MAX_DECISIONS) };
}

export function addOpenQuestion(state: RunState, question: RunOpenQuestion): RunState {
  return { ...state, openQuestions: boundedPush(state.openQuestions, question, MAX_OPEN_QUESTIONS) };
}

export function setPendingVision(state: RunState, vision: PendingVision | null): RunState {
  return { ...state, pendingVision: vision };
}

/** Clear the pending vision after it has been attached to a request. */
export function consumeVision(state: RunState): RunState {
  return state.pendingVision === null ? state : { ...state, pendingVision: null };
}

// ---------------------------------------------------------------------------
// Reducer events. The loop uses the named updaters above; the reducer is the
// single dispatch surface for callers (and tests) that prefer events.

export type RunEvent =
  | { type: "note.set"; channel: NoteChannel; text: string }
  | { type: "note.clear"; channel: NoteChannel }
  | { type: "note.consume"; channel: NoteChannel }
  | { type: "summary.set"; text: string | null }
  | { type: "plan.set"; plan: RunPlanRef }
  | { type: "counter.set"; key: NumericCounterKey; value: number }
  | { type: "counter.incr"; key: NumericCounterKey; by?: number }
  | { type: "planNudged.set"; value: boolean }
  | { type: "action.record"; action: RunAction }
  | { type: "evidence.add"; ids: string[] }
  | { type: "artifact.add"; ids: string[] }
  | { type: "fact.add"; fact: RunFact }
  | { type: "entity.add"; entity: RunEntity }
  | { type: "decision.add"; decision: RunDecision }
  | { type: "question.add"; question: RunOpenQuestion }
  | { type: "vision.set"; vision: PendingVision | null }
  | { type: "vision.consume" };

export function reduce(state: RunState, event: RunEvent): RunState {
  switch (event.type) {
    case "note.set":
      return setNote(state, event.channel, event.text);
    case "note.clear":
      return clearNote(state, event.channel);
    case "note.consume":
      return consumeNote(state, event.channel);
    case "summary.set":
      return setSummary(state, event.text);
    case "plan.set":
      return setPlanRef(state, event.plan);
    case "counter.set":
      return setCounter(state, event.key, event.value);
    case "counter.incr":
      return incrCounter(state, event.key, event.by);
    case "planNudged.set":
      return setPlanNudged(state, event.value);
    case "action.record":
      return recordAction(state, event.action);
    case "evidence.add":
      return addEvidenceIds(state, event.ids);
    case "artifact.add":
      return addArtifactIds(state, event.ids);
    case "fact.add":
      return addFact(state, event.fact);
    case "entity.add":
      return addEntity(state, event.entity);
    case "decision.add":
      return addDecision(state, event.decision);
    case "question.add":
      return addOpenQuestion(state, event.question);
    case "vision.set":
      return setPendingVision(state, event.vision);
    case "vision.consume":
      return consumeVision(state);
  }
}

// ---------------------------------------------------------------------------
// Serialisation. Plain JSON values only, bounded lists, no ephemeral notes.

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function asCounters(value: unknown): RunCounters {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const base = emptyCounters();
  const count = (key: NumericCounterKey): number =>
    Math.max(0, Math.floor(asNumber(raw[key], base[key])));
  return {
    callsSinceKnowledge: count("callsSinceKnowledge"),
    stepsSinceProgress: count("stepsSinceProgress"),
    stepsSinceDrift: count("stepsSinceDrift"),
    driftStreak: count("driftStreak"),
    planNudged: raw.planNudged === true
  };
}

function asPlanRef(value: unknown, chatId: string): RunPlanRef {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    chatId: asString(raw.chatId, chatId),
    itemId: typeof raw.itemId === "string" ? raw.itemId : null,
    ...(typeof raw.goal === "string" ? { goal: raw.goal } : {})
  };
}

export function serializeRunState(state: RunState): RunStateSnapshot {
  return {
    version: RUN_STATE_VERSION,
    goal: state.goal,
    plan: { ...state.plan },
    facts: state.facts.map((fact) => ({ ...fact })),
    entities: state.entities.map((entity) => ({ ...entity })),
    decisions: state.decisions.map((decision) => ({ ...decision })),
    openQuestions: state.openQuestions.map((question) => ({ ...question })),
    recentActions: state.recentActions.map((action) => ({
      ...action,
      ...(action.tools ? { tools: [...action.tools] } : {})
    })),
    evidenceIds: [...state.evidenceIds],
    artifactIds: [...state.artifactIds],
    counters: { ...state.counters },
    summary: state.summary
  };
}

/**
 * Parse a checkpoint's state snapshot. Forgiving by design: a missing, partial
 * or legacy value yields a valid state with defaults rather than throwing. Old
 * checkpoints simply have no snapshot at all and are handled by the caller.
 */
export function deserializeRunState(raw: unknown): RunState | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const plan = asPlanRef(value.plan, "");
  return {
    version: asNumber(value.version, 1),
    goal: asString(value.goal),
    plan,
    facts: asArray(value.facts)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry, index) => ({
        id: asString(entry.id, `fact${index + 1}`),
        text: asString(entry.text),
        ...(asOptionalString(entry.sourceUrl) ? { sourceUrl: asString(entry.sourceUrl) } : {}),
        ...(asOptionalString(entry.tool) ? { tool: asString(entry.tool) } : {}),
        at: asNumber(entry.at)
      }))
      .slice(-MAX_FACTS),
    entities: asArray(value.entities)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry, index) => ({
        id: asString(entry.id, `entity${index + 1}`),
        name: asString(entry.name),
        ...(asOptionalString(entry.kind) ? { kind: asString(entry.kind) } : {}),
        ...(asOptionalString(entry.note) ? { note: asString(entry.note) } : {}),
        at: asNumber(entry.at)
      }))
      .slice(-MAX_ENTITIES),
    decisions: asArray(value.decisions)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry, index) => ({
        id: asString(entry.id, `decision${index + 1}`),
        text: asString(entry.text),
        at: asNumber(entry.at)
      }))
      .slice(-MAX_DECISIONS),
    openQuestions: asArray(value.openQuestions)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry, index) => ({
        id: asString(entry.id, `question${index + 1}`),
        text: asString(entry.text),
        at: asNumber(entry.at)
      }))
      .slice(-MAX_OPEN_QUESTIONS),
    recentActions: asArray(value.recentActions)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry) => ({
        step: asNumber(entry.step),
        at: asNumber(entry.at),
        ...(asOptionalString(entry.text) ? { text: asString(entry.text) } : {}),
        ...(Array.isArray(entry.tools) ? { tools: entry.tools.map((tool) => String(tool)) } : {}),
        ...(asOptionalString(entry.outcome) ? { outcome: asString(entry.outcome) } : {})
      }))
      .slice(-MAX_ACTIONS),
    evidenceIds: uniqueIds(
      [],
      asArray(value.evidenceIds).filter((id): id is string => typeof id === "string"),
      MAX_EVIDENCE_IDS
    ),
    artifactIds: uniqueIds(
      [],
      asArray(value.artifactIds).filter((id): id is string => typeof id === "string"),
      MAX_ARTIFACT_IDS
    ),
    counters: asCounters(value.counters),
    notes: emptyNotes(),
    pendingVision: null,
    summary: typeof value.summary === "string" ? value.summary : null
  };
}

/**
 * Rebuild a live state from a checkpoint snapshot, falling back to a fresh
 * state when the snapshot is absent or unusable. Ephemeral notes and vision
 * always start empty: a resume must not replay a consumed nudge.
 */
export function restoreRunState(
  snapshot: unknown,
  fallback: { goal: string; chatId: string } = { goal: "", chatId: "" }
): RunState {
  const parsed = deserializeRunState(snapshot);
  if (!parsed) return createRunState(fallback);
  return {
    ...parsed,
    version: RUN_STATE_VERSION,
    goal: parsed.goal || fallback.goal,
    plan: { ...parsed.plan, chatId: parsed.plan.chatId || fallback.chatId }
  };
}
