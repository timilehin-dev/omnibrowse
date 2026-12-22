// Parse, validate and render the run's finish report.
//
// The `finish` tool and the loop both go through this module: the tool turns a
// model call into a normal tool outcome, and the loop turns the same arguments
// into the durable `Run.report` plus the markdown the user reads. The fallback
// builder is for the compatibility path where a model answers with text and no
// finish call: it records a low-confidence report rather than inventing one.

import type { ClaimAudit } from "./evidence";
import { evidenceFor } from "./evidence";
import type { FinishConfidence, FinishReport } from "../shared/types";

const CONFIDENCES: FinishConfidence[] = ["high", "medium", "low"];
const MAX_SUMMARY = 4_000;
const MAX_EVIDENCE_ITEMS = 24;
const MAX_FALLBACK_EXCERPTS = 4;

export type FinishParseResult =
  | { ok: true; report: FinishReport }
  | { ok: false; error: string };

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function listOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(textOf).filter(Boolean);
}

/** Validate raw tool arguments into a FinishReport, or explain what is missing. */
export function parseFinishReport(raw: unknown): FinishParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "finish expects a JSON object." };
  }
  const args = raw as Record<string, unknown>;

  const summary = textOf(args.summary);
  if (!summary) {
    return { ok: false, error: "finish requires a non-empty summary." };
  }

  const evidence = listOf(args.evidence).slice(0, MAX_EVIDENCE_ITEMS);
  if (evidence.length === 0) {
    return {
      ok: false,
      error: "finish requires at least one evidence entry naming what you observed or which artifact proves the result."
    };
  }

  const confidence = textOf(args.confidence) as FinishConfidence;
  if (!CONFIDENCES.includes(confidence)) {
    return { ok: false, error: 'finish requires confidence "high", "medium" or "low".' };
  }

  const report: FinishReport = {
    summary: summary.slice(0, MAX_SUMMARY),
    evidence,
    confidence
  };
  const nextSteps = listOf(args.next_steps);
  if (nextSteps.length > 0) report.next_steps = nextSteps;
  const artifacts = listOf(args.artifacts);
  if (artifacts.length > 0) report.artifacts = artifacts;
  return { ok: true, report };
}

/**
 * The deliverable shown in the chat: the summary and any artifacts, without the
 * evidence/confidence scaffolding. The full report stays on `Run.report` for
 * the exported report and audit.
 */
export function renderChatAnswer(report: FinishReport): string {
  const lines = [report.summary];
  if (report.artifacts && report.artifacts.length > 0) {
    lines.push("", `Artifacts: ${report.artifacts.join(", ")}`);
  }
  return lines.join("\n");
}

/** The full report, used by exports and diagnostics. */
export function renderFinishReport(report: FinishReport): string {
  const lines = ["## Finished", "", `**Summary.** ${report.summary}`, "", "**Evidence**"];
  for (const item of report.evidence) lines.push(`- ${item}`);
  lines.push("", `**Confidence:** ${report.confidence}`);
  if (report.next_steps && report.next_steps.length > 0) {
    lines.push("", "**Next steps**");
    for (const item of report.next_steps) lines.push(`- ${item}`);
  }
  if (report.artifacts && report.artifacts.length > 0) {
    lines.push("", "**Artifacts**");
    for (const item of report.artifacts) lines.push(`- ${item}`);
  }
  return lines.join("\n");
}

/**
 * A low-confidence report for a run that ended with text and no finish call.
 * The evidence is what the run actually observed (plus the audit's verdict), so
 * the report never claims more verification than the loop performed.
 */
export function fallbackFinishReport(input: {
  text: string;
  audit: ClaimAudit;
  runId: string;
  artifactIds?: string[];
}): FinishReport {
  const summary = textOf(input.text) || "The run ended without a written answer.";
  const evidence: string[] = [];
  for (const row of evidenceFor(input.runId).slice(-MAX_FALLBACK_EXCERPTS)) {
    evidence.push(`${row.host || "page"} (${row.tool}): ${row.excerpt.slice(0, 160)}`);
  }
  if (input.audit.unverified.length > 0) {
    evidence.push(`Unverified claims: ${input.audit.unverified.slice(0, 3).join("; ")}`);
  }
  evidence.push(input.audit.note);

  const report: FinishReport = {
    summary: summary.slice(0, MAX_SUMMARY),
    evidence,
    confidence: "low"
  };
  const artifacts = (input.artifactIds ?? []).slice(-5);
  if (artifacts.length > 0) report.artifacts = artifacts;
  return report;
}
