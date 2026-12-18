import { db } from "../lib/db";

/**
 * A durable, resumable plan for one chat.
 *
 * The plan is the recovery anchor for multi-step work: the model writes a
 * sub-goal checklist up front, ticks items as it goes, and if the run is
 * interrupted (host restart, budget, a cancelled task) the checklist survives
 * in the key-value store and is re-injected on resume, so the agent knows
 * exactly where it left off instead of re-planning from scratch.
 *
 * It lives in the `kv` store under `plan:<chatId>` — one row, no schema
 * migration, the same trick the standing documents use.
 */

export type PlanItemStatus = "pending" | "done" | "skipped" | "obsolete";

export type PlanItem = {
  id: string;
  text: string;
  status: PlanItemStatus;
  note?: string;
  /** What must be true before this item can be worked on. */
  precondition?: string;
  /** What was observed/verified that proves the item is done. */
  evidence?: string;
  /** Why the item was skipped or is blocked. */
  blocker?: string;
  updatedAt: number;
};

export type Plan = {
  chatId: string;
  goal: string;
  items: PlanItem[];
  updatedAt: number;
};

const KEY_PREFIX = "plan:";
const keyFor = (chatId: string) => `${KEY_PREFIX}${chatId}`;

/** How many items the injected block can carry before it clamps. */
const MAX_INJECTED_ITEMS = 15;
const ITEM_TEXT_MAX = 100;
const ITEM_META_MAX = 60;
const GOAL_MAX = 160;

function itemText(text: string): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > ITEM_TEXT_MAX ? `${clean.slice(0, ITEM_TEXT_MAX - 1)}…` : clean;
}

function itemMeta(label: string, value: string | undefined): string | null {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return `${label}: ${clean.length > ITEM_META_MAX ? `${clean.slice(0, ITEM_META_MAX - 1)}…` : clean}`;
}

/** Compact parenthetical with the item's note, precondition, evidence and blocker. */
function itemAnnotation(item: PlanItem): string {
  const parts = [
    item.note ? item.note.replace(/\s+/g, " ").trim().slice(0, 40) : "",
    itemMeta("needs", item.precondition),
    itemMeta("evidence", item.evidence),
    itemMeta("blocker", item.blocker)
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

export async function loadPlan(chatId: string): Promise<Plan | null> {
  const row = await db.get<{ key: string; value: Plan }>("kv", keyFor(chatId));
  return row?.value ?? null;
}

export async function savePlan(plan: Plan): Promise<Plan> {
  const next: Plan = {
    chatId: plan.chatId,
    goal: String(plan.goal ?? "").trim(),
    items: plan.items,
    updatedAt: Date.now()
  };
  await db.put("kv", { key: keyFor(plan.chatId), value: next });
  return next;
}

export async function clearPlan(chatId: string): Promise<void> {
  await db.delete("kv", keyFor(chatId));
}

/** The next item the model should work on, in the order it was listed. */
export function nextPending(plan: Plan): PlanItem | null {
  return plan.items.find((item) => item.status === "pending") ?? null;
}

/**
 * Progress over the *actionable* items only: obsolete sub-goals were dropped
 * on purpose (stale after a re-plan or a resume) and are not counted as
 * remaining work, so the injected block reports the honest "X of Y left".
 */
export function planProgress(plan: Plan): { done: number; total: number; obsolete: number } {
  const actionable = plan.items.filter((item) => item.status !== "obsolete");
  const total = actionable.length;
  const done = actionable.filter((item) => item.status === "done").length;
  const obsolete = plan.items.length - actionable.length;
  return { done, total, obsolete };
}

/**
 * A single plan-revision operation. Applied on resume: after a restart the
 * agent can drop a stale sub-goal (obsolete), split one into several, or
 * reorder the list — instead of blindly re-running items that no longer fit.
 */
export type PlanRevision =
  | { op: "obsolete"; ids: string[] }
  | { op: "split"; id: string; into: string[] }
  | { op: "reorder"; order: string[] };

/**
 * Return a new plan with the revision applied. Pure, and total over the
 * listed ids: an unknown id is ignored, so a revision can never throw or
 * lose the items it does not mention. Split replaces one item with N new
 * pending items in place; obsolete flips listed items to `obsolete`; reorder
 * moves the listed ids to the front in the given order, leaving the rest in
 * their relative order.
 */
export function revisePlan(plan: Plan, revision: PlanRevision): Plan {
  const now = Date.now();
  let items: PlanItem[];

  switch (revision.op) {
    case "obsolete": {
      const ids = new Set(revision.ids);
      items = plan.items.map((item) =>
        ids.has(item.id) && item.status === "pending"
          ? { ...item, status: "obsolete", updatedAt: now }
          : item
      );
      break;
    }
    case "split": {
      const target = plan.items.find((item) => item.id === revision.id);
      if (!target || revision.into.length === 0) return plan;
      items = plan.items.flatMap((item) => {
        if (item.id !== revision.id) return [item];
        return revision.into.map((text, index) => ({
          id: `${revision.id}.${index + 1}`,
          text,
          status: "pending" as const,
          note: target.note,
          updatedAt: now
        }));
      });
      break;
    }
    case "reorder": {
      const want = revision.order;
      const seen = new Set<string>();
      const head: PlanItem[] = [];
      for (const id of want) {
        if (seen.has(id)) continue;
        seen.add(id);
        const match = plan.items.find((item) => item.id === id);
        if (match) head.push(match);
      }
      const tail = plan.items.filter((item) => !seen.has(item.id));
      items = [...head, ...tail];
      break;
    }
  }

  return { ...plan, items, updatedAt: now };
}

/**
 * A compact, bounded block for injection into the fresh context. It shows the
 * goal, the checklist with per-item state, and the item to work on next.
 * Empty string when there is no plan, so callers can pass it through as-is.
 */
export function planBlock(plan: Plan | null): string {
  if (!plan || plan.items.length === 0) return "";

  const { done, total } = planProgress(plan);
  const next = nextPending(plan);
  const lines: string[] = [];
  const { obsolete } = planProgress(plan);
  if (plan.goal) lines.push(`Goal: ${plan.goal.replace(/\s+/g, " ").trim().slice(0, GOAL_MAX)}`);
  lines.push(`Progress: ${done}/${total} sub-goals done.`);

  for (const item of plan.items.slice(0, MAX_INJECTED_ITEMS)) {
    const mark =
      item.status === "done" ? "x" : item.status === "skipped" ? "-" : item.status === "obsolete" ? "X" : " ";
    lines.push(`[${mark}] ${itemText(item.text)}${itemAnnotation(item)}`);
  }
  if (plan.items.length > MAX_INJECTED_ITEMS) {
    lines.push(`…${plan.items.length - MAX_INJECTED_ITEMS} more sub-goals.`);
  }
  if (obsolete > 0) {
    lines.push(`${obsolete} sub-goal${obsolete === 1 ? "" : "s"} dropped as obsolete — do not retry them.`);
  }
  if (next) {
    lines.push(`Next: ${itemText(next.text)}`);
  }
  return lines.join("\n");
}
