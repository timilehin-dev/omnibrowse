/**
 * Goal-drift detector for long runs.
 *
 * Long tasks fail mostly by quietly solving a different problem than the one
 * they started. This module is a cheap, periodic check: the run's goal, the
 * recent transcript and the plan are distilled to a bounded digest, and a cheap
 * model (settings.routing.drift, falling back to routing.extraction then the
 * main model) answers
 * a three-way verdict — on-track, drifted, or goal-unclear — plus one line of
 * reasoning. The loop injects that verdict; a "drifted" result re-arms the
 * plan nudge so the model re-plans against the original goal.
 *
 * The prompt and the response parser are pure, so they are testable without a
 * provider; only the model call itself leaves this file.
 */

const DIGEST_MAX = 1_600;
const RECENT_TURNS = 6;

export type DriftStatus = "on-track" | "drifting" | "goal-unclear";

export type DriftReport = {
  status: DriftStatus;
  /** One short line the loop can show the model (and the user). */
  reason: string;
};

export function driftUserPrompt(input: {
  goal: string;
  plan: string;
  recent: string;
  stepsSoFar: number;
}): string {
  const plan = input.plan.trim() ? input.plan : "(no sub-goal plan)";
  const recent = input.recent.trim() ? input.recent.slice(0, DIGEST_MAX) : "(no recent activity)";
  return [
    "You are auditing whether a browser-agent run is still solving the goal it started with.",
    "",
    `Original goal: ${input.goal.slice(0, 240)}`,
    "",
    "Current sub-goal plan:",
    plan.slice(0, 800),
    "",
    `Recent activity (last ${RECENT_TURNS} steps, ${input.stepsSoFar} steps total):`,
    recent,
    "",
    "Decide the run's status with exactly one word first: on-track, drifting, or goal-unclear.",
    "- on-track: the recent work advances the stated goal or its plan.",
    "- drifting: the recent work has moved to a different problem, or keeps re-reading without progress.",
    "- goal-unclear: the goal or plan is too vague to judge.",
    "Then give ONE short line explaining why (no more than 40 words).",
  ].join("\n");
}

export const DRIFT_SYSTEM_PROMPT =
  "Answer with the status word on its own first line, then the reason on the next line. Be terse and factual. Do not invent progress that is not shown.";

/** Parse the cheap model's reply into a DriftReport. Pure and forgiving. */
export function parseDriftReport(text: string): DriftReport {
  const clean = String(text ?? "").trim();
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•\s]+/, "").trim())
    .filter(Boolean);

  let status: DriftStatus = "goal-unclear";
  const firstRaw = lines[0] ?? "";
  const first = firstRaw.toLowerCase();
  if (/\bon[- ]?track\b/.test(first)) status = "on-track";
  else if (/\bdrif?t/i.test(first)) status = "drifting";
  else if (/\bgoal[- ]?unclear|unclear|ambiguous/i.test(first)) status = "goal-unclear";
  else {
    // The word was not line one; search the whole short reply once.
    if (/\bon[- ]?track\b/.test(clean.toLowerCase())) status = "on-track";
    else if (/\bdrif?t/i.test(clean.toLowerCase())) status = "drifting";
  }

  // Reason is the remaining lines, or the tail of line one after the status
  // word when the model answered on a single line ("drifting — booking hotels").
  const sameLine = firstRaw
    .replace(/^[-*•\s]+/, "")
    .replace(/^(?:on[- ]?track|drift(?:ing|ed)?|goal[- ]?unclear|unclear|ambiguous)\b[\s:—–-]*/i, "")
    .trim();
  const reason = (lines.length > 1 ? lines.slice(1).join(" ") : sameLine).trim();
  const clipped = reason.length > 160 ? `${reason.slice(0, 159)}…` : reason;
  return { status, reason: clipped || "no reason given" };
}

/** A compact digest of the last few turns: what was said and which tools ran. */
export function recentDigest(turns: Array<{ text?: string; tools?: string[]; outcome?: string }>): string {
  const recent = turns.slice(-RECENT_TURNS);
  if (recent.length === 0) return "";
  return recent
    .map((turn, index) => {
      const bits: string[] = [`step ${index + 1}`];
      if (turn.text && turn.text.trim()) bits.push(`said: ${turn.text.trim().slice(0, 200)}`);
      if (turn.tools && turn.tools.length > 0) bits.push(`ran: ${turn.tools.join(", ").slice(0, 160)}`);
      if (turn.outcome && turn.outcome.trim()) bits.push(`result: ${turn.outcome.trim().slice(0, 120)}`);
      return bits.join(" | ");
    })
    .join("\n");
}
