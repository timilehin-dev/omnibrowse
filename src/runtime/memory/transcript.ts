import { db, onMessagesMutated } from "../../lib/db";
import type { Message } from "../../shared/types";

/**
 * Cross-session recall over the transcript — the equivalent of Hermes' FTS5
 * layer. "What did I do last Tuesday" style questions have something to hit.
 *
 * Matching semantics are unchanged from the original linear scan: a message's
 * score is the number of *distinct* query tokens it contains as a substring
 * (recency as the tiebreak). The speedup is that the expensive work — reading
 * the message store, ordering newest-first, and extracting the text — happens
 * once per session and is cached, then invalidated on any mutation of the
 * `messages` store (via `onMessagesMutated` in lib/db) so freshly written or
 * deleted messages are always visible on the next call.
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

/** How many recent messages the cached set covers; older ones age out. */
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
/* Cached message-text set, rebuilt only on a store mutation           */
/* ------------------------------------------------------------------ */

type Entry = {
  message: Message;
  text: string;
  lower: string;
};

let cached: Entry[] | null = null;

async function loadMessages(): Promise<Entry[]> {
  const all = await db.all<Message>("messages");
  const entries: Entry[] = [];
  for (const message of all.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_SCAN)) {
    const text = messageText(message);
    if (!text) continue;
    entries.push({ message, text, lower: text.toLowerCase() });
  }
  cached = entries;
  return entries;
}

function getEntries(): Promise<Entry[]> {
  return cached ? Promise.resolve(cached) : loadMessages();
}

/** Drop the cache so the next search re-reads the store. */
function invalidate(): void {
  cached = null;
}

// Register once at module load. This is a one-directional import
// (transcript -> db) so there is no module cycle.
onMessagesMutated(invalidate);

/* ------------------------------------------------------------------ */
/* Search — substring coverage, identical to the original scan         */
/* ------------------------------------------------------------------ */

export async function searchTranscript(query: string, limit = 8): Promise<TranscriptHit[]> {
  const tokens = [...new Set(tokenize(query))];
  if (tokens.length === 0) return [];

  const entries = await getEntries();
  const hits: TranscriptHit[] = [];

  for (const entry of entries) {
    let score = 0;
    for (const token of tokens) {
      if (entry.lower.includes(token)) score += 1;
    }
    if (score === 0) continue;
    hits.push({
      messageId: entry.message.id,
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
