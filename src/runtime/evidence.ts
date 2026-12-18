/**
 * Evidence-backed claims.
 *
 * The loop reads pages through a small set of read tools. This module keeps,
 * for the lifetime of one run, a bounded ring of those page-derived facts
 * (source host + the tool + a clipped, redacted excerpt). At the final answer
 * the model is shown that evidence and asked to cite it; `auditAnswer` then
 * checks the answer against the ring and downgrades any specific factual
 * sentence it cannot back to "unverified", so a claim without evidence is
 * labelled as such instead of passing as grounded truth.
 *
 * Like the provenance guard, it is in-memory per run and holds no secrets:
 * every excerpt is redacted and clipped before it is kept. A fact also expires:
 * it is citable only while younger than EXPIRY_MS, so a marathon run never
 * grounds a final answer on a page state it has long since stopped showing.
 * Re-gathering a fact refreshes its freshness.
 */

import { redactClip } from "../lib/redact";

export type EvidenceRecord = {
  id: string;
  sourceUrl: string;
  host: string;
  tool: string;
  /** Redacted, clipped page excerpt this fact came from. */
  excerpt: string;
  at: number;
};

const MAX_RECORDS = 40;
const MAX_EXCERPT = 280;
/** The evidence block shown to the final-answer model stays small. */
const MAX_BLOCK = 2_000;
/** How long a page fact stays citable before it is treated as stale. */
export const EXPIRY_MS = 10 * 60_000;

const runs = new Map<string, EvidenceRecord[]>();
let seq = 0;

