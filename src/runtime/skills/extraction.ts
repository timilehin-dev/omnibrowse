/**
 * Post-run skill proposal — the "closed learning loop" piece.
 *
 * A finished run is worth distilling into a reusable SKILL.md when it was
 * genuinely non-trivial: it took many tool calls, it recovered from an error,
 * or the user had to correct it. The candidate lands in a review card; nothing
 * is saved until the user confirms, so the skill library stays curated.
 */
import type { Message, Run, RunStatus, Settings, SkillCandidate, SkillReview } from "../../shared/types";
import { db } from "../../lib/db";
import { saveSkill } from "./store";

/** A run with at least this many tool calls is considered non-trivial. */
export const MIN_TOOL_CALLS = 5;

/** At most this many skill candidates per run. */
export const MAX_SKILL_CANDIDATES = 2;

const MAX_BODY_CHARS = 4_000;
const DIGEST_CHAR_BUDGET = 5_000;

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

export type SkillEligibility = {
  eligible: boolean;
  reasons: string[];
};

function textOf(parts: Message["parts"]): string {
  return parts
    .filter((part): part is Extract<(typeof parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function toolParts(messages: Message[]) {
  return messages.flatMap((message) =>
    message.parts.filter(
      (part): part is Extract<(typeof message.parts)[number], { type: "tool" }> => part.type === "tool"
    )
  );
}

/** True when the goal text reads like a correction of a previous attempt. */
export function hasUserCorrection(goal: string): boolean {
  const lower = goal.toLowerCase();
  return CORRECTION_CUES.some((cue) => lower.includes(cue));
}

/**
 * The pure trigger decision, kept testable without a provider or database.
 * Three ways in: a long run, a run that recovered from a tool error, or a run
 * the user corrected.
 */
export function evaluateSkillEligibility(input: {
  run: Run;
  messages: Message[];
  status: RunStatus;
  settings: Settings;
}): SkillEligibility {
  const { run, messages, status, settings } = input;
  const reasons: string[] = [];

  if (status !== "done") return { eligible: false, reasons: [] };
  if (settings.skillProposal === false) return { eligible: false, reasons: [] };
  if (!settings.apiKey.trim() || !settings.model.trim()) return { eligible: false, reasons: [] };

  const tools = toolParts(messages);
  if (tools.length < 2) return { eligible: false, reasons: [] };

  if (tools.length >= MIN_TOOL_CALLS) reasons.push("long-run");

  const failed = tools.some((tool) => tool.status === "error");
  if (failed) reasons.push("error-recovery");

  if (hasUserCorrection(run.goal)) reasons.push("user-correction");

  return { eligible: reasons.length > 0, reasons };
}

/** Compress a chat into a compact digest for the skill extractor. */
export function buildSkillDigest(messages: Message[], run: Run): string {
  const lines: string[] = [];
  lines.push(`Goal: ${run.goal.replace(/\s+/g, " ").trim().slice(0, 300)}`);

  let lastAssistant = "";
  for (const message of messages) {
    if (message.role === "user") {
      const text = textOf(message.parts);
      if (text) lines.push(`User: ${text.slice(0, 600)}`);
      continue;
    }

    const tools = message.parts.filter(
      (part): part is Extract<(typeof message.parts)[number], { type: "tool" }> => part.type === "tool"
    );
    for (const tool of tools) {
      const args = JSON.stringify(tool.args ?? {}).slice(0, 140);
      const outcome = tool.outcome ? (tool.outcome.summary ?? "ok") : tool.status;
      lines.push(`Tool ${tool.name}(${args}) → ${String(outcome).slice(0, 120)}`);
    }
    const text = textOf(message.parts);
    if (text) lastAssistant = text;
  }

  if (lastAssistant) lines.push(`Final answer: ${lastAssistant.slice(0, 1_500)}`);

  const digest = lines.join("\n");
  if (digest.length <= DIGEST_CHAR_BUDGET) return digest;
  return `${digest.slice(0, DIGEST_CHAR_BUDGET - 1)}…`;
}

export const SKILL_EXTRACTION_SYSTEM_PROMPT =
  "You distill a finished browser-automation run into a reusable procedure (a SKILL.md). " +
  'Return a JSON object: { "skills": [ { "name": "kebab-case", "description": "one line", "whenToUse": "the situation that should trigger this skill", "body": "numbered steps" } ] }. ' +
  "Rules: at most 2 skills; the body is a numbered list of concrete steps that name the tools used (page_snapshot, page_click, page_type, …) and what to check after each; " +
  "omit anything specific to this one run (a particular URL id, the user's private data, transient values); if the workflow is trivial or not reusable, return { \"skills\": [] }.";

export function skillExtractionUserPrompt(digest: string): string {
  return `Finished run digest:\n\n${digest}\n\nPropose reusable skills now, per the system rules.`;
}

function cleanName(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/**
 * Parse and sanitise a model response. Tolerates markdown fences and prose
 * around the JSON. Returns [] for anything unusable — extraction is best-effort
 * and must never fail a run.
 */
export function parseSkillCandidates(raw: string): SkillCandidate[] {
  let object: unknown;
  try {
    object = JSON.parse(raw.trim());
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      object = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  const list =
    object && typeof object === "object" && Array.isArray((object as { skills?: unknown }).skills)
      ? (object as { skills: unknown[] }).skills
      : [];

  const out: SkillCandidate[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = cleanName(record.name);
    const body = String(record.body ?? "").trim();
    if (!name || body.length < 20) continue;
    out.push({
      name,
      description: String(record.description ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || name,
      whenToUse: String(record.whenToUse ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
      body: body.slice(0, MAX_BODY_CHARS)
    });
    if (out.length >= MAX_SKILL_CANDIDATES) break;
  }
  return out;
}

export function newSkillReview(run: Run, candidates: SkillCandidate[]): SkillReview {
  return {
    id: `srev_${crypto.randomUUID()}`,
    runId: run.id,
    chatId: run.chatId,
    candidates
  };
}

export async function saveSkillCandidates(review: SkillReview, selected: string[]): Promise<number> {
  const wanted = new Set(
    selected.map((value) => Number(value)).filter((index) => index >= 1 && index <= review.candidates.length)
  );
  let saved = 0;
  for (let index = 0; index < review.candidates.length; index += 1) {
    if (!wanted.has(index + 1)) continue;
    const candidate = review.candidates[index];
    if (!candidate) continue;
    await saveSkill({
      name: candidate.name,
      description: candidate.description,
      whenToUse: candidate.whenToUse,
      body: candidate.body
    });
    saved += 1;
  }
  return saved;
}

/* ------------------------------------------------------------------ */
/* Pending-review persistence                                          */
/* ------------------------------------------------------------------ */

const PENDING_KEY = "pending-skill-reviews";
export const MAX_PENDING_SKILL_REVIEWS = 3;

export async function savePendingSkillReviews(reviews: SkillReview[]): Promise<void> {
  if (reviews.length === 0) await db.delete("kv", PENDING_KEY);
  else await db.put("kv", { key: PENDING_KEY, value: reviews });
}

export async function loadPendingSkillReviews(): Promise<SkillReview[]> {
  const row = await db.get<{ key: string; value: SkillReview[] }>("kv", PENDING_KEY);
  return Array.isArray(row?.value) ? row.value : [];
}

export type SkillProvider = (digest: string) => Promise<string>;

export type ExtractSkillResult =
  | { saved: true; review: SkillReview }
  | { saved: false; reason: "not-eligible" | "digest-too-short" | "no-candidates" | "provider-error" | "duplicate" };

export async function extractSkillReview(options: {
  run: Run;
  messages: Message[];
  settings: Settings;
  status: RunStatus;
  digest: string;
  provider: SkillProvider;
  publish?: (review: SkillReview) => void | Promise<void>;
}): Promise<ExtractSkillResult> {
  const { run, messages, settings, status, digest, provider, publish: onReview } = options;

  const eligibility = evaluateSkillEligibility({ run, messages, status, settings });
  if (!eligibility.eligible) return { saved: false, reason: "not-eligible" };
  // Eligibility already requires two tool calls; this only guards against an empty digest.
  if (digest.length < 60) return { saved: false, reason: "digest-too-short" };

  let text: string;
  try {
    text = await provider(digest);
  } catch {
    return { saved: false, reason: "provider-error" };
  }

  const candidates = parseSkillCandidates(text);
  if (candidates.length === 0) return { saved: false, reason: "no-candidates" };

  const review = newSkillReview(run, candidates);
  const pending = await loadPendingSkillReviews();
  if (pending.some((existing) => existing.id === review.id)) return { saved: false, reason: "duplicate" };
  await savePendingSkillReviews([review, ...pending].slice(0, MAX_PENDING_SKILL_REVIEWS));

  if (onReview) await onReview(review);
  return { saved: true, review };
}
