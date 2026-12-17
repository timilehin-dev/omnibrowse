/**
 * Incremental run context.
 *
 * The old loop re-read the whole persisted history, re-trimmed it and rebuilt
 * the wire transcript from scratch on every step — O(n) token estimation per
 * step and a transcript whose bytes changed as the tail grew, so no provider
 * prefix cache could ever engage.
 *
 * This module replaces that with a per-run wire transcript:
 *
 *   - the seed history is committed once, in **atomic batches** (an assistant
 *     turn with tool_calls stays bound to its tool results; text-protocol
 *     TOOL RESULT turns stay bound to the assistant turn that issued them);
 *   - each finished step appends exactly one more batch;
 *   - when the wire outgrows the budget, whole old batches are evicted and
 *     rolled into a single bounded summary (which itself is re-summarised,
 *     never stacked), so the cacheable prefix stays byte-stable and the
 *     context stays under the window.
 *
 * The context engine is deliberately dumb: it does not call a model. The
 * caller supplies the evicted batches to the summariser and hands back the
 * result.
 */

import type { OpenAIMessage, OpenAIToolCall } from "../providers/openai";
import { estimateTokens } from "../lib/text";

/** Rough wire size of one OpenAI-format message, including its tool_calls. */
export function wireMessageTokens(message: OpenAIMessage): number {
  let tokens = estimateTokens(String(message.content ?? "")) + 8;
  if (message.role === "assistant" && message.tool_calls) {
    for (const call of message.tool_calls) {
      tokens += estimateTokens(String(call.function.name) + " " + String(call.function.arguments)) + 20;
    }
  }
  tokens += 8;
  return tokens;
}

export interface WireBatch {
  readonly messages: OpenAIMessage[];
  tokens: number;
  /** Once a batch's large tool results are collapsed it is never re-pruned, so the wire bytes stay stable for the prefix cache. */
  pruned: boolean;
}

/** The TOOL RESULT marker buildTranscript writes for text-protocol results. */
const TEXT_RESULT_PREFIX = "TOOL RESULT ";

function batchify(messages: OpenAIMessage[]): WireBatch[] {
  const batches: WireBatch[] = [];
  let current: OpenAIMessage[] | null = null;

  for (const message of messages) {
    const attaches =
      message.role === "tool" ||
      (message.role === "user" && String(message.content ?? "").startsWith(TEXT_RESULT_PREFIX));
    if (!attaches || current === null) {
      current = [message];
      batches.push({ messages: current, tokens: wireMessageTokens(message), pruned: false });
    } else {
      current.push(message);
      batches[batches.length - 1].tokens += wireMessageTokens(message);
    }
  }
  return batches;
}

/** A tool result worth pruning: the native `tool` role or a text-protocol result. */
function isPrunable(message: OpenAIMessage): boolean {
  return (
    message.role === "tool" ||
    (message.role === "user" && String(message.content ?? "").startsWith(TEXT_RESULT_PREFIX))
  );
}

/**
 * Collapse a long tool result to a bounded head + tail. Idempotent: a value
 * already carrying the elision marker is returned unchanged, so pruning the
 * same batch twice never re-slices the marker out of itself.
 */
export function collapseResult(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  if (content.includes("characters elided")) return content; // already pruned
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  const removed = content.length - head - tail;
  return `${content.slice(0, head)}\n…[${removed} characters elided — see the summary or re-observe the page]…\n${content.slice(content.length - tail)}`;
}

export class RunContext {
  private batches: WireBatch[] = [];
  private readonly budget: number;

  constructor(budgetTokens: number = 40_000) {
    this.budget = budgetTokens;
  }

  /** Commit the seed history as atomic batches. */
  seed(messages: OpenAIMessage[]): void {
    this.batches = batchify(messages);
  }

  /** Append one finished step (assistant turn + its tool results). */
  commit(messages: OpenAIMessage[]): void {
    this.batches.push(...batchify(messages));
  }

  /** Replace the wire entirely (e.g. after a native→text mode switch). */
  reset(messages: OpenAIMessage[]): void {
    this.batches = batchify(messages);
  }

  /** The wire transcript in send order. */
  messages(): OpenAIMessage[] {
    const out: OpenAIMessage[] = [];
    for (const batch of this.batches) out.push(...batch.messages);
    return out;
  }

  /** Total wire cost across all batches. */
  totalTokens(): number {
    let total = 0;
    for (const batch of this.batches) total += batch.tokens;
    return total;
  }

  /**
   * Collapse large tool results in the older batches to a bounded head + tail.
   * The model already saw the full output; re-sending 20k characters of an old
   * page_snapshot verbatim is pure cost. The `keepNewest` most recent batches
   * stay at full detail so the live work keeps context. Pruning is idempotent
   * per batch, so the pruned bytes never change again — the prefix stays
   * stable for provider caching. Free: no model call, unlike eviction.
   */
  pruneResults(keepNewest = 3, maxResultChars = 800): void {
    const limit = this.batches.length - keepNewest;
    for (let i = 0; i < limit; i += 1) {
      const batch = this.batches[i];
      if (batch.pruned) continue;
      let changed = false;
      const messages = batch.messages.map((message) => {
        const content = String(message.content ?? "");
        if (!isPrunable(message) || content.length <= maxResultChars) return message;
        changed = true;
        return { ...message, content: collapseResult(content, maxResultChars) } as OpenAIMessage;
      });
      if (changed) {
        this.batches[i] = {
          messages,
          tokens: messages.reduce((sum, m) => sum + wireMessageTokens(m), 0),
          pruned: true
        };
      } else {
        batch.pruned = true; // nothing large to collapse; do not rescan
      }
    }
  }

  overBudget(): boolean {
    return this.totalTokens() > this.budget;
  }

  get budgetTokens(): number {
    return this.budget;
  }

  /**
   * Pick the oldest whole batches to evict so that, once they are replaced
   * by a summary, the wire sits comfortably under the budget. Always keeps at
   * least `keepNewest` recent batches so the model still has live context.
   * Returns null when there is nothing to evict.
   */
  planEviction(keepNewest = 3): { evict: number; messages: OpenAIMessage[] } | null {
    if (this.batches.length <= keepNewest) return null;
    // Target the wire at 60% of the budget; the summary is a few hundred tokens.
    const target = Math.floor(this.budget * 0.6);
    let evict = 0;
    for (let i = 0; i < this.batches.length - keepNewest; i += 1) {
      evict += 1;
      if (this.totalTokens() - this.batchTokens(evict) <= target) break;
    }
    return evict > 0 ? { evict, messages: this.peekMessages(evict) } : null;
  }

  /** Remove and return the `n` oldest batches. */
  evict(n: number): OpenAIMessage[] {
    return this.firstMessages(n);
  }

  private firstMessages(count: number): OpenAIMessage[] {
    const removed: OpenAIMessage[] = [];
    for (let i = 0; i < count && this.batches.length > 0; i += 1) {
      const batch = this.batches.shift()!;
      removed.push(...batch.messages);
    }
    return removed;
  }

  /** Non-destructive: the wire messages the first `count` batches hold. */
  private peekMessages(count: number): OpenAIMessage[] {
    const out: OpenAIMessage[] = [];
    for (let i = 0; i < count && i < this.batches.length; i += 1) out.push(...this.batches[i].messages);
    return out;
  }

  private batchTokens(count: number): number {
    let total = 0;
    for (let i = 0; i < count; i += 1) total += this.batches[i].tokens;
    return total;
  }

  get batchCount(): number {
    return this.batches.length;
  }
}

export type { OpenAIToolCall };