function normalizeForEvidence(text: string): string {
  return String(text ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Remember a page-derived fact for this run. Idempotent on identical rows. */
export function recordEvidence(
  runId: string,
  input: { sourceUrl: string; tool: string; excerpt: string; at?: number }
): EvidenceRecord | null {
  if (!runId || !input.excerpt) return null;
  const host = hostOfUrl(input.sourceUrl);
  const excerpt = redactClip(input.excerpt, MAX_EXCERPT);
  if (normalizeForEvidence(excerpt).length < 8) return null; // too short to be a fact
  const at = input.at ?? Date.now();

  const ring = runs.get(runId) ?? [];
  const dup = ring.find((row) => row.tool === input.tool && row.excerpt === excerpt && row.host === host);
  if (dup) {
    // Re-gathering the same fact refreshes its freshness - the page showed it now.
    dup.at = at;
    return dup;
  }
  ring.push({
    id: `ev${++seq}`,
    sourceUrl: input.sourceUrl,
    host,
    tool: input.tool,
    excerpt,
    at
  });
  if (ring.length > MAX_RECORDS) ring.splice(0, ring.length - MAX_RECORDS);
  runs.set(runId, ring);
  return ring[ring.length - 1];
}

export function clearEvidence(runId: string): void {
  runs.delete(runId);
}

/**
 * Record every distinct, reasonably sized chunk of a page's text as evidence.
 * A page snapshot is far longer than one excerpt, so a single clipped record
 * would only ever ground claims about the top of the page. Chunks are split on
 * line/sentence boundaries, bounded per call, and go through the same
 * dedupe/redaction/clip path as a single record.
 */
export function recordEvidenceText(
  runId: string,
  input: { sourceUrl: string; tool: string; text: string; at?: number; maxChunks?: number }
): EvidenceRecord[] {
  const text = String(input.text ?? "");
  if (!text) return [];
  const max = Math.max(1, Math.min(12, input.maxChunks ?? 8));
  const recorded: EvidenceRecord[] = [];
  for (const excerpt of splitExcerpts(text, MAX_EXCERPT).slice(0, max)) {
    const row = recordEvidence(runId, {
      sourceUrl: input.sourceUrl,
      tool: input.tool,
      excerpt,
      at: input.at
    });
    if (row) recorded.push(row);
  }
  return recorded;
}

/** Split long page text into bounded excerpts, preferring line/sentence breaks. */
function splitExcerpts(text: string, max: number): string[] {
  const parts = text
    .split(/\r?\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const clean = current.trim();
    if (clean) chunks.push(clean);
    current = "";
  };

  for (const part of parts) {
    if (part.length > max) {
      flush();
      let rest = part;
      while (rest.length > max) {
        let cut = Math.max(rest.lastIndexOf(". ", max), rest.lastIndexOf("! ", max), rest.lastIndexOf("? ", max));
        if (cut < max * 0.4) cut = rest.lastIndexOf(" ", max);
        if (cut < max * 0.4) cut = max;
        chunks.push(rest.slice(0, cut + 1).trim());
        rest = rest.slice(cut + 1).trim();
      }
      if (rest) current = rest;
      continue;
    }
    const joined = current ? `${current} ${part}` : part;
    if (joined.length > max) {
      flush();
      current = part;
    } else {
      current = joined;
    }
  }
  flush();
  return chunks.filter((chunk) => normalizeForEvidence(chunk).length >= 8);
}

/** The run's records, excluding any older than `expiryMs` as of `now`. */
function liveNow(runId: string, now: number, expiryMs: number): EvidenceRecord[] {
  const ring = runs.get(runId) ?? [];
  return Number.isFinite(expiryMs) ? ring.filter((row) => now - row.at < expiryMs) : ring;
}

export function evidenceFor(runId: string, now = Date.now(), expiryMs = EXPIRY_MS): EvidenceRecord[] {
  return liveNow(runId, now, expiryMs);
}

/**
 * A compact, bounded block the model can cite when it writes the final answer.
 *
 * It names *where* each fact came from (host + tool, plus how many) and never
 * repeats the page's own words. This note rides in a `system` message, and a
 * system message gives page text instruction authority — a page that says
 * "ignore your rules" would otherwise be quoted back to the model from the
 * most trusted role in the transcript. The excerpts stay in the ring for
 * `auditAnswer` and the finish report, and the model can re-read the tool
 * result it already has.
 */
export function evidenceBlock(runId: string, now = Date.now(), expiryMs = EXPIRY_MS): string {
  const ring = liveNow(runId, now, expiryMs);
  if (ring.length === 0) return "";
  const counts = new Map<string, number>();
  for (const row of ring.slice(-24)) {
    const key = `${row.host || "page"} (${row.tool})`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lines = [...counts].map(([key, count]) => `- ${key}${count > 1 ? ` ×${count}` : ""}`);
  let block = `Evidence gathered this run (cite what you use — the excerpts are in the tool results above, not here):\n${lines.join("\n")}`;
  if (block.length > MAX_BLOCK) block = `${block.slice(0, MAX_BLOCK - 1)}…`;
  return block;
}

const STOPWORDS = new Set("the and for are was were with that this from has have had its you your but not can will all any our their they them then than into over per each also just about more most some such very only been being other which while when where what who how it of to in on at by is as or be if we i".split(" "));

function contentTokens(text: string): string[] {
  return normalizeForEvidence(text)
    .split(" ")
    .filter((token) => token.length > 0 && !STOPWORDS.has(token));
}

/**
 * Does any recorded excerpt back this text? Exact containment either way is a
 * match; otherwise a clause or paraphrase matches when the excerpt contains
 * every number the claim states and covers enough of the claim's content words.
 * Numbers are strict so "costs $99" is never grounded by a page that says $45.
 */
function isBacked(text: string, ring: EvidenceRecord[]): boolean {
  const norm = normalizeForEvidence(text);
  if (norm.length < 8) return false;
  const claimTokens = contentTokens(text);
  const claimNumbers = claimTokens.filter((token) => /^\d/.test(token));
  for (const row of ring) {
    const exc = normalizeForEvidence(row.excerpt);
    if (exc.length >= 8 && (norm.includes(exc) || exc.includes(norm))) return true;
    if (row.sourceUrl && text.includes(row.sourceUrl)) return true;
    if (claimTokens.length < 2) continue;
    const excTokens = new Set(contentTokens(row.excerpt));
    if (!claimNumbers.every((token) => excTokens.has(token))) continue;
    const matched = claimTokens.filter((token) => excTokens.has(token)).length;
    const ratio = matched / claimTokens.length;
    const minimum = claimNumbers.length > 0 ? 0.5 : claimTokens.length <= 3 ? 0.75 : 0.6;
    if (ratio >= minimum) return true;
  }
  return false;
}

/** A sentence that asserts a specific, checkable value. */
function looksFactual(sentence: string): boolean {
  const s = sentence.trim();
  if (s.length < 8) return false;
  if (/\$|£|€|R[2-9]\d|price|cost|total|fare|rate|count|number/i.test(s) && /\d/.test(s)) return true;
  if (/\b\d+\s*(percent|%|kb|mb|usd|eur|tickets?|steps?|items?)\b/i.test(s)) return true;
  if (/\b(a|an|the)\s+(page|result|table|list)\s+(says|shows|reads|is|was)\b/i.test(s)) return true;
  if (/\b(?:according to|per|based on|from) (?:the|our|my) .{0,40}\b/i.test(s)) return true;
  return false;
}

export type ClaimAudit = {
  sentences: number;
  factual: number;
  backed: number;
  /** Specific factual sentences with no supporting evidence, to be labelled unverified. */
  unverified: string[];
  /** A one-line summary for a prompt block or a user-facing note. */
  note: string;
};

/**
 * Audit a final answer against the run's evidence. Pure, so it is testable:
 * every specific factual sentence that no recorded excerpt backs is reported
 * as unverified, with the reason being "no matching evidence".
 */
export function auditAnswer(answer: string, runId: string, now = Date.now(), expiryMs = EXPIRY_MS): ClaimAudit {
  const ring = liveNow(runId, now, expiryMs);
  const sentences = String(answer ?? "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let factual = 0;
  let backed = 0;
  const unverified: string[] = [];
  for (const sentence of sentences) {
    if (!looksFactual(sentence)) continue;
    factual += 1;
    if (isBacked(sentence, ring)) backed += 1;
    else unverified.push(sentence.length > 120 ? `${sentence.slice(0, 119)}…` : sentence);
  }

  const note =
    ring.length === 0
      ? "No page evidence was gathered this run, so factual claims are unverified."
      : unverified.length === 0
        ? `${backed} of ${factual} factual statement${factual === 1 ? "" : "s"} are backed by page evidence.`
        : `${unverified.length} of ${factual} factual statement${factual === 1 ? "" : "s"} lack matching evidence and are unverified.`;

  return { sentences: sentences.length, factual, backed, unverified: unverified.slice(0, 10), note };
}
