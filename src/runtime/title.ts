import type { OpenAIMessage } from "../providers/openai";

/** Longest title we keep, in characters. */
export const TITLE_MAX_CHARS = 48;

const ARTIFACT_REF = /@artifact:[0-9a-z-]{6,}\s*(?:\(([^)]*)\))?/gi;
const URL_ONLY = /^https?:\/\/[^\s]+$/i;
const LEADING_FILLER =
  /^(?:please|pls|kindly|can you|could you|would you|will you|i want you to|i need you to|i'd like you to|help me|go ahead and|let's|lets)\b[\s,:-]*/i;
const TITLE_LABEL = /^(?:chat\s+title|conversation\s+title|title|subject|name)\s*[:\-–]\s*/i;
const REFUSAL = /\b(?:i'?m sorry|i am sorry|i can(?:'t| not)|as an ai|unable to|untitled|new chat|no title)\b/i;

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut on a word boundary so the result never exceeds `max` characters. */
function clampTitle(text: string, max = TITLE_MAX_CHARS): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(" ");
  const cut = space >= Math.floor(max * 0.5) ? slice.slice(0, space) : slice;
  return `${cut.replace(/[\s.,;:!?–-]+$/, "")}…`;
}

function titleCaseFirst(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Deterministic, provider-free title from the user's first message.
 * Used immediately when a run starts, and as the fallback when the model's
 * title is empty or unusable.
 */
export function fallbackTitle(text: string): string {
  const names: string[] = [];
  let clean = text.replace(ARTIFACT_REF, (_match, name?: string) => {
    const file = typeof name === "string" ? name.trim() : "";
    if (file) names.push(file);
    return file ? ` ${file} ` : " ";
  });

  clean = collapse(clean);
  for (let pass = 0; pass < 3; pass += 1) {
    const next = clean.replace(LEADING_FILLER, "");
    if (next === clean) break;
    clean = next;
  }
  clean = clean.replace(/^[\s,.:;-]+/, "").trim();

  if (!clean) {
    if (names.length === 1) return clampTitle(`Review ${names[0]}`);
    if (names.length > 1) return clampTitle(`Review ${names.length} files`);
    return "New chat";
  }

  // A message that is nothing but attachment references gets a readable label.
  if (names.length > 0) {
    const joined = collapse(names.join(" ")).toLowerCase();
    if (clean.toLowerCase() === joined) {
      return clampTitle(names.length === 1 ? `Review ${names[0]}` : `Review ${names.length} files`);
    }
  }

  if (URL_ONLY.test(clean)) {
    try {
      const host = new URL(clean).hostname.replace(/^www\./i, "");
      if (host) clean = host;
    } catch {
      // keep the raw text
    }
  }

  return clampTitle(titleCaseFirst(clean));
}

/** Strip quotes, markdown, labels and filler the model may add around a title. */
export function cleanGeneratedTitle(raw: string, fallback: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return fallback;

  let title = line
    .replace(/^#+\s*/, "")
    .replace(/^[*_`~]+|[*_`~]+$/g, "")
    .trim()
    .replace(TITLE_LABEL, "")
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .trim();

  title = collapse(title).replace(/[.!?,;:]+$/, "").trim();
  title = title.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();

  if (!title || title.length > 120) return fallback;
  if (REFUSAL.test(title)) return fallback;

  const words = title.split(" ");
  if (words.length > 10) title = words.slice(0, 10).join(" ");

  return clampTitle(titleCaseFirst(title));
}

export function titleMessages(text: string, reply: string): OpenAIMessage[] {
  const cleanPrompt = collapse(text.replace(ARTIFACT_REF, (_m, name?: string) => (name ? name : ""))).slice(0, 900);
  const cleanReply = collapse(reply).slice(0, 900);
  return [
    {
      role: "system",
      content:
        "You name conversations for a browser agent. Reply with a short, specific title for the exchange below: " +
        "2 to 5 words, at most 40 characters, Title Case, naming the actual task or subject. " +
        "No quotes, no markdown, no trailing punctuation, no prefixes like \"Chat about\" or \"Conversation\". " +
        "Reply with the title only."
    },
    {
      role: "user",
      content: `User: ${cleanPrompt}\nAssistant: ${cleanReply || "(no reply yet)"}`
    }
  ];
}

export type TitleCompleter = (messages: OpenAIMessage[]) => Promise<string>;

/**
 * Ask the model for a title, always resolving to a usable string: the cleaned
 * model title when it is good, otherwise the deterministic fallback.
 */
export async function generateChatTitle(input: {
  text: string;
  reply?: string;
  complete: TitleCompleter;
}): Promise<string> {
  const fallback = fallbackTitle(input.text);
  try {
    const raw = await input.complete(titleMessages(input.text, input.reply ?? ""));
    return cleanGeneratedTitle(raw, fallback);
  } catch {
    return fallback;
  }
}
