// Small helpers shared by the page and tab tool definitions.

import type { SnapshotNode, ToolEffect, ToolOutcome } from "../../shared/types";
import { renderSnapshot, renderSnapshotLine } from "../../shared/protocol";
import { displayUrl } from "../../lib/url";
import { settlePage } from "../settle";
import type { ToolContext, ToolDefinition, ToolGroup } from "./types";
import type { ObjectSchema } from "../schema";

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const tabIdParam = { type: "number" as const, description: "Target tab id. Defaults to the active tab." };
export const frameIdParam = { type: "number" as const, description: "Frame id for iframes. Defaults to 0, the main frame." };

type SnapshotResult = {
  nodes: SnapshotNode[];
  total: number;
  truncated: boolean;
  url: string;
  title: string;
};

export async function snapshotOf(
  ctx: ToolContext,
  tabId: number | undefined,
  frameId: number,
  mode: "interactive" | "full",
  max: number
): Promise<SnapshotResult> {
  const { result } = await ctx.rpc<{ result: SnapshotResult }>("page.op", {
    tabId,
    frameId,
    op: "snapshot",
    payload: { mode, max }
  });
  return result;
}

export async function tabInfo(ctx: ToolContext, tabId: number | undefined): Promise<Record<string, unknown>> {
  return ctx.rpc<Record<string, unknown>>("page.info", { tabId });
}

export async function waitForComplete(
  ctx: ToolContext,
  tabId: number | undefined,
  timeoutMs = 12_000
): Promise<{ url: string; complete: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let url = "";
  while (Date.now() < deadline) {
    try {
      const info = await tabInfo(ctx, tabId);
      url = String(info.url ?? "");
      if (info.status === "complete") return { url, complete: true };
    } catch {
      /* tab may be mid-commit */
    }
    await delay(250);
  }
  return { url, complete: false };
}

type ObservedSnapshot = { url: string; lines: Map<string, string> };

/**
 * Last interactive snapshot per tab+frame. This is deliberately module state,
 * not run state: it is an observation cache used to shrink post-action
 * transcripts, and losing it only costs one full snapshot.
 */
const observedSnapshots = new Map<string, ObservedSnapshot>();
const OBSERVED_SNAPSHOT_LIMIT = 24;

/** Drop cached observations (tests, and any caller that wants a cold start). */
export function resetObservedSnapshots(): void {
  observedSnapshots.clear();
}

function observationKey(info: Record<string, unknown> | null, tabId: number | undefined, frameId: number): string {
  const id = typeof info?.id === "number" ? info.id : tabId;
  return `${id ?? "active"}:${frameId}`;
}

function rememberSnapshot(key: string, snapshot: ObservedSnapshot): void {
  observedSnapshots.delete(key);
  observedSnapshots.set(key, snapshot);
  while (observedSnapshots.size > OBSERVED_SNAPSHOT_LIMIT) {
    const oldest = observedSnapshots.keys().next().value;
    if (oldest === undefined) break;
    observedSnapshots.delete(oldest);
  }
}

type SnapshotDiff = { added: string[]; removed: string[]; changed: string[]; total: number };

/** Identity of a node across observations: a reused ref with a new role/name is a different element. */
function snapshotNodeKey(node: SnapshotNode): string {
  return `${node.ref}|${node.role}|${node.name ?? ""}`;
}

function diffSnapshot(previous: Map<string, string>, current: Map<string, string>): SnapshotDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [key, line] of current) {
    const before = previous.get(key);
    if (before === undefined) added.push(`+ ${line}`);
    else if (before !== line) changed.push(`~ ${line}`);
  }
  for (const [key, line] of previous) {
    if (!current.has(key)) removed.push(`- ${line}`);
  }
  return { added, removed, changed, total: added.length + removed.length + changed.length };
}

