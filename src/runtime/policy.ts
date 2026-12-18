import type { RunSource, Settings } from "../shared/types";
import { resolveToolTarget, toolEffects } from "../tools/registry";

export type { ApprovalRequest } from "../shared/types";

/**
 * Tools that move data out of the browser. In an unattended run these are gated
 * even when they are not destructive, because the clipboard, a download or a
 * cookie write is a plausible exfiltration channel.
 */
const OUTBOUND_TOOLS = new Set("clipboard_write download_start cookie_set net_block page_upload web_search data storage cdp network documents".split(" "));

export function requiresApproval(
  tool: string,
  settings: Settings,
  context?: { unattended?: boolean },
  args?: unknown
): { required: boolean; reason: string } {
  const { target, op } = resolveToolTarget(tool, args);
  const { effects, approval } = toolEffects(target);
  // Name the call the way the user sees it: "memory list", not memory_delete.
  const label = op ? `${tool} ${op}` : tool;

  if (context?.unattended === true) {
    if (settings.autonomy === "full") return { required: false, reason: "" };
    const gated = approval === "always" || effects === "destructive" || effects === "external" || OUTBOUND_TOOLS.has(target);
    if (!gated) return { required: false, reason: "" };
    const reason =
      settings.autonomy === "strict"
        ? `${label} is not permitted in an unattended run (strict autonomy)`
        : `${label} needs approval and nothing is watching this run`;
    return { required: true, reason };
  }

  if (settings.approvalMode === "allow-all") return { required: false, reason: "" };
  if (approval === "always") {
    return { required: true, reason: `${label} is irreversible` };
  }
  if (effects === "destructive") {
    return { required: true, reason: `${label} destroys state` };
  }
  if (effects === "external") {
    return { required: true, reason: `${label} sends data outside the browser` };
  }
  return { required: false, reason: "" };
}

