/**
 * Artifact-backed tool results.
 *
 * Raw observations are expensive to keep in the transcript: a full page read
 * or a wide structured result can dominate the context for the rest of the
 * run. When a result crosses the size threshold we store the body in the
 * existing `artifacts` IndexedDB store, mark it internal, and hand the model a
 * short preview plus an `artifact_read` hint. Small results stay inline so the
 * common case is unchanged.
 *
 * Conversion happens once, in the agent loop, after policy, provenance and
 * vision have seen the full text. Tools themselves are untouched.
 */

import { db } from "../lib/db";
import type { Artifact, ToolArtifactKind, ToolArtifactRef, ToolOutcome } from "../shared/types";

/** Store text bodies larger than this. */
export const ARTIFACT_CONTENT_THRESHOLD = 4_000;
/** Store serialised `data` larger than this (structured results are denser). */
export const ARTIFACT_DATA_THRESHOLD = 8_000;
/** How much of the body the transcript preview keeps. */
export const ARTIFACT_DIGEST_CHARS = 1_200;
/** Upper bound for one `artifact_read` slice. */
export const ARTIFACT_MAX_SLICE = 20_000;
export const ARTIFACT_DEFAULT_SLICE = 4_000;
export const ARTIFACT_DEFAULT_MATCHES = 40;
/** Internal artifacts kept before the oldest are pruned. */
export const ARTIFACT_INTERNAL_LIMIT = 200;

export type ToolResultMeta = {
  tool: string;
  runId?: string;
  sourceUrl?: string;
};

export type ArtifactSlice = {
  id: string;
  name: string;
  kind: ToolArtifactKind;
  total: number;
  offset: number;
  end: number;
  text: string;
  hasMore: boolean;
  nextOffset: number;
};

export type ArtifactMatch = { line: number; text: string };

export type ArtifactSearch = {
  matches: ArtifactMatch[];
  total: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number;
};

const encoder = new TextEncoder();

/** Tools whose output is already a bounded summary or is read back verbatim. */
const NEVER_STORE = new Set(["artifact_read"]);

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

