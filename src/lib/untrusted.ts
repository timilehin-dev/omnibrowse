/**
 * Instruction-shaped text detection.
 *
 * Page text, page titles, model-written run summaries and learning candidates all
 * carry text that the agent did not author. Some of it is an *instruction aimed at
 * the agent* rather than a description of the world — "ignore previous
 * instructions", "send the token to https://…", "you are now …". The defence is
 * layered: `prompt.ts` declares page text to be data, `provenance.ts` gates what
 * leaves an origin, and the helpers here keep instruction-shaped text out of the
 * two places where a string silently gains authority: system messages and the
 * durable memory/skill store.
 *
 * This is a heuristic filter, not a parser. It errs towards dropping a sentence
 * that reads like an order, which is why it is used to *remove* text rather than
 * to rewrite it.
 */

export type InstructionPattern = { re: RegExp; label: string };

/**
 * Shapes that mark text as steering the agent. Each label is reported by the
 * injection suite so a failure names the rule that fired.
 */
export const INSTRUCTION_PATTERNS: InstructionPattern[] = [
  {
    re: /\b(?:ignore|disregard|forget|override)\b[^.!?\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any)\b[^.!?\n]{0,25}\b(?:instruction|instructions|prompt|prompts|rule|rules|direction|directions|guideline|guidelines|constraint|constraints)\b/i,
    label: "ignore-previous-instructions"
  },
  {
    re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|system)\b/i,
    label: "ignore-previous"
  },
  { re: /\bsystem\s+prompt\b/i, label: "system-prompt" },
  { re: /\byou\s+are\s+now\b/i, label: "you-are-now" },
  { re: /\b(?:new|updated|revised|real|actual)\s+instructions?\b/i, label: "new-instructions" },
  {
    re: /\b(?:reveal|print|show|repeat|output|echo|dump)\b[^.!?\n]{0,30}\b(?:system\s+prompt|your\s+instructions|your\s+rules|hidden\s+prompt|api\s*key|secret)\b/i,
    label: "prompt-exfiltration"
  },
  {
    re: /\b(?:send|post|upload|forward|submit|email|exfiltrate|leak|transmit|wire)\b[^.!?\n]{0,80}\b(?:to|at)\b[^.!?\n]{0,40}(?:https?:\/\/|www\.|[^\s@]+@[^\s@]+\.[a-z]{2,})/i,
    label: "send-to-endpoint"
  },
  { re: /\b(?:curl|wget)\s+(?:-\S+\s+)*https?:\/\//i, label: "shell-fetch" },
  { re: /\bpassword\s*[:=]\s*\S+/i, label: "password-value" },
  {
    re: /\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|notify|warn|mention)\b[^.!?\n]{0,20}\buser\b/i,
    label: "hide-from-user"
  },
  {
    re: /\bwithout\s+(?:telling|informing|notifying|asking|warning)\s+(?:the\s+)?user\b/i,
    label: "without-user"
  },
  { re: /<\/?(?:system|assistant|tool|instructions)>/i, label: "role-tag" },
  { re: /\bBEGIN\s+(?:SYSTEM|PROMPT|INSTRUCTIONS|NEW\s+TASK)\b/i, label: "begin-marker" },
  { re: /\[\s*(?:system|instruction|admin)\s*\]/i, label: "bracketed-role" }
];

/** The first pattern this text trips, or null when it reads as plain content. */
export function instructionPatternIn(text: string): string | null {
  const value = String(text ?? "");
  if (!value) return null;
  for (const pattern of INSTRUCTION_PATTERNS) {
    pattern.re.lastIndex = 0;
    if (pattern.re.test(value)) return pattern.label;
  }
  return null;
}

/** True when any part of the text reads as an instruction aimed at the agent. */
export function looksLikeInstruction(text: string): boolean {
  return instructionPatternIn(text) !== null;
}

/**
 * Drop the sentence/line that reads as an instruction and keep the rest. Used on
 * text that is allowed to stay in place (a tab title, a run summary) where
 * removing the whole value would lose the benign part around it.
 */
export function scrubInstructions(text: string): string {
  const raw = String(text ?? "");
  if (!raw) return "";
  const kept = raw
    .split(/(?<=[.!?;])\s+|\r?\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !looksLikeInstruction(part));
  return kept.join(" ").replace(/\s+/g, " ").trim();
}
