// Unified post-run learning: one review can carry memories and skills.

import type { MemoryCandidate } from "./memory";
import type { SkillCandidate } from "./skills";

export type LearningCandidate =
  | { type: "memory"; memory: MemoryCandidate }
  | { type: "skill"; skill: SkillCandidate };

/**
 * The single pending-review shape. A finished run writes one entry with both
 * arrays; either array may be empty. Nothing is stored until the user saves it.
 */
export type LearningReview = {
  id: string;
  runId: string;
  chatId: string;
  sourceUrl?: string;
  memories: MemoryCandidate[];
  skills: SkillCandidate[];
  /** Ids of legacy memory/skill reviews folded in during migration. */
  mergedFrom?: string[];
};

export type LearningEligibility = {
  eligible: boolean;
  memories: boolean;
  skills: boolean;
  /** Why skills are (or are not) eligible; memory eligibility is a setting. */
  reasons: string[];
};

/**
 * Candidate order used by both the review card and the save path: memories
 * first, then skills. Indices are 1-based.
 */
export function orderedLearningCandidates(review: LearningReview): LearningCandidate[] {
  return [
    ...review.memories.map((memory): LearningCandidate => ({ type: "memory", memory })),
    ...review.skills.map((skill): LearningCandidate => ({ type: "skill", skill }))
  ];
}
