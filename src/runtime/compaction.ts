/**
 * LLM context compression.
 *
 * When the transcript outgrows the token budget, `trimHistory` keeps the most
 * recent turns and hands back the older ones. Dropping them silently loses
 * what happened earlier in a long run, so we summarise them with the model and
 * inject that summary as a system message. One summary per run is cached so it
 * is not recomputed on every step.
 */
import type { Message, Part, ToolPart } from "../shared/types";
import { scrubInstructions } from "../lib/untrusted";

function textOf(parts: Part[]): string {
  return parts
    .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function toolsOf(parts: Part[]): ToolPart[] {
  return parts.filter((part): part is ToolPart => part.type === "tool");
}

/** Compact text for one dropped message, used to build the summariser input. */
export function digestMessage(message: Message): string {
  const lines: string[] = [];
  const text = textOf(message.parts);
  const tools = toolsOf(message.parts);

  if (message.role === "user") {
    if (text) lines.push(`User: ${text.slice(0, 600)}`);
    return lines.join("\n");
  }

  if (text) lines.push(`Assistant: ${text.slice(0, 600)}`);
  for (const tool of tools) {
    const outcome = tool.outcome ? tool.outcome.summary ?? "ok" : tool.status;
    lines.push(`  ${tool.name}(${JSON.stringify(tool.args ?? {}).slice(0, 120)}) → ${String(outcome).slice(0, 100)}`);
  }
  return lines.join("\n");
}

export function buildSummaryDigest(dropped: Message[], maxChars = 6_000): string {
  const parts: string[] = [];
  for (const message of dropped) {
    const line = digestMessage(message);
    if (line) parts.push(line);
  }
  let digest = parts.join("\n");
  if (digest.length > maxChars) digest = `${digest.slice(0, maxChars - 1)}…`;
  return digest;
}

export const SUMMARY_SYSTEM_PROMPT =
  "You compress the earlier part of a browser-automation conversation so the agent can keep working without the full history. " +
  "Write a compact plain-text summary (max ~180 words) covering: the user's goal and any preferences, what was tried and the outcome, " +
  "important facts or values found on pages (names, prices, URLs), what is still unresolved, and any mistakes not to repeat. " +
  "No markdown headings, no preamble.";

export function summaryUserPrompt(digest: string): string {
  return `Earlier conversation to summarise:\n\n${digest}`;
}

export type SummaryProvider = (digest: string) => Promise<string>;

export type SummaryResult =
  | { ok: true; summary: string }
  | { ok: false; reason: "empty" | "too-short" | "provider-error" };

/**
 * Summarise the dropped messages. Best effort: on any failure the caller keeps
 * its static fallback note so the run never breaks because of compaction.
 */
export async function summarizeDropped(
  dropped: Message[],
  provider: SummaryProvider,
  options: { minChars?: number; maxChars?: number } = {}
): Promise<SummaryResult> {
  if (dropped.length === 0) return { ok: false, reason: "empty" };

  const digest = buildSummaryDigest(dropped);
  if (digest.trim().length < (options.minChars ?? 20)) return { ok: false, reason: "too-short" };

  let text: string;
  try {
    text = await provider(digest);
  } catch {
    return { ok: false, reason: "provider-error" };
  }

  const summary = text.replace(/\s+/g, " ").trim();
  if (!summary) return { ok: false, reason: "empty" };

  const max = options.maxChars ?? 1_200;
  return { ok: true, summary: summary.length > max ? `${summary.slice(0, max - 1)}…` : summary };
}

/**
 * The system message that replaces the dropped turns.
 *
 * The summary is model-written from a digest that includes tool results, so it
 * can carry a sentence lifted off a page. This is a system message: any
 * instruction-shaped sentence in it would arrive with instruction authority, so
 * those sentences are dropped and the descriptive rest is kept.
 */
export function summaryMessage(summary: string): string {
  const safe = scrubInstructions(summary) || "(no usable summary)";
  return `Earlier in this conversation (summarised — the full turns are no longer in context):\n${safe}\n\nRely on the page itself for current state.`;
}

/* ------------------------------------------------------------------ */
/* Wire-level rolling summary (used by the run context engine)         */
/* ------------------------------------------------------------------ */

import type { OpenAIMessage } from "../providers/openai";

/** Compact digest of wire messages: the shape the run context engine evicts. */
export function buildWireDigest(messages: OpenAIMessage[], maxChars = 6_000): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const body = String(message.content ?? "");
      lines.push(`tool result: ${body.slice(0, 300)}`);
      continue;
    }
    const content = String(message.content ?? "");
    if (content) lines.push(`${message.role === "system" ? "note" : message.role}: ${content.slice(0, 600)}`);
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        lines.push(`  called ${call.function.name}(${String(call.function.arguments).slice(0, 120)})`);
      }
    }
  }
  let digest = lines.join("\n");
  if (digest.length > maxChars) digest = `${digest.slice(0, maxChars - 1)}…`;
  return digest;
}

/**
 * Summarise evicted wire messages into the rolling summary. Best effort: on
 * any failure the caller keeps the existing summary so a compaction failure
 * never breaks the run.
 */
export async function summarizeWire(
  messages: OpenAIMessage[],
  provider: SummaryProvider,
  options: { minChars?: number; maxChars?: number } = {}
): Promise<SummaryResult> {
  if (messages.length === 0) return { ok: false, reason: "empty" };

  const digest = buildWireDigest(messages);
  if (digest.trim().length < (options.minChars ?? 20)) return { ok: false, reason: "too-short" };

  let text: string;
  try {
    text = await provider(digest);
  } catch {
    return { ok: false, reason: "provider-error" };
  }

  const summary = text.replace(/\s+/g, " ").trim();
  if (!summary) return { ok: false, reason: "empty" };

  const max = options.maxChars ?? 1_200;
  return { ok: true, summary: summary.length > max ? `${summary.slice(0, max - 1)}…` : summary };
}

/**
 * Re-summarise the rolling summary itself when it grows past its bound, so
 * the context stays bounded without stacking summaries on each other. The
 * provider receives the summary text directly; returns null on any failure so
 * the caller keeps the longer summary rather than losing it.
 */
export async function summariseRollingSummary(
  current: string,
  provider: (digest: string) => Promise<string>
): Promise<string | null> {
  try {
    const text = await provider(
      "Condense the following running summary of an earlier conversation into a single tighter summary (max ~180 words). " +
        "Preserve: the goal, key facts and values found, what is still unresolved, and mistakes not to repeat. No preamble.\n\n" +
        current
    );
    const summary = text.replace(/\s+/g, " ").trim();
    return summary || null;
  } catch {
    return null;
  }
}
