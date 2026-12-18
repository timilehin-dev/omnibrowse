// Inline spans and table row parsing.

import type { Align } from "./types";
import { renderMath } from "./math";

const INLINE =
  /(`[^`\n]+`|\$[^$\n]+\$|~~[^~\n]+~~|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\))/g;

export function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Guard against treating "$420" or "$5-$10" as inline math. */
export function isMathy(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (/^[\d\s.,%+\-*/]+$/.test(value)) return false;
  return /[=^_{}\\]|[α-ωΑ-Ω∑∏∫√≤≥≠±×÷∞→∈∀∃]|[A-Za-z]\d|\d[A-Za-z]/.test(value);
}

export function renderInline(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  // A fresh regex per call: emphasis nests recursively, and a shared /g regex
  // would have its lastIndex reset underneath the outer loop.
  const pattern = new RegExp(INLINE.source, "g");
  let index = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > index) frag.append(text.slice(index, match.index));
    const token = match[0];

    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      frag.append(code);
    } else if (token.startsWith("$")) {
      const body = token.slice(1, -1);
      if (isMathy(body)) frag.append(renderMath(body, false));
      else frag.append(token);
    } else if (token.startsWith("~~")) {
      const strike = document.createElement("del");
      strike.append(renderInline(token.slice(2, -2)));
      frag.append(strike);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const strong = document.createElement("strong");
      strong.append(renderInline(token.slice(2, -2)));
      frag.append(strong);
    } else if (token.startsWith("*") || token.startsWith("_")) {
      const em = document.createElement("em");
      em.append(renderInline(token.slice(1, -1)));
      frag.append(em);
    } else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const href = link ? safeHref(link[2] ?? "") : null;
      if (link && href) {
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.target = "_blank";
        anchor.rel = "noreferrer noopener";
        anchor.textContent = link[1] ?? href;
        frag.append(anchor);
      } else {
        frag.append(token);
      }
    }
    index = match.index + token.length;
  }

  if (index < text.length) frag.append(text.slice(index));
  return frag;
}

export function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .map((cell) => cell.replace(/\u0000/g, "|").trim());
}

export function delimiterAlign(line: string): Align[] | null {
  if (!line.includes("|")) return null;
  const cells = splitRow(line);
  if (cells.length === 0) return null;
  const align = cells.map((cell): Align | "invalid" => {
    if (!/^:?-{3,}:?$/.test(cell)) return "invalid";
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    return left && right ? "center" : left ? "left" : right ? "right" : null;
  });
  return align.includes("invalid") ? null : align as Align[];
}

/** A table starts only when the delimiter row has the same width as the header. */
export function tableStart(lines: string[], index: number): { head: string[]; align: Align[] } | null {
  const line = lines[index] ?? "";
  if (!line.includes("|")) return null;
  const align = delimiterAlign(lines[index + 1] ?? "");
  if (!align) return null;
  const head = splitRow(line);
  return align.length === head.length ? { head, align } : null;
}
