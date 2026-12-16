/**
 * Error taxonomy for tool failures.
 *
 * The content bridge and the loop already produce errors whose messages name
 * the fix. This module goes one step further: it assigns every failure a
 * stable class so the model's next action is a lookup, not a guess, and so
 * the loop can tell "retry after a re-observe" apart from "stop, this is a
 * policy wall".
 *
 * The classes are deliberately coarse. The message stays authoritative for
 * detail; the class is the routing key.
 */

export type ErrorClass =
  | "stale-ref"
  | "not-visible"
  | "occluded"
  | "disabled"
  | "site-blocked"
  | "denied"
  | "timeout"
  | "repeated-call"
  | "cancelled"
  | "unknown";

export const ERROR_CLASSES: readonly ErrorClass[] = [
  "stale-ref",
  "not-visible",
  "occluded",
  "disabled",
  "site-blocked",
  "denied",
  "timeout",
  "repeated-call",
  "cancelled",
  "unknown"
];

const PATTERN = (classId: ErrorClass, ...phrases: string[]): [RegExp, ErrorClass] => [
  new RegExp(phrases.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).join("|"), "i"),
  classId
] as const;

/**
 * Order matters: the policy and loop guards are checked first (they are the
 * strongest statements), then the content-bridge element errors, then the
 * generic timeout wording.
 */
const RULES: Array<readonly [RegExp, ErrorClass]> = [
  PATTERN("site-blocked", "Site policy blocks", "blocked by site policy"),
  PATTERN("denied", "denied by user", "The user denied this action"),
  PATTERN("repeated-call", "three times", "issued this exact call"),
  PATTERN("cancelled", "Cancelled by the user", "The run was cancelled"),
  PATTERN("stale-ref", "is no longer on the page", "Unknown element reference", "replaced by the page"),
  PATTERN("not-visible", "is not visible", "has no visible area to hover"),
  PATTERN("occluded", "covered by", "no point inside the viewport", "clipped by", "cannot be clicked because it is inside"),
  PATTERN("disabled", "is disabled", "is read-only"),
  PATTERN("timeout", "timed out", "did not finish within", "Sandbox timed out", "has not finished loading after")
];

export function classifyError(error: unknown): ErrorClass {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : safeText(error);
  for (const [pattern, cls] of RULES) {
    if (pattern.test(message)) return cls;
  }
  return "unknown";
}

function safeText(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** One-line, model-facing next step for each class. */
export const NEXT_STEP: Record<ErrorClass, string> = {
  "stale-ref": "Take a fresh page_snapshot (or page_find) and act on the new references.",
  "not-visible": "The element may sit in a collapsed menu or inactive panel; open that first, then re-snapshot.",
  occluded: "Dismiss or click the covering element named in the error, or scroll the target into view.",
  disabled: "Fulfil whatever enables it (a required checkbox, a preceding field), then retry the same call.",
  "site-blocked": "This site is blocked by your site policy. Ask the user to allow it, or stop working on that site.",
  denied: "Do not retry the denied action. Ask the user what they would prefer instead.",
  timeout: "The page was still busy. Call page_wait (idle or a specific condition) and retry once.",
  "repeated-call": "Stop repeating this exact call. Re-observe, change approach, or report the blocker to the user.",
  cancelled: "The user stopped the run. End the step.",
  unknown: "Re-observe with page_snapshot and try a different approach."
};

/** Classes where one bounded retry after a re-observe is worthwhile. */
export const RETRYABLE: ReadonlySet<ErrorClass> = new Set<ErrorClass>([
  "timeout",
  "stale-ref",
  "not-visible",
  "occluded"
]);

export function isRetryable(class_: ErrorClass): boolean {
  return RETRYABLE.has(class_);
}

/** A ready-made error string: class first, so machine readers get the key. */
export function errorOf(class_: ErrorClass, detail?: string): string {
  return detail ? `${class_}: ${detail}` : class_;
}