export async function observeAfter(
  ctx: ToolContext,
  tabId: number | undefined,
  frameId: number,
  lead: string
): Promise<{ content: string; data: Record<string, unknown> }> {
  // Smart settle: let the page stop moving (MutationObserver-backed) instead
  // of a fixed delay — faster on quiet pages, correct on busy ones.
  const settle = await settlePage(ctx, tabId, frameId);
  let info: Record<string, unknown> | null = null;
  try {
    info = await tabInfo(ctx, tabId);
  } catch {
    info = null;
  }

  let snap: SnapshotResult | null = null;
  let snapError = "";
  try {
    snap = await snapshotOf(ctx, tabId, frameId, "interactive", 50);
  } catch (error) {
    snapError = error instanceof Error ? error.message : String(error);
  }

  const header = info ? `Now: ${String(info.title ?? "")} — ${displayUrl(String(info.url ?? ""))}` : "Now: tab unavailable";
  const quietNote = settle.quiet ? "" : "\n(settle timed out; the page may still be changing)";

  if (!snap) {
    return {
      content: `${lead}\n${header}\nThe page is not readable right now (${snapError || "no response"}). Wait for it to load, then call page_snapshot.${quietNote}`,
      data: { info, settled: settle.quiet }
    };
  }

  const url = snap.url || String(info?.url ?? "");
  const key = observationKey(info, tabId, frameId);
  const previous = observedSnapshots.get(key);
  const lines = new Map<string, string>();
  for (const node of snap.nodes) lines.set(snapshotNodeKey(node), renderSnapshotLine(node));
  rememberSnapshot(key, { url, lines });

  const fullTree = renderSnapshot(snap.nodes, 3200);
  const fullLineCount = fullTree ? fullTree.split("\n").length : 0;
  const more = snap.truncated ? `\n(interactive view truncated at ${snap.nodes.length} of ${snap.total} nodes)` : "";
  const fullHint = "Call page_snapshot for the full tree (all elements, not just interactive).";

  const diff = previous && previous.url === url ? diffSnapshot(previous.lines, lines) : null;
  let mode: "full" | "diff" | "unchanged" = "full";
  if (diff) mode = diff.total === 0 ? "unchanged" : diff.total > fullLineCount ? "full" : "diff";

  if (mode === "unchanged") {
    return {
      content: `${lead}\n${header}\n\nNo interactive changes since the last observation.\n${fullHint}${quietNote}`,
      data: { info, nodes: snap.nodes.length, settled: settle.quiet, snapshot: { mode, added: 0, removed: 0, changed: 0 } }
    };
  }

  if (mode === "diff" && diff) {
    const groups = [diff.added.join("\n"), diff.removed.join("\n"), diff.changed.join("\n")].filter(Boolean).join("\n");
    const summary = `Changes since the last observation (${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed):`;
    return {
      content: `${lead}\n${header}\n\n${summary}\n${groups}${more}\n${fullHint}${quietNote}`,
      data: {
        info,
        nodes: snap.nodes.length,
        settled: settle.quiet,
        snapshot: { mode, added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length }
      }
    };
  }

  return {
    content: `${lead}\n${header}\n\nInteractive elements now:\n${fullTree || "(none)"}${more}\n${fullHint}${quietNote}`,
    data: { info, nodes: snap.nodes.length, settled: settle.quiet, snapshot: { mode: "full", added: 0, removed: 0, changed: 0 } }
  };
}

/** Build a tool definition with the standard parameter envelope. */
export function tool(
  group: ToolGroup,
  name: string,
  description: string,
  effects: ToolEffect,
  approval: "never" | "always",
  properties: ObjectSchema["properties"],
  required: string[] | undefined,
  handler: ToolDefinition["handler"]
): ToolDefinition {
  return {
    name,
    group,
    description,
    effects,
    approval,
    parameters: required ? { type: "object", properties, required } : { type: "object", properties },
    handler
  };
}

/** A successful tool outcome with only the fields that were supplied. */
export function toolOk(summary: string, content?: string, data?: unknown): ToolOutcome {
  const out: ToolOutcome = { ok: true, summary };
  if (content !== undefined) out.content = content;
  if (data !== undefined) out.data = data;
  return out;
}

/** A failed tool outcome with only the fields that were supplied. */
export function toolFail(summary: string, error: string, content?: string, data?: unknown): ToolOutcome {
  const out: ToolOutcome = { ok: false, summary, error };
  if (content !== undefined) out.content = content;
  if (data !== undefined) out.data = data;
  return out;
}
