/**
 * Smart settle.
 *
 * The old behaviour waited a fixed 280ms after every mutating page operation
 * and then took one snapshot. On a fast page that is wasted latency; on a
 * busy page it is too short, so the agent observed mid re-render and acted
 * on stale state.
 *
 * Instead: let the page go idle. The content bridge already has a
 * MutationObserver-backed `idle` wait — quietMs of no DOM mutations means
 * the layout has stopped moving. We call it with a modest cap, and when the
 * tab is unreadable (mid-navigation) we fall back to the old fixed delay so
 * observation still happens.
 */

import type { ToolContext } from "./defs";

export type SettleResult = {
  /** True when the page actually went quiet; false when we timed out. */
  quiet: boolean;
  /** How long the settle took. */
  elapsedMs: number;
};

/**
 * Wait for the page to stop moving after an edit. `capMs` bounds how long
 * we are willing to hold; `quietMs` is how still the DOM must stay to count
 * as settled. Both are deliberately small — settle is an optimisation, not
 * a hard dependency — so a pathological page degrades to the old behaviour.
 */
export async function settlePage(
  ctx: ToolContext,
  tabId: number | undefined,
  frameId: number,
  capMs = 1200,
  quietMs = 150
): Promise<SettleResult> {
  const started = Date.now();
  try {
    const { result } = await ctx.rpc<{ result: { satisfied?: boolean; elapsedMs?: number } }>("page.op", {
      tabId,
      frameId,
      op: "wait",
      payload: { condition: "idle", timeoutMs: capMs, quietMs }
    });
    const elapsedMs = Date.now() - started;
    return { quiet: result.satisfied === true, elapsedMs };
  } catch {
    // Tab may be mid-navigation or the content bridge may not have responded.
    // Do not block the agent: fall back to the legacy fixed delay.
    await delay(280);
    return { quiet: false, elapsedMs: Date.now() - started };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
