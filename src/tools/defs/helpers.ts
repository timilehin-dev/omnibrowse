// Small helpers shared by the page and tab tool definitions.

import type { SnapshotNode, ToolEffect, ToolOutcome } from "../../shared/types";
import { renderSnapshot } from "../../shared/protocol";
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

  const tree = renderSnapshot(snap.nodes, 3200);
  const more = snap.truncated ? `\n(interactive view truncated at ${snap.nodes.length} of ${snap.total} nodes)` : "";
  return {
    content: `${lead}\n${header}\n\nInteractive elements now:\n${tree || "(none)"}${more}${quietNote}`,
    data: { info, nodes: snap.nodes.length, settled: settle.quiet }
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
