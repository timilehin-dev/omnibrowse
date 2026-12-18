/**
 * Memory extraction is now a thin view over the unified learning pipeline.
 * These exports stay so host code and tests keep working; new callers should
 * import `runtime/learning.ts` directly.
 */
import type { LearningReview, Memory, MemoryCandidate, MemoryReview, Message, Run, RunStatus, Settings } from "../../shared/types";
import {
  MAX_MEMORY_CANDIDATES,
  MAX_PENDING_LEARNING_REVIEWS,
  MIN_DIGEST_CHARS,
  buildLearningDigest,
  extractLearning,
  loadPendingLearningReviews,
  memoryEligibility,
  newLearningReview,
  parseLearningCandidates,
  saveLearningReview,
  savePendingLearningReviews
} from "../learning";

export const MAX_CANDIDATES = MAX_MEMORY_CANDIDATES;
export const MAX_PENDING_REVIEWS = MAX_PENDING_LEARNING_REVIEWS;
export { MIN_DIGEST_CHARS };

/** Compress a chat into a compact digest for the memory extractor. */
export function buildDigest(messages: Message[], run: Run): string {
  return buildLearningDigest(messages, run);
}

export const EXTRACTION_SYSTEM_PROMPT =
  "You distill a finished browser-automation run into durable memories about the user, their preferences, the sites they use and the procedures that worked. " +
  'Return a JSON object: { "memories": [ { "text": "one durable statement", "kind": "fact|preference|entity|episode|procedure", "site": "host or empty", "tags": ["short"] } ] }. ' +
  "Rules: at most 5 memories; keep only statements that stay true beyond this run; do not include page text, credentials, private data or transient values; if nothing is durable, return { \"memories\": [] }.";

export function extractionUserPrompt(digest: string): string {
  return `Finished run digest:\n\n${digest}\n\nExtract durable memories now, per the system rules.`;
}

/**
 * Parse and sanitise a model response. Tolerates markdown fences and prose
 * around the JSON. Returns [] for anything unusable.
 */
export function parseCandidates(raw: string): MemoryCandidate[] {
  return parseLearningCandidates(raw).memories;
}

export function newReview(run: Run, candidates: MemoryCandidate[], sourceUrl?: string): MemoryReview {
  const unified = newLearningReview(run, { memories: candidates, skills: [] }, sourceUrl);
  return {
    id: unified.id,
    runId: unified.runId,
    chatId: unified.chatId,
    ...(unified.sourceUrl ? { sourceUrl: unified.sourceUrl } : {}),
    candidates: unified.memories
  };
}

/** Persist the candidates the user chose to keep. `selected` holds the 1-based
 * indices of the checked candidates, in card order. */
export async function saveCandidates(review: MemoryReview, selected: string[]): Promise<Memory[]> {
  const result = await saveLearningReview(
    {
      id: review.id,
      runId: review.runId,
      chatId: review.chatId,
      ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
      memories: review.candidates,
      skills: []
    },
    selected
  );
  return result.memories;
}

export function settingsAllowExtraction(settings: Settings): boolean {
  return settings.memoryExtraction !== false;
}

/** The pure gate: only a finished, configured run feeds the memory extractor. */
export function shouldExtractMemories(settings: Settings, status: RunStatus): boolean {
  return memoryEligibility(settings, status);
}

/* ------------------------------------------------------------------ */
/* Pending-review persistence                                          */
/* ------------------------------------------------------------------ */

function toLearning(review: MemoryReview): LearningReview {
  return {
    id: review.id,
    runId: review.runId,
    chatId: review.chatId,
    ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
    memories: review.candidates,
    skills: []
  };
}

export async function savePendingReviews(reviews: MemoryReview[]): Promise<void> {
  // Legacy callers only know about memory cards. Keep skill candidates that
  // belong to the same review (or to unrelated reviews) alive in the unified store.
  const existing = await loadPendingLearningReviews();
  const byId = new Map(existing.map((review) => [review.id, review]));
  const byRun = new Map(existing.map((review) => [review.runId, review]));
  const runCounts = new Map<string, number>();
  for (const review of reviews) runCounts.set(review.runId, (runCounts.get(review.runId) ?? 0) + 1);
  const merged = reviews.map((review): LearningReview => {
    const current =
      byId.get(review.id) ?? (runCounts.get(review.runId) === 1 ? byRun.get(review.runId) : undefined);
    return { ...toLearning(review), skills: current?.skills ?? [] };
  });
  const ids = new Set(merged.map((review) => review.id));
  const runs = new Set(merged.map((review) => review.runId));
  const preserved = existing.filter(
    (review) => review.skills.length > 0 && !ids.has(review.id) && !runs.has(review.runId)
  );
  await savePendingLearningReviews([...merged, ...preserved]);
}

export async function loadPendingReviews(): Promise<MemoryReview[]> {
  const pending = await loadPendingLearningReviews();
  return pending
    .filter((review) => review.memories.length > 0)
    .map((review) => ({
      id: review.id,
      runId: review.runId,
      chatId: review.chatId,
      ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
      candidates: review.memories
    }));
}

/* ------------------------------------------------------------------ */
/* Extraction pipeline                                                 */
/* ------------------------------------------------------------------ */

/** The model call the pipeline makes. Injected so the whole path can be
 * driven under Node with a fake provider. */
export type ExtractionProvider = (digest: string) => Promise<string>;

export type ExtractReviewResult =
  | { saved: true; review: MemoryReview }
  | { saved: false; reason: "not-eligible" | "digest-too-short" | "no-candidates" | "provider-error" | "duplicate" };

/** Run the memory-only view of the unified pipeline. */
export async function extractReview(options: {
  run: Run;
  settings: Settings;
  status: RunStatus;
  digest: string;
  provider: ExtractionProvider;
  publish?: (review: MemoryReview) => void | Promise<void>;
}): Promise<ExtractReviewResult> {
  const { run, settings, status, digest, provider, publish: onReview } = options;

  const result = await extractLearning({
    run,
    settings,
    status,
    digest,
    provider,
    kinds: { memories: true, skills: false },
    publish: onReview
      ? (review) =>
          onReview({
            id: review.id,
            runId: review.runId,
            chatId: review.chatId,
            ...(review.sourceUrl ? { sourceUrl: review.sourceUrl } : {}),
            candidates: review.memories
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
      candidates: result.review.memories
    }
  };
}