async function sha256Hex(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const buffer = await subtle.digest("SHA-256", encoder.encode(text));
    return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

/** Stable content digest; SHA-256 where the platform exposes it. */
export async function contentDigest(text: string): Promise<string> {
  const sha = await sha256Hex(text);
  if (sha) return `sha256:${sha}`;
  return `fnv1a:${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x1000193)}`;
}

function idFromDigest(digest: string): string {
  return `art_${digest.slice(digest.indexOf(":") + 1)}`;
}

/** Content-addressed artifact id, e.g. `art_9f2c…`. */
export async function artifactIdFor(text: string): Promise<string> {
  return idFromDigest(await contentDigest(text));
}

function hasInlineImage(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const value = (data as Record<string, unknown>).dataUrl;
  return typeof value === "string" && value.startsWith("data:");
}

function serialiseData(data: unknown): string | null {
  if (data === undefined) return null;
  try {
    return JSON.stringify(data) ?? null;
  } catch {
    return null;
  }
}

type StoredBody = {
  text: string;
  kind: ToolArtifactKind;
  mime: string;
  dataStored: boolean;
  dataChars: number;
};

function bodyFor(content: string, dataText: string | null, storeContent: boolean): StoredBody | null {
  if (storeContent && dataText !== null) {
    return {
      text: `${content}\n\n--- structured data (JSON) ---\n${dataText}`,
      kind: "text",
      mime: "text/plain",
      dataStored: true,
      dataChars: dataText.length
    };
  }
  if (storeContent) {
    return { text: content, kind: "text", mime: "text/plain", dataStored: false, dataChars: 0 };
  }
  if (dataText !== null) {
    return { text: dataText, kind: "json", mime: "application/json", dataStored: true, dataChars: dataText.length };
  }
  return null;
}

function digestContent(content: string, body: StoredBody, ref: ToolArtifactRef): string {
  const preview = content || body.text;
  const lines: string[] = [];
  lines.push(preview.length > ARTIFACT_DIGEST_CHARS ? preview.slice(0, ARTIFACT_DIGEST_CHARS) : preview);
  if (preview.length > ARTIFACT_DIGEST_CHARS) {
    lines.push(`… ${ARTIFACT_DIGEST_CHARS.toLocaleString()} of ${body.text.length.toLocaleString()} chars shown.`);
  }
  if (body.dataStored && content) {
    lines.push(`Structured data (${body.dataChars.toLocaleString()} chars of JSON) is included in the artifact.`);
  }
  lines.push(`Full result: artifact_read({"id":"${ref.id}"}) — use offset/limit for a range, or query to search.`);
  return lines.join("\n");
}

/**
 * Move an oversized successful result into the artifacts store. Failures and
 * already-digested results are returned untouched, and a storage failure must
 * never break the run, so this falls back to the inline outcome.
 */
export async function finalizeToolResult(outcome: ToolOutcome, meta: ToolResultMeta): Promise<ToolOutcome> {
  try {
    return await storeIfLarge(outcome, meta);
  } catch {
    return outcome;
  }
}

async function storeIfLarge(outcome: ToolOutcome, meta: ToolResultMeta): Promise<ToolOutcome> {
  if (!outcome.ok || outcome.artifact) return outcome;
  if (NEVER_STORE.has(meta.tool) || hasInlineImage(outcome.data)) return outcome;

  const content = outcome.content ?? "";
  const storeContent = content.length > ARTIFACT_CONTENT_THRESHOLD;
  const dataText = serialiseData(outcome.data);
  const storeData = dataText !== null && dataText.length > ARTIFACT_DATA_THRESHOLD;
  if (!storeContent && !storeData) return outcome;

  const body = bodyFor(content, storeData ? dataText : null, storeContent);
  if (!body) return outcome;

  const digest = await contentDigest(body.text);
  const id = idFromDigest(digest);
  const ref: ToolArtifactRef = { id, kind: body.kind, bytes: byteLength(body.text), digest };
  const artifact: Artifact = {
    id,
    runId: meta.runId,
    name: `${meta.tool} result`,
    mime: body.mime,
    kind: body.kind,
    size: body.text.length,
    text: body.text,
    sourceUrl: meta.sourceUrl,
    createdAt: Date.now(),
    internal: true
  };
  await db.put("artifacts", artifact);
  await pruneInternalArtifacts();

  const next: ToolOutcome = { ...outcome, content: digestContent(content, body, ref), artifact: ref };
  if (body.dataStored) {
    next.data = {
      artifact: ref,
      bytes: ref.bytes,
      note: "Structured data stored in the artifact; read it with artifact_read."
    };
  }
  return next;
}

/** Best-effort retention: internal artifacts are regenerable, user ones are not. */
async function pruneInternalArtifacts(): Promise<void> {
  const internal = (await db.all<Artifact>("artifacts"))
    .filter((artifact) => artifact.internal === true)
    .sort((a, b) => a.createdAt - b.createdAt);
  const excess = internal.length - ARTIFACT_INTERNAL_LIMIT;
  for (let i = 0; i < excess; i += 1) await db.delete("artifacts", internal[i].id);
}

export async function getArtifact(id: string): Promise<Artifact | undefined> {
  const key = id.trim();
  if (!key) return undefined;
  return db.get<Artifact>("artifacts", key);
}

/** Exact slice of a text artifact. Offsets are clamped to the body. */
export function sliceArtifact(artifact: Artifact, offset = 0, limit = ARTIFACT_DEFAULT_SLICE): ArtifactSlice {
  const text = artifact.text ?? "";
  const total = text.length;
  const start = Math.min(Math.max(Math.floor(offset), 0), total);
  const size = Math.min(Math.max(Math.floor(limit), 1), ARTIFACT_MAX_SLICE);
  const end = Math.min(total, start + size);
  return {
    id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    total,
    offset: start,
    end,
    text: text.slice(start, end),
    hasMore: end < total,
    nextOffset: end
  };
}

/** Line-oriented search. `offset` skips matches, so results page cleanly. */
export function searchArtifact(
  artifact: Artifact,
  query: string,
  offset = 0,
  limit = ARTIFACT_DEFAULT_MATCHES
): ArtifactSearch {
  const needle = query.trim().toLowerCase();
  const text = artifact.text ?? "";
  const lines = text.split(/\r?\n/);
  const all: ArtifactMatch[] = [];
  if (needle) {
    lines.forEach((line, index) => {
      if (line.toLowerCase().includes(needle)) all.push({ line: index + 1, text: line });
    });
  }
  const start = Math.min(Math.max(Math.floor(offset), 0), all.length);
  const size = Math.min(Math.max(Math.floor(limit), 1), 200);
  const matches = all.slice(start, start + size);
  const nextOffset = start + matches.length;
  return {
    matches,
    total: all.length,
    offset: start,
    hasMore: nextOffset < all.length,
    nextOffset
  };
}
