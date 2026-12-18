// Collapse whitespace and bound a string for a compact UI or audit line.

export function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function clipValue(value: unknown, max: number): string {
  return clip(String(value ?? ""), max);
}
