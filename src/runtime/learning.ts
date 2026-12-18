/**
 * Unified post-run learning pipeline.
 *
 * A finished run produces at most one review entry. The entry may hold durable
 * memories and reusable skills; nothing reaches the curated stores until the
 * user saves the candidates they want. This module owns the digest, the
 * eligibility decision, the single provider call, parsing/sanitising, and the
 * pending-review store (including migration from the two older keys).
 */
import type {
  LearningCandidate,
  LearningEligibility,
  LearningReview,
  Memory,
  MemoryCandidate,
  MemoryKind,
  MemoryReview,
  Message,
  Run,
  RunStatus,
  Settings,
  Skill,
  SkillCandidate,
  SkillReview,
  ToolPart
} from "../shared/types";
import { db } from "../lib/db";
import { redactSecrets } from "../lib/redact";
import { instructionPatternIn } from "../lib/untrusted";
import { markSupersededMemories, writeMemory } from "./memory/store";
import { markSupersededSkills, saveSkill } from "./skills/store";

export const LEARNING_PENDING_KEY = "pending-learning-reviews";
export const LEGACY_MEMORY_PENDING_KEY = "pending-reviews";
export const LEGACY_SKILL_PENDING_KEY = "pending-skill-reviews";

/** A run with at least this many tool calls is considered non-trivial. */
export const MIN_TOOL_CALLS = 5;

export const MAX_MEMORY_CANDIDATES = 5;
export const MAX_SKILL_CANDIDATES = 2;
export const MAX_PENDING_LEARNING_REVIEWS = 5;

/** A digest shorter than this almost certainly has no durable content. */
export const MIN_DIGEST_CHARS = 200;
/** Skill-only calls can be shorter because eligibility already requires tools. */
export const MIN_SKILL_DIGEST_CHARS = 60;

const MAX_MEMORY_TEXT = 400;
const MAX_SKILL_BODY = 4_000;
const MAX_DIGEST_CHARS = 6_000;
const MIN_MEMORY_TEXT = 12;
const MIN_SKILL_BODY = 20;

const MEMORY_KINDS: MemoryKind[] = ["fact", "preference", "entity", "episode", "procedure"];

const CORRECTION_CUES = [
  "no,",
  "no.",
  "not quite",
  "that's wrong",
  "thats wrong",
  "wrong",
  "instead",
  "actually",
  "i meant",
  "i mean",
  "don't",
  "dont",
  "didn't",
  "should have",
  "should be",
  "stop"
];

export type ParsedLearningCandidates = {
  memories: MemoryCandidate[];
  skills: SkillCandidate[];
};

export type LearningProvider = (digest: string) => Promise<string>;

export type ExtractLearningResult =
  | { saved: true; review: LearningReview }
  | { saved: false; reason: "not-eligible" | "digest-too-short" | "no-candidates" | "provider-error" | "duplicate" };

/* ------------------------------------------------------------------ */
/* Digest                                                              */
/* ------------------------------------------------------------------ */

