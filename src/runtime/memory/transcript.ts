import { db, onMessagesMutated } from "../../lib/db";
import type { Message } from "../../shared/types";

/**
 * Cross-session recall over the transcript — the equivalent of Hermes' FTS5
 * layer. "What did I do last Tuesday" style questions have something to hit.
 *
 * Backed by an in-memory **inverted posting-list index** (token → the message
 * ids containing it), built lazily from the message store and reused across
 * repeated `conversation_search` calls in a session instead of re-scanning
 * every message each time. The index is invalidated on any mutation of the
 * `messages` store (via `onMessagesMutated` in lib/db), so a freshly written
 * message is always searchable on the next call.
 *
 * Scoring is coverage-based and deliberately matches the old linear scan: a
 * message's score is the number of *distinct* query tokens it contains, with
 * recency as the tiebreak — so ranking is unchanged, only the mechanism.
 */
export type TranscriptHit = {
  messageId: string;
  chatId: string;
  role: "user" | "assistant";
  at: number;
  snippet: string;
  score: number;
};

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "you", "was", "were", "are", "is", "to", "of", "in", "on", "at", "it", "be", "as", "or", "an", "by", "we", "i", "my", "me", "do", "did", "what", "when", "where", "which", "who", "how", "why", "a"
]);

/** How many recent messages the index covers; older ones age out. */
const MAX_SCAN = 8000;

export function tokenize(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token));
}

function messageText(message: Message): string {
  return message.parts
    .filter((part): part is Extract<Message["parts"][number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function snippetFor(text: string, token: string): string {
  const lower = text.toLowerCase();
  const at = lower.indexOf(token);
  const start = Math.max(0, at - 60);
  const end = Math.min(text.length, at + 100);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

/* ------------------------------------------------------------------ */
/* Inverted index, built lazily and reused across queries            */
/* ------------------------------------------------------------------ */

type IndexEntry = {
  message: Message;
  text: string;
};

type PostingIndex = {
  /** token -> set of message ids that contain it */
  postings: Map<string, Set<string>>;
  /** message id -> the message + its text (for snippet + metadata) */
  byId: Map<string, IndexEntry>;
};

let cached: PostingIndex | null = null;

function emptyIndex(): PostingIndex {
  return { postings: new Map(), byId: new Map() };
}

/** Rebuild the index from the current message store (newest-first, capped). */
async function buildIndex(): Promise<PostingIndex> {
  const index = emptyIndex();
  const all = await db.all<Message>("messages");
  const recent = all.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_SCAN);

  for (const message of recent) {
    const text = messageText(message);
    if (!text) continue;
    index.byId.set(message.id, { message, text });
    // Add the message to every distinct token's posting list exactly once.
    for (const token of new Set(tokenize(text))) {
      let set = index.postings.get(token);
      if (!set) {
        set = new Set();
        index.postings.set(token, set);
      }
      set.add(message.id);
    }
  }
  cached = index;
  return index;
}

function getIndex(): Promise<PostingIndex> {
  return cached ? Promise.resolve(cached) : buildIndex();
}

/**
 * Drop the cached index so the next search rebuilds it. Registered into the
 * message-store mutation hook so any `db.put`/`db.delete` on `messages` keeps
 * the index honest — including writes that bypass chatStore (as tests do).
 */
function invalidateIndex(): void {
  cached = null;
}

// Register once, at module load, into the db mutation hook. This import is
// one-directional (transcript -> db) so there is no module cycle.
onMessagesMutated(invalidateIndex);

/* ------------------------------------------------------------------ */
/* Search                                                            */
/* ------------------------------------------------------------------ */

export async function searchTranscript(query: string, limit = 8): Promise<TranscriptHit[]> {
  const tokens = [...new Set(tokenize(query))];
  if (tokens.length === 0) return [];

  const index = await getIndex();

  // A message matches if at least one query token has it in its posting list.
  // score = number of distinct query tokens the message contains.
  const scoreById = new Map<string, number>();
  for (const token of tokens) {
    const list = index.postings.get(token);
    if (!list) continue;
    for (const id of list) {
      scoreById.set(id, (scoreById.get(id) ?? 0) + 1);
    }
  }

  const hits: TranscriptHit[] = [];
  for (const [id, score] of scoreById) {
    const entry = index.byId.get(id);
    if (!entry) continue;
    hits.push({
      messageId: id,
      chatId: entry.message.chatId,
      role: entry.message.role,
      at: entry.message.createdAt,
      snippet: snippetFor(entry.text, tokens[0] as string),
      score
    });
  }

  hits.sort((a, b) => b.score - a.score || b.at - a.at);
  return hits.slice(0, Math.max(1, Math.min(limit, 25)));
}
