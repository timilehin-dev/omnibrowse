import { db } from "../../lib/db";
import type { Message } from "../../shared/types";

/**
 * Cross-session recall over the transcript, the equivalent of Hermes' FTS5
 * layer. It scans stored messages and ranks by query-token coverage, so
 * "what did I do last Tuesday" style questions have something to hit.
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

export async function searchTranscript(query: string, limit = 8): Promise<TranscriptHit[]> {
  const tokens = [...new Set(tokenize(query))];
  if (tokens.length === 0) return [];

  const all = await db.all<Message>("messages");
  const recent = all.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_SCAN);

  const hits: TranscriptHit[] = [];
  for (const message of recent) {
    const text = messageText(message);
    if (!text) continue;
    const lower = text.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) score += 1;
    }
    if (score === 0) continue;
    hits.push({
      messageId: message.id,
      chatId: message.chatId,
      role: message.role,
      at: message.createdAt,
      snippet: snippetFor(text, tokens[0] as string),
      score
    });
  }

  hits.sort((a, b) => b.score - a.score || b.at - a.at);
  return hits.slice(0, Math.max(1, Math.min(limit, 25)));
}
