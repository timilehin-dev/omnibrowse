/**
 * Post-run memory extraction.
 *
 * After a run that ends in "done", the chat is digested down to a bounded
 * summary and a cheap model call is asked to pull out the handful of durable
 * statements worth remembering (preferences, entities, site quirks). Nothing
 * is stored automatically: the candidates land in a review card in the panel,
 * and the user saves or dismisses each one. That keeps the memory store
 * curated instead of polluted by every passing run.
 *
 * This module owns the pure parts (digest building, candidate parsing,
 * sanitising) so they are testable without a provider or a database. The
 * host wires it into the run lifecycle and owns the write path.
 */

import type { Memory, MemoryCandidate, MemoryKind, MemoryReview, Message, Run, RunStatus, Settings } from "../../shared/types";
import { db } from "../../lib/db";
import { writeMemory } from "./store";

const KINDS: MemoryKind[] = ["fact", "preference", "entity", "episode", "procedure"];

/** How much of the digest we hand to the model. */
const DIGEST_CHAR_BUDGET = 6_000;

/** At most this many candidates per run, so the review card stays usable. */
export const MAX_CANDIDATES = 5;

/** Minimum length for a candidate to be worth reviewing. */
const MIN_TEXT_LENGTH = 12;

function textOf(parts: Message["parts"]): string {
  return parts
    .filter((part): part is Extract<(typeof parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/**
 * Compress a chat into a plain digest: the goal, the user turns, the final
 * assistant answer, and one line per tool call with its outcome. Tool payloads
 * are dropped — the model saw the full transcript, so it can state what it
 * learned without re-reading every snapshot.
 */
export function buildDigest(messages: Message[], run: Run): string {
  const lines: string[] = [];
  lines.push(`Goal: ${run.goal.replace(/\s+/g, " ").trim().slice(0, 300)}`);

  let lastAssistant = "";
  for (const message of messages) {
    if (message.role === "user") {
      const text = textOf(message.parts);
      if (text) lines.push(`User: ${text.slice(0, 800)}`);
      continue;
    }

    const tools = message.parts.filter((part): part is Extract<(typeof message.parts)[number], { type: "tool" }> => part.type === "tool");
    for (const tool of tools) {
      const outcome = tool.outcome ? (tool.outcome.summary ?? "ok") : tool.status;
      lines.push(`Tool ${tool.name} → ${String(outcome).slice(0, 120)}`);
    }
    const text = textOf(message.parts);
    if (text) lastAssistant = text;
  }

  if (lastAssistant) lines.push(`Final answer: ${lastAssistant.slice(0, 2_000)}`);

  const digest = lines.join("\n");
  if (digest.length <= DIGEST_CHAR_BUDGET) return digest;
  return digest.slice(0, DIGEST_CHAR_BUDGET - 1) + "…";
}

/** The exact system prompt the extraction call uses. */
export const EXTRACTION_SYSTEM_PROMPT =
  "You extract durable memories from a finished browser-automation run. " +
  "Return a JSON object: { \"memories\": [ { \"text\": \"…\", \"kind\": \"fact|preference|entity|episode|procedure\", \"tags\": [\"…\"], \"site\": \"host or empty\" } ] }. " +
  "Rules: at most 5 memories; each text is one self-contained statement that will still matter in a later session; " +
  "kind is 'preference' for how the user likes things done, 'entity' for stable names and identifiers, 'procedure' for a reliable site workaround, 'episode' for what happened, 'fact' otherwise. " +
  "Set \"site\" to the host when the memory only holds on one site. " +
  "Exclude transient state: current page values, one-off search results, the run's own task description, secrets, and anything already in the user's message. " +
  "If nothing is durable, return { \"memories\": [] }.";

export function extractionUserPrompt(digest: string): string {
  return `Finished run digest:\n\n${digest}\n\nExtract the durable memories now, per the system rules.`;
}

function asKind(value: unknown): MemoryKind {
  return KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";
}

function cleanTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    const tag = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out.slice(0, 8);
}

/**
 * Parse and sanitise a model response. Tolerates markdown fences and prose
 * around the JSON. Returns [] for anything unusable — extraction is
 * best-effort and must never fail a run.
 */
export function parseCandidates(raw: string): MemoryCandidate[] {
  let object: unknown;
  try {
    object = JSON.parse(raw.trim());
  } catch {
    // Recover the outermost balanced object, e.g. when the model wrapped it in prose.
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      object = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  const list = object && typeof object === "object" && Array.isArray((object as { memories?: unknown }).memories)
    ? (object as { memories: unknown[] }).memories
    : [];

  const out: MemoryCandidate[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const text = String(record.text ?? "").replace(/\s+/g, " ").trim();
    if (text.length < MIN_TEXT_LENGTH) continue;
    const site = String(record.site ?? record.scope ?? "").trim().toLowerCase();
    out.push({
      text: text.slice(0, 400),
      kind: asKind(record.kind),
      scope: site ? `site:${site.replace(/^https?:\/\//, "").split("/")[0]}` : "global",
      tags: cleanTags(record.tags)
    });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

export function newReview(run: Run, candidates: MemoryCandidate[]): MemoryReview {
  return {
    id: `rev_${crypto.randomUUID()}`,
    runId: run.id,
    chatId: run.chatId,
    candidates
  };
}

/** Persist the candidates the user chose to keep. `selected` holds the 1-based
 * indices of the checked candidates, in card order. */
export async function saveCandidates(review: MemoryReview, selected: string[]): Promise<Memory[]> {
  const wanted = new Set(selected.map((value) => Number(value)).filter((index) => index >= 1 && index <= review.candidates.length));
  const rows: Memory[] = [];
  for (let index = 0; index < review.candidates.length; index += 1) {
    if (!wanted.has(index + 1)) continue;
    const candidate = review.candidates[index];
    rows.push(
      await writeMemory({
        text: candidate.text,
        kind: candidate.kind,
        tags: candidate.tags,
        scope: candidate.scope,
        sourceRunId: review.runId
      })
    );
  }
  return rows;
}

export function settingsAllowExtraction(settings: Settings): boolean {
  return settings.memoryExtraction !== false;
}

/**
 * The pure gate that decides whether a finished run should feed the memory
 * extractor at all. Kept separate from the host so the decision matrix (which
 * statuses and settings are eligible) is testable without a service worker or
 * a provider. The digest-length check stays with the host because it depends on
 * the chat's messages, not just the settings and the outcome.
 */
export function shouldExtractMemories(settings: Settings, status: RunStatus): boolean {
  if (status !== "done") return false;
  if (!settingsAllowExtraction(settings)) return false;
  if (!settings.apiKey.trim() || !settings.model.trim()) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Pending-review persistence                                          */
/* ------------------------------------------------------------------ */

const PENDING_KEY = "pending-reviews";

/** The pending reviews survive a host restart so the card can be answered later. */
export async function savePendingReviews(reviews: MemoryReview[]): Promise<void> {
  if (reviews.length === 0) await db.delete("kv", PENDING_KEY);
  else await db.put("kv", { key: PENDING_KEY, value: reviews });
}

export async function loadPendingReviews(): Promise<MemoryReview[]> {
  const row = await db.get<{ key: string; value: MemoryReview[] }>("kv", PENDING_KEY);
  return Array.isArray(row?.value) ? row.value : [];
}

/* ------------------------------------------------------------------ */
/* Extraction pipeline                                                */
/* ------------------------------------------------------------------ */

/** A digest shorter than this almost certainly has no durable content. */
export const MIN_DIGEST_CHARS = 200;

/** How many pending reviews are kept — older ones drop off the tail. */
export const MAX_PENDING_REVIEWS = 5;

/** The model call the pipeline makes. Injected so the whole digest → model → parse → persist path can be driven under Node with a fake provider. */
export type ExtractionProvider = (digest: string) => Promise<string>;

export type ExtractReviewResult =
  | { saved: true; review: MemoryReview }
  | { saved: false; reason: "not-eligible" | "digest-too-short" | "no-candidates" | "provider-error" | "duplicate" };

/**
 * Run the extraction pipeline for one finished run: gate it on the settings
 * and outcome, hand the digest to the injected provider, parse the candidates
 * and persist a pending review when one is worth surfacing. Returns why
 * nothing was saved when that happens, so callers can log or swallow it.
 */
export async function extractReview(options: {
  run: Run;
  settings: Settings;
  status: RunStatus;
  digest: string;
  provider: ExtractionProvider;
  publish?: (review: MemoryReview) => void | Promise<void>;
}): Promise<ExtractReviewResult> {
  const { run, settings, status, digest, provider, publish: onReview } = options;

  if (!shouldExtractMemories(settings, status)) return { saved: false, reason: "not-eligible" };
  if (digest.length < MIN_DIGEST_CHARS) return { saved: false, reason: "digest-too-short" };

  let text: string;
  try {
    text = await provider(digest);
  } catch {
    return { saved: false, reason: "provider-error" };
  }

  const candidates = parseCandidates(text);
  if (candidates.length === 0) return { saved: false, reason: "no-candidates" };

  const review = newReview(run, candidates);
  const pending = await loadPendingReviews();
  // A review id is minted fresh per call, so this is defensive, not the common path.
  if (pending.some((existing) => existing.id === review.id)) return { saved: false, reason: "duplicate" };
  await savePendingReviews([review, ...pending].slice(0, MAX_PENDING_REVIEWS));

  if (onReview) await onReview(review);
  return { saved: true, review };
}
