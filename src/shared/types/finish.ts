// The explicit finish contract for one run.
//
// A run ends with a structured report instead of only free-form assistant text.
// The report is what the panel persists and what a caller (or a later resume)
// can read without re-parsing prose: a summary, the observations that prove it,
// a confidence level and optional follow-ups/artifacts.

export type FinishConfidence = "high" | "medium" | "low";

export type FinishReport = {
  summary: string;
  /** Observations, tool results or artifacts that prove the intended state. */
  evidence: string[];
  confidence: FinishConfidence;
  next_steps?: string[];
  /** Artifact ids or names the answer relies on. */
  artifacts?: string[];
};
