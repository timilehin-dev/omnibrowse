import type { Memory, MemoryKind } from "../../shared/types";
import { db } from "../../lib/db";

export type WriteInput = {
  text: string;
  kind?: MemoryKind;
  tags?: string[];
  scope?: string;
  sourceRunId?: string;
  sourceUrl?: string;
  confidence?: number;
  supersedes?: string[];
};

const KINDS: MemoryKind[] = ["fact", "preference", "entity", "episode", "procedure"];

/** Small, dependency-free English stopword list. */
const STOPWORDS = new Set("the and for that this with from have has had was were are not but you your our their its a an of to in on at by as is be or if then than so we they i my me do does did can could should would will just about into over when where which who what how why there here also very more most some any all".split(" "));

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const DAY_MS = 86_400_000;

/** Lowercase, split on non-alphanumerics, drop short tokens and stopwords. */
export function tokenize(text: string): string[] {
  const parts = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const out: string[] = [];
  for (const part of parts) {
    if (part.length < 2) continue;
    if (STOPWORDS.has(part)) continue;
    out.push(part);
  }
  return out;
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function newId(): string {
  try {
    return `mem_${crypto.randomUUID()}`;
  } catch {
    return `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function asKind(value: unknown): MemoryKind {
  return KINDS.includes(value as MemoryKind) ? (value as MemoryKind) : "fact";
}

function cleanTags(tags: string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = String(tag).trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(0, 12);
}

/**
 * Store a durable statement. If the same scope already holds an essentially
 * identical memory (>= 0.9 token overlap or identical normalised text) it is
 * reinforced instead of duplicated.
 */
export async function writeMemory(input: WriteInput): Promise<Memory> {
  const text = input.text.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("Memory text is empty.");

  const scope = (input.scope ?? "global").trim() || "global";
  const kind = asKind(input.kind);
  const tags = cleanTags(input.tags);
  const tokens = new Set(tokenize(text));
  const norm = normalise(text);
  const now = Date.now();

  const existing = await db.byIndex<Memory>("memories", "scope", scope);

  for (const memory of existing) {
    const sameText = normalise(memory.text) === norm;
    const similar = jaccard(tokens, new Set(tokenize(memory.text))) >= 0.9;
    if (!sameText && !similar) continue;

    const reinforced: Memory = {
      ...memory,
      tags: cleanTags([...(memory.tags ?? []), ...tags]),
      strength: memory.strength + 0.2,
      lastUsedAt: now,
      sourceRunId: input.sourceRunId ?? memory.sourceRunId,
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
      ...(typeof input.confidence === "number" ? { confidence: input.confidence } : {}),
      ...(input.supersedes?.length
        ? { supersedes: cleanTextList([...(memory.supersedes ?? []), ...input.supersedes]) }
        : {})
    };
    await db.put("memories", reinforced);
    return reinforced;
  }

  const memory: Memory = {
    id: newId(),
    kind,
    text,
    tags,
    scope,
    strength: 1,
    createdAt: now,
    lastUsedAt: now,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(typeof input.confidence === "number" ? { confidence: input.confidence } : {}),
    ...(input.supersedes?.length ? { supersedes: cleanTextList(input.supersedes) } : {})
  };
  await db.put("memories", memory);
  return memory;
}

function cleanTextList(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out.slice(0, 8);
}

/** Mark older memories that a saved candidate replaced. */
export async function markSupersededMemories(
  texts: string[],
  byId: string,
  scope?: string
): Promise<number> {
  const wanted = new Set(texts.map(normalise));
  if (!wanted.size) return 0;
  const memories = await db.all<Memory>("memories");
  let count = 0;
  for (const memory of memories) {
    if (memory.id === byId) continue;
    if (scope && memory.scope !== scope) continue;
    if (!wanted.has(normalise(memory.text))) continue;
    if (memory.supersededBy === byId) continue;
    await db.put("memories", { ...memory, supersededBy: byId });
    count += 1;
  }
  return count;
}

type Doc = { memory: Memory; tokens: Map<string, number>; tags: Set<string>; length: number; norm: string };

function buildDoc(memory: Memory): Doc {
  const tokens = new Map<string, number>();
  const raw = tokenize(`${memory.text} ${(memory.tags ?? []).join(" ")}`);
  for (const token of raw) tokens.set(token, (tokens.get(token) ?? 0) + 1);
  return {
    memory,
    tokens,
    tags: new Set((memory.tags ?? []).flatMap((tag) => tokenize(tag))),
    length: raw.length,
    norm: normalise(memory.text)
  };
}

/**
 * BM25 over the stored memories, with boosts for scope, tags, and
 * recency x strength. Only memories sharing at least one token with the query
 * are returned; an empty query falls back to the freshest memories.
 */
export async function searchMemories(
  query: string,
  options?: { scope?: string; limit?: number }
): Promise<Array<{ memory: Memory; score: number }>> {
  const limit = Math.max(1, Math.min(options?.limit ?? 8, 50));
  const scopeFilter = options?.scope?.trim() || undefined;
  const now = Date.now();

  const memories = await db.all<Memory>("memories");
  if (memories.length === 0) return [];

  const docs = memories.map(buildDoc);
  const queryTokens = [...new Set(tokenize(query))];

  if (queryTokens.length === 0) {
    return docs
      .map((doc) => {
        const ageDays = Math.max(0, (now - doc.memory.lastUsedAt) / DAY_MS);
        const freshness = 0.5 + 0.5 * Math.exp(-ageDays / 60);
        return { memory: doc.memory, score: freshness * Math.min(doc.memory.strength, 3) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  const total = docs.length;
  const avgdl = docs.reduce((sum, doc) => sum + doc.length, 0) / total;
  const documentFrequency = new Map<string, number>();
  for (const term of queryTokens) {
    let count = 0;
    for (const doc of docs) if (doc.tokens.has(term)) count += 1;
    documentFrequency.set(term, count);
  }

  const normQuery = normalise(query);
  const results: Array<{ memory: Memory; score: number }> = [];

  for (const doc of docs) {
    const matched = queryTokens.some((term) => doc.tokens.has(term) || doc.tags.has(term));
    if (!matched) continue;

    let bm25 = 0;
    for (const term of queryTokens) {
      const tf = doc.tokens.get(term) ?? 0;
      if (tf === 0) continue;
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      const denominator = tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / Math.max(avgdl, 1));
      bm25 += (idf * (tf * (BM25_K1 + 1))) / denominator;
    }

    let tagBoost = 0;
    for (const term of queryTokens) if (doc.tags.has(term)) tagBoost += 0.8;
    tagBoost = Math.min(tagBoost, 2.4);

    const phraseBoost = normQuery.length >= 3 && doc.norm.includes(normQuery) ? 1.5 : 0;

    const ageDays = Math.max(0, (now - doc.memory.lastUsedAt) / DAY_MS);
    const freshness = 0.5 + 0.5 * Math.exp(-ageDays / 60);
    const weight = freshness * (1 + 0.2 * Math.min(doc.memory.strength, 3));

    let scopeBoost = 0;
    if (scopeFilter) {
      if (doc.memory.scope === scopeFilter) scopeBoost = 2.5;
      else if (doc.memory.scope === "global") scopeBoost = 0.6;
    }

    results.push({ memory: doc.memory, score: (bm25 + tagBoost + phraseBoost) * weight + scopeBoost });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, limit);
}

export async function listMemories(limit = 50): Promise<Memory[]> {
  const memories = await db.all<Memory>("memories");
  return memories.sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, Math.max(1, limit));
}

export async function deleteMemory(id: string): Promise<void> {
  await db.delete("memories", id);
}

/**
 * Compact bullet list of the memories most relevant to this goal and host,
 * bounded by budgetChars. Returns "" when nothing clears the relevance bar.
 */
export async function memoryContext(goal: string, host: string, budgetChars: number): Promise<string> {
  if (budgetChars <= 0) return "";
  const scope = host ? `site:${host}` : undefined;
  const results = await searchMemories(goal, { scope, limit: 12 });
  // Low bar on purpose: searchMemories already drops memories that share no
  // token with the goal, and a small corpus produces small BM25 scores.
  const picked = results.filter((entry) => entry.score >= 0.3).slice(0, 8);
  if (picked.length === 0) return "";

  const lines: string[] = [];
  let used = 0;
  for (const { memory } of picked) {
    const text = memory.text.replace(/\s+/g, " ").trim();
    const clipped = text.length > 220 ? `${text.slice(0, 217)}…` : text;
    const line = `- ${clipped}`;
    if (used + line.length + 1 > budgetChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}
