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

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

