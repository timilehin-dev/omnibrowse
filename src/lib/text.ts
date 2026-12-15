const WORDS_PER_TOKEN = 0.75;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 80);
  const removed = text.length - head - tail;
  return `${text.slice(0, head)}\n\n…[${removed} characters elided — narrow the request or use page_find to locate a specific part]…\n\n${text.slice(text.length - tail)}`;
}

export function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[${text.length - maxChars} more characters]`;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function countWords(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

export function approxTokensFromWords(words: number): number {
  return Math.ceil(words / WORDS_PER_TOKEN);
}
