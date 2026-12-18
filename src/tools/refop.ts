/**
 * Self-healing reference operations.
 *
 * Element refs are only valid for the document that minted them. Two things
 * invalidate them in practice: a re-render that replaced the node (the content
 * bridge already re-adopts it when exactly one element still matches — the
 * `recovered` flag), and a full navigation that wiped the whole registry.
 *
 * The first case heals inside the bridge. This module heals the *transient*
 * versions of both: when a ref-taking operation fails with a re-observability
 * error, we settle the page (smart settle), re-observe, and retry the call
 * **once**.
 *
 * One safety rule: after a full navigation the registry is new, so the old
 * ref string could resolve to a *different* element than the one that failed.
 * In that case we do NOT retry — we just hand the model a fresh snapshot and
 * the classified error, so its next action is a lookup on the new refs, not a
 * guess. The "Unknown element reference" error is that signal.
 */

import { classifyError, NEXT_STEP, type ErrorClass } from "./errors";
import { settlePage } from "./settle";
import { renderSnapshot } from "../shared/protocol";
import type { ToolContext } from "./defs";
import { toolFail } from "./defs";
import type { ToolOutcome } from "../shared/types";

export type GuardedResult = {
  result: Record<string, unknown>;
  /** True when the call only succeeded after settle + re-observe + retry. */
  healed: boolean;
  /** Set when the retry failed (or was skipped): a classified error with a fresh snapshot. */
  failure?: { class: ErrorClass; message: string; nextStep: string; observed: string };
};

/** The standard classified failure outcome for a ref operation. */
export function refOpFailure(guard: GuardedResult, action: string): ToolOutcome {
  const failure = guard.failure!;
  return toolFail(
    `${action} failed (${failure.class})`,
    failure.message,
    `${failure.message}\nNext: ${failure.nextStep}\n\n${failure.observed}`,
    { errorClass: failure.class, healed: false }
  );
}

export async function guardedRefOp(
  ctx: ToolContext,
  op: string,
  args: Record<string, unknown>,
  attempt: () => Promise<Record<string, unknown>>
): Promise<GuardedResult> {
  let result: Record<string, unknown>;
  try {
    result = await attempt();
    return { result, healed: false };
  } catch (error) {
    const cls = classifyError(error);
    if (cls !== "stale-ref" && cls !== "not-visible") {
      throw error; // not a re-observability error: the model needs to see it as-is
    }

    // Registry was wiped by a navigation: the old ref could now name a
    // different element. Do not retry; let the model act on the fresh refs.
    const message = error instanceof Error ? error.message : String(error);
    if (/unknown element reference/i.test(message)) {
      const observed = await reobserve(ctx, op, args);
      return { result: {}, healed: false, failure: { class: cls, message, nextStep: NEXT_STEP[cls], observed } };
    }

    // Transient: the page was still re-rendering. Settle, refresh the registry,
    // retry the exact same call once.
    await settlePage(ctx, args.tabId as number | undefined, (args.frameId as number | undefined) ?? 0);
    await reobserve(ctx, op, args);
    try {
      result = await attempt();
      const note =
        `${op} recovered: ${String(args.ref ?? "")} was missing or hidden while the page was re-rendering; ` +
        "the page was re-read and the operation retried once, and it succeeded.";
      return { result: { ...result, note }, healed: true };
    } catch (retryError) {
      const retryClass = classifyError(retryError);
      const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
      const observed = await reobserve(ctx, op, args);
      return {
        result: {},
        healed: false,
        failure: { class: retryClass, message: retryMessage, nextStep: NEXT_STEP[retryClass], observed }
      };
    }
  }
}

/** Take a fresh snapshot so the ref registry matches the current document. */
async function reobserve(ctx: ToolContext, op: string, args: Record<string, unknown>): Promise<string> {
  const tabId = args.tabId as number | undefined;
  const frameId = (args.frameId as number | undefined) ?? 0;
  try {
    const { result } = await ctx.rpc<{ result: { nodes: Array<{ ref: string; role: string; name: string }>; truncated?: boolean } }>(
      "page.op",
      { tabId, frameId, op: "snapshot", payload: { mode: "interactive", max: 50 } }
    );
    const tree = renderSnapshot(
      result.nodes.map((n) => ({ ref: n.ref, role: n.role, name: n.name, depth: 0, interactive: true, flags: [] })),
      1600
    );
    return `Re-observed after ${op} (element ${String(args.ref ?? "")} was stale or hidden). Current interactive elements:\n${tree || "(none)"}`;
  } catch {
    return `Re-observed after ${op}; the page was not readable at that moment. Take a fresh page_snapshot.`;
  }
}
