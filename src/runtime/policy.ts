import type { RunSource, Settings } from "../shared/types";
import { toolEffects } from "../tools/registry";

export type ApprovalDecision = "allow" | "deny";

export type { ApprovalRequest } from "../shared/types";

/**
 * Tools that move data out of the browser. In an unattended run these are gated
 * even when they are not destructive, because the clipboard, a download or a
 * cookie write is a plausible exfiltration channel.
 */
const OUTBOUND_TOOLS = new Set([
  "clipboard_write",
  "download_start",
  "cookie_set",
  "net_block",
  "page_upload",
  "web_search"
]);

export function requiresApproval(
  tool: string,
  settings: Settings,
  context?: { unattended?: boolean }
): { required: boolean; reason: string } {
  const { effects, approval } = toolEffects(tool);

  if (context?.unattended === true) {
    if (settings.autonomy === "full") return { required: false, reason: "" };
    const gated = approval === "always" || effects === "destructive" || effects === "external" || OUTBOUND_TOOLS.has(tool);
    if (!gated) return { required: false, reason: "" };
    const reason =
      settings.autonomy === "strict"
        ? `${tool} is not permitted in an unattended run (strict autonomy)`
        : `${tool} needs approval and nothing is watching this run`;
    return { required: true, reason };
  }

  if (settings.approvalMode === "allow-all") return { required: false, reason: "" };
  if (approval === "always") {
    return { required: true, reason: `${tool} is irreversible` };
  }
  if (effects === "destructive") {
    return { required: true, reason: `${tool} destroys state` };
  }
  if (effects === "external") {
    return { required: true, reason: `${tool} sends data outside the browser` };
  }
  return { required: false, reason: "" };
}

export function describeApproval(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case "tab_close":
      return `Close tab ${String(args.tabId ?? "")}`;
    default:
      return `${tool} ${JSON.stringify(args).slice(0, 120)}`;
  }
}
