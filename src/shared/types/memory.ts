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
  /** Page the learning came from, when the run touched one. */
  sourceUrl?: string;
  confidence?: number;
  /** Text of older memories this one replaced. */
  supersedes?: string[];
  /** Set on the old row when a newer memory replaced it. */
  supersededBy?: string;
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
  confidence?: number;
  sourceUrl?: string;
  /** Text of an older statement this candidate replaces. */
  supersedes?: string[];
};

/** Durable statements a run suggested. Nothing is stored until the user saves it. */
export type MemoryReview = {
  id: string;
  runId: string;
  chatId: string;
  sourceUrl?: string;
  candidates: MemoryCandidate[];
};

/** A reusable procedure a complex run suggested. Nothing is saved until the user confirms. */
