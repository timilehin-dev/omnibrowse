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

export type PlanItemStatus = "pending" | "done" | "skipped";

export type PlanItem = {
  id: string;
  text: string;
  status: PlanItemStatus;
  note?: string;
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
const GOAL_MAX = 160;

function itemText(text: string): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > ITEM_TEXT_MAX ? `${clean.slice(0, ITEM_TEXT_MAX - 1)}…` : clean;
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

export function planProgress(plan: Plan): { done: number; total: number } {
  const total = plan.items.length;
  const done = plan.items.filter((item) => item.status === "done").length;
  return { done, total };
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
  if (plan.goal) lines.push(`Goal: ${plan.goal.replace(/\s+/g, " ").trim().slice(0, GOAL_MAX)}`);
  lines.push(`Progress: ${done}/${total} sub-goals done.`);

  for (const item of plan.items.slice(0, MAX_INJECTED_ITEMS)) {
    const mark = item.status === "done" ? "x" : item.status === "skipped" ? "-" : " ";
    const note = item.note ? ` (${item.note.slice(0, 40)})` : "";
    lines.push(`[${mark}] ${itemText(item.text)}${note}`);
  }
  if (plan.items.length > MAX_INJECTED_ITEMS) {
    lines.push(`…${plan.items.length - MAX_INJECTED_ITEMS} more sub-goals.`);
  }
  if (next) {
    lines.push(`Next: ${itemText(next.text)}`);
  }
  return lines.join("\n");
}
