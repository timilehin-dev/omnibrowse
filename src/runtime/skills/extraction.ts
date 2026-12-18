/**
 * Skill extraction is now a thin view over the unified learning pipeline.
 * These exports stay so host code and tests keep working; new callers should
 * import `runtime/learning.ts` directly.
 */
import type { LearningReview, Message, Run, RunStatus, Settings, SkillCandidate, SkillReview } from "../../shared/types";
import {
  MAX_SKILL_CANDIDATES,
  MIN_TOOL_CALLS,
  buildLearningDigest,
  extractLearning,
  hasUserCorrection,
  loadPendingLearningReviews,
  newLearningReview,
  parseLearningCandidates,
  saveLearningReview,
  savePendingLearningReviews,
  skillEligibility
} from "../learning";

export { MAX_SKILL_CANDIDATES, MIN_TOOL_CALLS, hasUserCorrection };

export const MAX_PENDING_SKILL_REVIEWS = 3;

export type SkillEligibility = {
  eligible: boolean;
  reasons: string[];
};

/** The pure trigger decision, kept testable without a provider or database. */
export function evaluateSkillEligibility(input: {
  run: Run;
  messages: Message[];
  status: RunStatus;
  settings: Settings;
}): SkillEligibility {
  return skillEligibility(input);
}

/** Compress a chat into a compact digest for the skill extractor. */
export function buildSkillDigest(messages: Message[], run: Run): string {
  return buildLearningDigest(messages, run);
}

export const SKILL_EXTRACTION_SYSTEM_PROMPT =
  "You distill a finished browser-automation run into a reusable procedure (a SKILL.md). " +
  'Return a JSON object: { "skills": [ { "name": "kebab-case", "description": "one line", "whenToUse": "the situation that should trigger this skill", "body": "numbered steps" } ] }. ' +
  "Rules: at most 2 skills; the body is a numbered list of concrete steps that name the tools used (page_snapshot, page_click, page_type, …) and what to check after each; " +
  "omit anything specific to this one run (a particular URL id, the user's private data, transient values); if the workflow is trivial or not reusable, return { \"skills\": [] }.";

export function skillExtractionUserPrompt(digest: string): string {
  return `Finished run digest:\n\n${digest}\n\nPropose reusable skills now, per the system rules.`;
}

/**
 * Parse and sanitise a model response. Tolerates markdown fences and prose
 * around the JSON. Returns [] for anything unusable.
 */
export function parseSkillCandidates(raw: string): SkillCandidate[] {
  return parseLearningCandidates(raw).skills;
}

export function newSkillReview(run: Run, candidates: SkillCandidate[], sourceUrl?: string): SkillReview {
  const unified = newLearningReview(run, { memories: [], skills: candidates }, sourceUrl);
  return {
    id: unified.id,
    runId: unified.runId,
    chatId: unified.chatId,
    ...(unified.sourceUrl ? { sourceUrl: unified.sourceUrl } : {}),
    candidates: unified.skills
  };
}

/** Persist the checked skill candidates and return how many were saved. */
export async function saveSkillCandidates(review: SkillReview, selected: string[]): Promise<number> {
  const result = await saveLearningReview(
    {
      id: review.id,
      runId: review.runId,
      chatId: review.chatId,
      ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
      memories: [],
      skills: review.candidates
    },
    selected
  );
  return result.skills.length;
}

/* ------------------------------------------------------------------ */
/* Pending-review persistence                                          */
/* ------------------------------------------------------------------ */

function toLearning(review: SkillReview): LearningReview {
  return {
    id: review.id,
    runId: review.runId,
    chatId: review.chatId,
    ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
    memories: [],
    skills: review.candidates
  };
}

export async function savePendingSkillReviews(reviews: SkillReview[]): Promise<void> {
  // Legacy callers only know about skill cards. Keep memory candidates that
  // belong to the same review (or to unrelated reviews) alive in the unified store.
  const existing = await loadPendingLearningReviews();
  const byId = new Map(existing.map((review) => [review.id, review]));
  const byRun = new Map(existing.map((review) => [review.runId, review]));
  const runCounts = new Map<string, number>();
  for (const review of reviews) runCounts.set(review.runId, (runCounts.get(review.runId) ?? 0) + 1);
  const merged = reviews.map((review): LearningReview => {
    const current =
      byId.get(review.id) ?? (runCounts.get(review.runId) === 1 ? byRun.get(review.runId) : undefined);
    return { ...toLearning(review), memories: current?.memories ?? [] };
  });
  const ids = new Set(merged.map((review) => review.id));
  const runs = new Set(merged.map((review) => review.runId));
  const preserved = existing.filter(
    (review) => review.memories.length > 0 && !ids.has(review.id) && !runs.has(review.runId)
  );
  await savePendingLearningReviews([...merged, ...preserved]);
}

export async function loadPendingSkillReviews(): Promise<SkillReview[]> {
  const pending = await loadPendingLearningReviews();
  return pending
    .filter((review) => review.skills.length > 0)
    .map((review) => ({
      id: review.id,
      runId: review.runId,
      chatId: review.chatId,
      ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
      candidates: review.skills
    }));
}

export type SkillProvider = (digest: string) => Promise<string>;

export type ExtractSkillResult =
  | { saved: true; review: SkillReview }
  | { saved: false; reason: "not-eligible" | "digest-too-short" | "no-candidates" | "provider-error" | "duplicate" };

/** Run the skill-only view of the unified pipeline. */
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

  const result = await extractLearning({
    run,
    messages,
    settings,
    status,
    digest,
    provider,
    kinds: { memories: false, skills: true },
    publish: onReview
      ? (review) =>
          onReview({
            id: review.id,
            runId: review.runId,
            chatId: review.chatId,
            ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
            candidates: review.skills
          })
      : undefined
  });

  if (!result.saved) return result;
  return {
    saved: true,
    review: {
      id: result.review.id,
      runId: result.review.runId,
      chatId: result.review.chatId,
      ...(result.review.sourceUrl ? { sourceUrl: result.review.sourceUrl } : {}),
      candidates: result.review.skills
    }
  };
}
