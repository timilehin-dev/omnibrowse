import { db } from "../lib/db";
import { hostOf } from "../lib/url";
import type { SitePolicy } from "../shared/types";
import type { ToolContext } from "../tools/defs";

export type SitePolicyLevel = SitePolicy["policy"];

export async function getPolicyForHost(host: string): Promise<SitePolicyLevel> {
  if (!host) return "allow";
  const row = await db.get<SitePolicy>("sites", host);
  return row?.policy ?? "allow";
}

export async function listPolicies(): Promise<SitePolicy[]> {
  const rows = await db.all<SitePolicy>("sites");
  return rows.sort((a, b) => a.host.localeCompare(b.host));
}

export async function setPolicy(host: string, policy: SitePolicyLevel, notes?: string): Promise<SitePolicy> {
  const clean = host.trim().toLowerCase();
  if (!clean) throw new Error("A host is required, e.g. github.com.");
  const row: SitePolicy = {
    host: clean,
    policy,
    ...(notes ? { notes } : {}),
    updatedAt: Date.now()
  };
  await db.put("sites", row);
  return row;
}

export async function deletePolicy(host: string): Promise<void> {
  await db.delete("sites", host.trim().toLowerCase());
}

/**
 * Work out which origin a tool call is about to touch so policy can be applied
 * before it runs. Explicit `url` wins, then `tabId`, otherwise the call acts on
 * the active tab and the caller supplies that host.
 */
export async function resolveTargetHost(
  tool: string,
  args: Record<string, unknown>,
  ctx: Pick<ToolContext, "rpc">,
  activeHost: string
): Promise<string> {
  const url = args.url;
  if (typeof url === "string" && url.trim()) {
    try {
      return hostOf(url);
    } catch {
      return "";
    }
  }

  const tabId = args.tabId;
  if (typeof tabId === "number") {
    try {
      const info = await ctx.rpc<{ url?: string }>("tabs.url", { tabId });
      return hostOf(String(info?.url ?? ""));
    } catch {
      return "";
    }
  }

  void tool;
  return activeHost ?? "";
}
