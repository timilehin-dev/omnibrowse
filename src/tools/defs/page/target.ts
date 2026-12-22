// Shared target resolution for page actions: a ref or a semantic locator.

import type { ElementLocator, LocateResult } from "../../../shared/protocol";
import { renderSnapshot } from "../../../shared/protocol";
import type { ToolOutcome } from "../../../shared/types";
import type { PropertySchema } from "../../schema";
import { toolFail } from "..";
import type { ToolContext } from "../types";

export const locatorRoleParam: PropertySchema = {
  type: "string",
  description: "ARIA role to locate, e.g. button, link, textbox. Alternative to ref."
};

export const locatorNameParam: PropertySchema = {
  type: "string",
  description: "Accessible name to match exactly (case-insensitive). Pair with role when possible."
};

export const locatorTextParam: PropertySchema = {
  type: "string",
  description: "Visible text to match (case-insensitive substring). Alternative to ref."
};

/** Locator fields for tools that do not already use `text` for something else. */
export const locatorParams: Record<string, PropertySchema> = {
  role: locatorRoleParam,
  name: locatorNameParam,
  text: locatorTextParam
};

export function locatorOf(args: Record<string, unknown>, textKey = "text"): ElementLocator | null {
  const role = typeof args.role === "string" ? args.role.trim() : "";
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const text = typeof args[textKey] === "string" ? String(args[textKey]).trim() : "";
  if (!role && !name && !text) return null;
  return { ...(role ? { role } : {}), ...(name ? { name } : {}), ...(text ? { text } : {}) };
}

/** Explain a missing or conflicting target before any page call is made. */
export function targetProblem(args: Record<string, unknown>, textKey = "text"): string | null {
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const locator = locatorOf(args, textKey);
  if (ref && locator) return "Pass either ref or role/name/text locator fields, not both.";
  if (!ref && !locator) {
    return textKey === "locatorText"
      ? "Pass ref or at least one of role, name or locatorText."
      : "Pass ref or at least one of role, name or text.";
  }
  return null;
}

type TargetResult = { ok: true; ref: string; note?: string } | { ok: false; outcome: ToolOutcome };

/** Resolve a ref or locator to one ref, returning a readable failure otherwise. */
export async function resolveTarget(
  ctx: ToolContext,
  args: Record<string, unknown>,
  textKey = "text"
): Promise<TargetResult> {
  const problem = targetProblem(args, textKey);
  if (problem) return { ok: false, outcome: toolFail("no target", problem, problem) };

  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (ref) return { ok: true, ref };

  const locator = locatorOf(args, textKey);
  if (!locator) return { ok: false, outcome: toolFail("no target", "locator required", "Pass ref or a locator.") };

  try {
    const { result } = await ctx.rpc<{ result: LocateResult }>("page.op", {
      tabId: args.tabId,
      frameId: (args.frameId as number | undefined) ?? 0,
      op: "locate",
      payload: { locator }
    });
    if (result.found) {
      return {
        ok: true,
        ref: result.ref,
        note: `Located ${result.role}${result.name ? ` "${result.name}"` : ""} as [${result.ref}]${result.matches > 1 ? ` (${result.matches} candidates; the interactive one was chosen)` : ""}.`
      };
    }
    const candidates = result.matches.length
      ? `\n\nClosest matches:\n${renderSnapshot(result.matches, 3000)}`
      : "";
    const detail = `No unique element matched ${JSON.stringify(locator)}.${candidates}\nUse page_find or page_snapshot and pass a ref, or add a role/name to the locator.`;
    return { ok: false, outcome: toolFail("locator did not match", "no unique element matched", detail, { locator }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, outcome: toolFail("locator lookup failed", message, `Could not resolve ${JSON.stringify(locator)}: ${message}`) };
  }
}
