// Deterministic intent hints shared by the tool selector and tool_search.

import type { ToolGroup } from "./defs";

export type IntentInput = {
  goal?: string;
  planStep?: string;
  progressNote?: string;
  recentTools?: Array<{ name: string }>;
};

/**
 * The patterns are deliberately narrow: a false positive costs schema tokens
 * on every step, so generic words like "inspect" do not match.
 */
export const INTENT_GROUPS: ReadonlyArray<[ToolGroup, RegExp]> = [
  ["network", /\b(?:network|xhr|fetch|api|endpoint|requests?|response body|request body|http status|payload)\b/i],
  ["cdp", /\b(?:accessibility|accessibility tree|aria tree|screen reader|computed styles?|box model|trusted click|file upload)\b/i],
  ["storage", /\b(?:cookie|cookies|localstorage|local storage|sessionstorage|session storage|site data|indexeddb)\b/i],
  ["emulation", /\b(?:emulate|emulation|viewport|user agent|timezone|geolocation|offline|throttle|bandwidth|latency)\b/i]
];

/** Groups implied by the goal, plan step, progress note or recent tool names. */
export function inferToolGroups(input: IntentInput): ToolGroup[] {
  const text = [
    input.goal,
    input.planStep,
    input.progressNote,
    ...(input.recentTools ?? []).map((tool) => tool.name)
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  return INTENT_GROUPS.filter(([, pattern]) => pattern.test(text)).map(([group]) => group);
}
