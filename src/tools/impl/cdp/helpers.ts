// Shared helpers for the CDP power tier.

import type { ToolContext } from "../../defs";

export const tabIdParam = { type: "number" as const, description: "Target tab id. Defaults to the active tab." };

export async function resolveTab(ctx: ToolContext, tabId: unknown): Promise<number> {
  const id = typeof tabId === "number" && Number.isFinite(tabId) ? tabId : undefined;
  const info = await ctx.rpc<{ tabId?: number }>("page.info", { tabId: id });
  if (typeof info.tabId !== "number") {
    throw new Error("Could not tell which tab to use. Call tab_list and pass an explicit tabId.");
  }
  return info.tabId;
}

export function json(value: unknown, max = 6000): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

export function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export type AttrsResult = {
  result: {
    rect?: { x: number; y: number; width: number; height: number };
    role?: string;
    name?: string;
    tag?: string;
    attributes?: Record<string, string>;
    coveredBy?: string | null;
    recovered?: boolean;
  };
};