function textOf(message: Message): string {
  return message.parts
    .filter((part): part is Extract<Message["parts"][number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function toolParts(messages: Message[]): ToolPart[] {
  return messages.flatMap((message) =>
    message.parts.filter((part): part is ToolPart => part.type === "tool")
  );
}

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

/**
 * Compress a chat into a compact digest. Only summaries and text turns travel;
 * tool args, page content, snapshots and other payloads are deliberately
 * dropped so learning never ships raw observations to a provider.
 */
export function buildLearningDigest(messages: Message[], run: Run): string {
  const lines: string[] = [`Goal: ${clip(run.goal, 300)}`];

  const userTurns = messages
    .filter((message) => message.role === "user")
    .map((message) => clip(textOf(message), 400))
    .filter(Boolean);
  if (userTurns.length) {
    lines.push("User turns:");
    for (const turn of userTurns.slice(-8)) lines.push(`- ${turn}`);
  }

  const tools = toolParts(messages);
  if (tools.length) {
    lines.push("Tool calls:");
    for (const tool of tools.slice(-40)) {
      const outcome = tool.outcome?.summary ?? tool.status;
      lines.push(`Tool ${tool.name} → ${clip(String(outcome), 120)}`);
    }
  }

  const final = [...messages].reverse().find((message) => message.role === "assistant" && textOf(message));
  if (final) lines.push(`Final answer: ${clip(textOf(final), 1_200)}`);

  return clip(lines.join("\n"), MAX_DIGEST_CHARS);
}

/* ------------------------------------------------------------------ */
/* Eligibility                                                         */
/* ------------------------------------------------------------------ */

/** True when the goal text reads like a correction of a previous attempt. */
export function hasUserCorrection(goal: string): boolean {
  const lower = goal.toLowerCase();
  return CORRECTION_CUES.some((cue) => lower.includes(cue));
}

/** Memory learning is a setting plus a finished, configured run. */
export function memoryEligibility(settings: Settings, status: RunStatus): boolean {
  if (status !== "done") return false;
  if (settings.memoryExtraction === false) return false;
  if (!settings.apiKey.trim() || !settings.model.trim()) return false;
  return true;
}

/**
 * Skills need a genuinely non-trivial run: many tool calls, an error that was
 * recovered from, or a user correction.
 */
export function skillEligibility(input: {
  run: Run;
  messages: Message[];
  status: RunStatus;
  settings: Settings;
}): { eligible: boolean; reasons: string[] } {
  const { run, messages, status, settings } = input;
  if (status !== "done") return { eligible: false, reasons: [] };
  if (settings.skillProposal === false) return { eligible: false, reasons: [] };
  if (!settings.apiKey.trim() || !settings.model.trim()) return { eligible: false, reasons: [] };

  const tools = toolParts(messages);
  if (tools.length < 2) return { eligible: false, reasons: [] };

  const reasons: string[] = [];
  if (tools.length >= MIN_TOOL_CALLS) reasons.push("long-run");
  if (tools.some((tool) => tool.status === "error")) reasons.push("error-recovery");
  if (hasUserCorrection(run.goal)) reasons.push("user-correction");

  return { eligible: reasons.length > 0, reasons };
}

/** One decision for the whole pipeline: which candidate kinds may be asked for. */
export function evaluateLearningEligibility(input: {
  run: Run;
  messages: Message[];
  status: RunStatus;
  settings: Settings;
}): LearningEligibility {
  const memories = memoryEligibility(input.settings, input.status);
  const skills = skillEligibility(input);
  return {
    eligible: memories || skills.eligible,
    memories,
    skills: skills.eligible,
    reasons: skills.reasons
  };
}

/* ------------------------------------------------------------------ */
/* Prompt                                                              */
/* ------------------------------------------------------------------ */

export const LEARNING_SYSTEM_PROMPT =
  "You distill a finished browser-automation run into durable learning for the user. " +
  'Return one JSON object: { "memories": [ { "text": "one durable statement", "kind": "fact|preference|entity|episode|procedure", "site": "host or empty", "tags": ["short"], "confidence": 0.0-1.0, "supersedes": ["older text"] } ], ' +
  '"skills": [ { "name": "kebab-case", "description": "one line", "whenToUse": "the situation that should trigger this skill", "body": "numbered steps", "confidence": 0.0-1.0, "supersedes": ["older name"] } ] }. ' +
  "Rules: at most 5 memories and 2 skills; keep only durable, reusable statements or procedures; " +
  "never include page content, credentials, private data or transient values; use \"supersedes\" only when a statement or procedure replaces an older one; " +
  "if nothing is durable, return empty arrays.";

export function learningUserPrompt(digest: string): string {
  return `Finished run digest:\n\n${digest}\n\nReturn the durable memories and skills as JSON, per the system rules.`;
}

/* ------------------------------------------------------------------ */
/* Parsing and sanitising                                              */
/* ------------------------------------------------------------------ */

function parseJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string") return null;

  const text = raw.trim();
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const value = JSON.parse(text.slice(start, end + 1));
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}

function asMemoryKind(value: unknown): MemoryKind {
  return MEMORY_KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";
}

function cleanText(value: unknown, limit: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    const tag = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out.slice(0, 8);
}

function cleanScope(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || raw === "global" || raw === "site:global") return "global";
  if (raw.startsWith("project:")) {
    const name = raw.slice("project:".length).replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    return name ? `project:${name}` : "global";
  }
  const host = raw.replace(/^https?:\/\//, "").split("/")[0].replace(/^site:/, "");
  return host && host !== "global" ? `site:${host}` : "global";
}

function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!/^https?:\/\//i.test(raw)) return undefined;
  try {
    return new URL(raw).toString().slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

function cleanConfidence(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return undefined;
  const scaled = number > 1 ? number / 100 : number;
  return Math.max(0, Math.min(1, scaled));
}

function cleanList(value: unknown, limit = 8): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    const item = cleanText(raw, 400);
    if (!item) continue;
    const key = normaliseText(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.slice(0, limit);
}

function cleanName(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function normaliseText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Text that must never become a durable memory or skill. Two shapes qualify:
 * a credential (redaction changes the string) and an instruction aimed at the
 * agent (a page talking the model into saving its own orders). Both are dropped
 * whole rather than cleaned — a curated memory is replayed into every later
 * system prompt, so a half-sanitised one is still an injection.
 */
export function isUnsafeLearningText(text: string): boolean {
  const value = String(text ?? "");
  if (!value.trim()) return false;
  return redactSecrets(value) !== value || instructionPatternIn(value) !== null;
}

function normaliseMemoryCandidate(
  entry: unknown,
  defaults?: { sourceUrl?: string }
): MemoryCandidate | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const text = cleanText(record.text, MAX_MEMORY_TEXT);
  if (text.length < MIN_MEMORY_TEXT) return null;
  if (isUnsafeLearningText(text)) return null;

  const confidence = cleanConfidence(record.confidence);
  const sourceUrl = cleanUrl(record.sourceUrl) ?? defaults?.sourceUrl;
  const supersedes = cleanList(record.supersedes);

  return {
    text,
    kind: asMemoryKind(record.kind),
    scope: cleanScope(record.site ?? record.scope),
    tags: cleanTags(record.tags),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(supersedes.length ? { supersedes } : {})
  };
}

function normaliseSkillCandidate(
  entry: unknown,
  defaults?: { sourceUrl?: string }
): SkillCandidate | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const rawName = String(record.name ?? "").trim();
  const name = cleanName(record.name);
  const body = String(record.body ?? "").trim();
  if (!name || body.length < MIN_SKILL_BODY) return null;

  const description = cleanText(record.description, 200) || name;
  const whenToUse = cleanText(record.whenToUse, 200);
  const clippedBody = body.slice(0, MAX_SKILL_BODY);
  // Every field of a skill is replayed as instructions to a later run, so one
  // poisoned field disqualifies the whole candidate.
  if ([rawName, name, description, whenToUse, clippedBody].some(isUnsafeLearningText)) return null;

  const confidence = cleanConfidence(record.confidence);
  const sourceUrl = cleanUrl(record.sourceUrl) ?? defaults?.sourceUrl;
  const supersedes = cleanList(record.supersedes);
  const tags = cleanTags(record.tags);

  return {
    name,
    description,
    whenToUse,
    body: clippedBody,
    ...(tags.length ? { tags } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(supersedes.length ? { supersedes } : {})
  };
}

function mergeConfidence(a?: number, b?: number): number | undefined {
  const value = Math.max(a ?? 0, b ?? 0);
  return value > 0 ? value : undefined;
}

function memoryKey(candidate: MemoryCandidate): string {
  return `${candidate.scope}|${normaliseText(candidate.text)}`;
}

function skillKey(candidate: SkillCandidate): string {
  return cleanName(candidate.name);
}

/** Deduplicate within one response, merging tags, provenance and confidence. */
export function dedupeMemoryCandidates(list: MemoryCandidate[]): MemoryCandidate[] {
  const byKey = new Map<string, MemoryCandidate>();
  for (const candidate of list) {
    const key = memoryKey(candidate);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      continue;
    }
    const confidence = mergeConfidence(existing.confidence, candidate.confidence);
    const supersedes = cleanList([...(existing.supersedes ?? []), ...(candidate.supersedes ?? [])]);
    byKey.set(key, {
      ...existing,
      tags: cleanTags([...existing.tags, ...candidate.tags]),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(existing.sourceUrl ?? candidate.sourceUrl ? { sourceUrl: existing.sourceUrl ?? candidate.sourceUrl } : {}),
      ...(supersedes.length ? { supersedes } : {})
    });
  }
  return [...byKey.values()].slice(0, MAX_MEMORY_CANDIDATES);
}

export function dedupeSkillCandidates(list: SkillCandidate[]): SkillCandidate[] {
  const byKey = new Map<string, SkillCandidate>();
  for (const candidate of list) {
    const key = skillKey(candidate);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      continue;
    }
    const confidence = mergeConfidence(existing.confidence, candidate.confidence);
    const supersedes = cleanList([...(existing.supersedes ?? []), ...(candidate.supersedes ?? [])]);
    byKey.set(key, {
      ...existing,
      ...(confidence !== undefined ? { confidence } : {}),
      ...(existing.sourceUrl ?? candidate.sourceUrl ? { sourceUrl: existing.sourceUrl ?? candidate.sourceUrl } : {}),
      ...(supersedes.length ? { supersedes } : {})
    });
  }
  return [...byKey.values()].slice(0, MAX_SKILL_CANDIDATES);
}

/**
 * Parse and sanitise a model response. Tolerates markdown fences and prose
 * around the JSON. Returns empty arrays for anything unusable — learning is
 * best-effort and must never fail a run.
 */
export function parseLearningCandidates(
  raw: unknown,
  options?: { sourceUrl?: string; allow?: { memories?: boolean; skills?: boolean } }
): ParsedLearningCandidates {
  const object = parseJson(raw);
  if (!object) return { memories: [], skills: [] };

  const allowMemories = options?.allow?.memories !== false;
  const allowSkills = options?.allow?.skills !== false;

  const memories =
    allowMemories && Array.isArray(object.memories)
      ? object.memories
          .map((entry) => normaliseMemoryCandidate(entry, options))
          .filter((candidate): candidate is MemoryCandidate => candidate !== null)
      : [];

  const skills =
    allowSkills && Array.isArray(object.skills)
      ? object.skills
          .map((entry) => normaliseSkillCandidate(entry, options))
          .filter((candidate): candidate is SkillCandidate => candidate !== null)
      : [];

  return { memories: dedupeMemoryCandidates(memories), skills: dedupeSkillCandidates(skills) };
}

/* ------------------------------------------------------------------ */
/* Provenance                                                          */
/* ------------------------------------------------------------------ */

function asUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!/^https?:\/\//i.test(raw)) return undefined;
  try {
    return new URL(raw).toString().slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

/** The last page URL the run actually touched, if any. */
export function deriveSourceUrl(messages: Message[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = message.parts[partIndex];
      if (!part || part.type !== "tool") continue;
      const fromArgs = asUrl(part.args?.url) ?? asUrl(part.args?.href) ?? asUrl(part.args?.pageUrl);
      if (fromArgs) return fromArgs;
      const data = part.outcome?.data;
      if (data && typeof data === "object") {
        const record = data as Record<string, unknown>;
        const fromData = asUrl(record.url) ?? asUrl(record.href);
        if (fromData) return fromData;
      }
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Review construction and persistence                                 */
/* ------------------------------------------------------------------ */

function uuid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function newLearningReview(
  run: Run,
  candidates: ParsedLearningCandidates,
  sourceUrl?: string
): LearningReview {
  return {
    id: `lrev_${uuid()}`,
    runId: run.id,
    chatId: run.chatId,
    ...(sourceUrl ? { sourceUrl } : {}),
    memories: candidates.memories,
    skills: candidates.skills
  };
}

function normaliseLearningReview(value: unknown): LearningReview | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = String(record.id ?? "").trim();
  const runId = String(record.runId ?? "").trim();
  const chatId = String(record.chatId ?? "").trim();
  if (!id) return null;

  const memories = Array.isArray(record.memories)
    ? record.memories
        .map((entry) => normaliseMemoryCandidate(entry))
        .filter((candidate): candidate is MemoryCandidate => candidate !== null)
    : [];
  const skills = Array.isArray(record.skills)
    ? record.skills
        .map((entry) => normaliseSkillCandidate(entry))
        .filter((candidate): candidate is SkillCandidate => candidate !== null)
    : [];
  if (!memories.length && !skills.length) return null;

  const sourceUrl = cleanUrl(record.sourceUrl);
  const mergedFrom = cleanList(record.mergedFrom);

  return {
    id,
    runId,
    chatId,
    ...(sourceUrl ? { sourceUrl } : {}),
    memories: dedupeMemoryCandidates(memories),
    skills: dedupeSkillCandidates(skills),
    ...(mergedFrom.length ? { mergedFrom } : {})
  };
}

function memoryReviewToLearning(review: MemoryReview): LearningReview | null {
  if (!review || typeof review !== "object") return null;
  const candidates = Array.isArray(review.candidates) ? review.candidates : [];
  const memories = candidates
    .map((entry) => normaliseMemoryCandidate(entry, { sourceUrl: review.sourceUrl }))
    .filter((candidate): candidate is MemoryCandidate => candidate !== null);
  if (!memories.length) return null;
  return {
    id: review.id,
    runId: review.runId,
    chatId: review.chatId,
    ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
    memories: dedupeMemoryCandidates(memories),
    skills: []
  };
}

function skillReviewToLearning(review: SkillReview): LearningReview | null {
  if (!review || typeof review !== "object") return null;
  const candidates = Array.isArray(review.candidates) ? review.candidates : [];
  const skills = candidates
    .map((entry) => normaliseSkillCandidate(entry, { sourceUrl: review.sourceUrl }))
    .filter((candidate): candidate is SkillCandidate => candidate !== null);
  if (!skills.length) return null;
  return {
    id: review.id,
    runId: review.runId,
    chatId: review.chatId,
    ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
    memories: [],
    skills: dedupeSkillCandidates(skills)
  };
}

function mergeLearningReviews(existing: LearningReview[], incoming: LearningReview[]): LearningReview[] {
  const byId = new Map<string, LearningReview>();
  const byRun = new Map<string, LearningReview>();

  const remember = (review: LearningReview): void => {
    byId.set(review.id, review);
    if (review.runId) byRun.set(review.runId, review);
  };

  for (const review of existing) remember(review);

  for (const review of incoming) {
    const same = byId.get(review.id) ?? (review.runId ? byRun.get(review.runId) : undefined);
    if (!same) {
      remember(review);
      continue;
    }

    same.memories = dedupeMemoryCandidates([...same.memories, ...review.memories]);
    same.skills = dedupeSkillCandidates([...same.skills, ...review.skills]);
    same.sourceUrl = same.sourceUrl ?? review.sourceUrl;
    const ids = new Set([same.id, ...(same.mergedFrom ?? []), ...(review.mergedFrom ?? []), review.id]);
    if (ids.size) same.mergedFrom = [...ids];
    remember(same);
  }

  return [...byId.values()];
}

/** Persist the pending queue. Older entries drop off the tail. */
export async function savePendingLearningReviews(reviews: LearningReview[]): Promise<void> {
  const clean = reviews
    .map((review) => normaliseLearningReview(review))
    .filter((review): review is LearningReview => review !== null)
    .slice(0, MAX_PENDING_LEARNING_REVIEWS);

  if (!clean.length) await db.delete("kv", LEARNING_PENDING_KEY);
  else await db.put("kv", { key: LEARNING_PENDING_KEY, version: 1, value: clean });
}

/**
 * Read the unified queue, folding in anything left under the two legacy keys.
 * The migration is idempotent and removes the old keys after a successful
 * write, so an existing user's unanswered cards are never lost.
 */
export async function loadPendingLearningReviews(): Promise<LearningReview[]> {
  const row = await db.get<{ key: string; value: unknown[] }>("kv", LEARNING_PENDING_KEY);
  const current = Array.isArray(row?.value)
    ? row.value
        .map((entry) => normaliseLearningReview(entry))
        .filter((review): review is LearningReview => review !== null)
    : [];

  const [memoryRow, skillRow] = await Promise.all([
    db.get<{ key: string; value: MemoryReview[] }>("kv", LEGACY_MEMORY_PENDING_KEY),
    db.get<{ key: string; value: SkillReview[] }>("kv", LEGACY_SKILL_PENDING_KEY)
  ]);

  const legacy: LearningReview[] = [];
  if (Array.isArray(memoryRow?.value)) {
    for (const review of memoryRow.value) {
      const converted = memoryReviewToLearning(review);
      if (converted) legacy.push(converted);
    }
  }
  if (Array.isArray(skillRow?.value)) {
    for (const review of skillRow.value) {
      const converted = skillReviewToLearning(review);
      if (converted) legacy.push(converted);
    }
  }

  if (!legacy.length) return current;

  const merged = mergeLearningReviews(current, legacy).slice(0, MAX_PENDING_LEARNING_REVIEWS);
  await db.put("kv", { key: LEARNING_PENDING_KEY, version: 1, value: merged });
  await Promise.all([
    db.delete("kv", LEGACY_MEMORY_PENDING_KEY),
    db.delete("kv", LEGACY_SKILL_PENDING_KEY)
  ]);
  return merged;
}

/* ------------------------------------------------------------------ */
/* Selection and saving                                                */
/* ------------------------------------------------------------------ */

/** One ordered list so the card can number candidates across both sections. */
export function learningCandidates(review: LearningReview): LearningCandidate[] {
  return [
    ...review.memories.map((memory): LearningCandidate => ({ type: "memory", memory })),
    ...review.skills.map((skill): LearningCandidate => ({ type: "skill", skill }))
  ];
}

/**
 * Save the checked candidates. `selected` holds 1-based indices in card order:
 * memories first, then skills. Nothing is written until this runs.
 */
export async function saveLearningReview(
  review: LearningReview,
  selected: string[]
): Promise<{ memories: Memory[]; skills: Skill[] }> {
  const candidates = learningCandidates(review);
  const wanted = new Set(
    selected.map((value) => Number(value)).filter((index) => index >= 1 && index <= candidates.length)
  );

  const memories: Memory[] = [];
  const skills: Skill[] = [];

  for (let index = 0; index < candidates.length; index += 1) {
    if (!wanted.has(index + 1)) continue;
    const candidate = candidates[index];
    if (!candidate) continue;

    if (candidate.type === "memory") {
      const memory = candidate.memory;
      const row = await writeMemory({
        text: memory.text,
        kind: memory.kind,
        tags: memory.tags,
        scope: memory.scope,
        sourceRunId: review.runId,
        sourceUrl: memory.sourceUrl ?? review.sourceUrl,
        confidence: memory.confidence,
        supersedes: memory.supersedes
      });
      if (memory.supersedes?.length) {
        await markSupersededMemories(memory.supersedes, row.id, memory.scope);
      }
      memories.push(row);
    } else {
      const skill = candidate.skill;
      const row = await saveSkill({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        body: skill.body,
        tags: skill.tags,
        sourceRunId: review.runId,
        sourceUrl: skill.sourceUrl ?? review.sourceUrl,
        confidence: skill.confidence,
        supersedes: skill.supersedes
      });
      if (skill.supersedes?.length) {
        await markSupersededSkills(skill.supersedes, row.id);
      }
      skills.push(row);
    }
  }

  const pending = await loadPendingLearningReviews();
  await savePendingLearningReviews(pending.filter((entry) => entry.id !== review.id));
  return { memories, skills };
}

export async function dismissLearningReview(reviewId: string): Promise<void> {
  const pending = await loadPendingLearningReviews();
  await savePendingLearningReviews(pending.filter((entry) => entry.id !== reviewId));
}

/* ------------------------------------------------------------------ */
/* Provider pipeline                                                   */
/* ------------------------------------------------------------------ */

function applySupersession(
  pending: LearningReview[],
  incoming: ParsedLearningCandidates
): LearningReview[] {
  const memoryTexts = new Set(
    incoming.memories.flatMap((candidate) => (candidate.supersedes ?? []).map(normaliseText))
  );
  const skillNames = new Set(
    incoming.skills.flatMap((candidate) => (candidate.supersedes ?? []).map(normaliseText))
  );
  if (!memoryTexts.size && !skillNames.size) return pending;

  return pending.map((review) => ({
    ...review,
    memories: review.memories.filter((candidate) => !memoryTexts.has(normaliseText(candidate.text))),
    skills: review.skills.filter((candidate) => !skillNames.has(normaliseText(candidate.name)))
  }));
}

/** Drop candidates already waiting in the queue so a re-run cannot duplicate a card. */
export function dedupeAgainstPending(
  incoming: ParsedLearningCandidates,
  pending: LearningReview[]
): ParsedLearningCandidates {
  const memoryKeys = new Set(pending.flatMap((review) => review.memories.map(memoryKey)));
  const skillKeys = new Set(pending.flatMap((review) => review.skills.map(skillKey)));
  return {
    memories: incoming.memories.filter((candidate) => !memoryKeys.has(memoryKey(candidate))),
    skills: incoming.skills.filter((candidate) => !skillKeys.has(skillKey(candidate)))
  };
}

/**
 * Run the unified pipeline for one finished run: decide which kinds are
 * eligible, make exactly one provider call, parse both arrays, drop
 * duplicates, and persist one review. Returns why nothing was saved when that
 * happens, so callers can log or swallow it.
 */
export async function extractLearning(options: {
  run: Run;
  messages?: Message[];
  settings: Settings;
  status: RunStatus;
  digest: string;
  provider: LearningProvider;
  /** Restrict the kinds persisted; defaults to whatever eligibility allows. */
  kinds?: { memories?: boolean; skills?: boolean };
  publish?: (review: LearningReview) => void | Promise<void>;
}): Promise<ExtractLearningResult> {
  const { run, settings, status, digest, provider, publish: onReview } = options;
  const messages = options.messages ?? [];

  const eligibility = evaluateLearningEligibility({ run, messages, status, settings });
  const wantMemories = (options.kinds?.memories ?? true) && eligibility.memories;
  const wantSkills = (options.kinds?.skills ?? true) && eligibility.skills;
  if (!wantMemories && !wantSkills) return { saved: false, reason: "not-eligible" };

  const minDigest = wantMemories ? MIN_DIGEST_CHARS : MIN_SKILL_DIGEST_CHARS;
  if (digest.length < minDigest) return { saved: false, reason: "digest-too-short" };

  let text: string;
  try {
    text = await provider(digest);
  } catch {
    return { saved: false, reason: "provider-error" };
  }

  const sourceUrl = deriveSourceUrl(messages);
  const parsed = parseLearningCandidates(text, {
    sourceUrl,
    allow: { memories: wantMemories, skills: wantSkills }
  });
  if (!parsed.memories.length && !parsed.skills.length) return { saved: false, reason: "no-candidates" };

  const pending = applySupersession(await loadPendingLearningReviews(), parsed);
  const fresh = dedupeAgainstPending(parsed, pending);
  if (!fresh.memories.length && !fresh.skills.length) return { saved: false, reason: "duplicate" };

  const review = newLearningReview(run, fresh, sourceUrl);
  await savePendingLearningReviews([review, ...pending].slice(0, MAX_PENDING_LEARNING_REVIEWS));

  if (onReview) await onReview(review);
  return { saved: true, review };
}
