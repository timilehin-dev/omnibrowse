// Durable memories and the review a finished run proposes.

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
