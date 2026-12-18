// Shared helpers for the browser-API breadth tools.

import type { ToolContext } from "../../defs";
export { utf8ToBase64 } from "../../../lib/bytes";

export const tabIdParam = { type: "number" as const, description: "Target tab id. Defaults to the active tab." };


/** Above this the export is split or shrunk by the model instead. */
export const DATA_SAVE_MAX_BYTES = 4 * 1024 * 1024;

export async function resolveTab(ctx: ToolContext, tabId: unknown): Promise<number> {
  const id = typeof tabId === "number" && Number.isFinite(tabId) ? tabId : undefined;
  const info = await ctx.rpc<{ tabId?: number }>("page.info", { tabId: id });
  if (typeof info.tabId !== "number") {
    throw new Error("Could not tell which tab to use. Call tab_list and pass an explicit tabId.");
  }
  return info.tabId;
}

export function when(ms: number | null | undefined): string {
  if (!ms) return "unknown time";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "unknown time" : date.toISOString().slice(0, 16).replace("T", " ");
}

export function bytes(value: number): string {
  if (value < 0) return "unknown size";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}
