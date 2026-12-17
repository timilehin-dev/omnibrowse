/**
 * Budget awareness for the prompt.
 *
 * A long run should know how much it has left so it can finish, checkpoint or
 * hand back a partial result deliberately instead of running out mid-task.
 * This builds one compact line from the run's remaining steps and, when the
 * spend cap and per-million prices are set, its remaining estimated spend.
 * Both halves are optional and off-safe: a missing value is simply omitted, so
 * a run with no cap configured gets only the step line (or nothing).
 */

import { spendCap, formatCost } from "../lib/cost";
import type { Settings } from "../shared/types";

export type BudgetLine =
  | { kind: "none"; line: string }
  | { kind: "steps"; line: string }
  | { kind: "steps-spend"; line: string; spend: string };

export function budgetLine(input: {
  settings: Pick<Settings, "costPerMTokIn" | "costPerMTokOut" | "maxSpendPerRun">;
  remainingSteps: number;
  spent: number;
  maxSteps: number;
}): BudgetLine {
  const remaining = Math.max(0, input.remainingSteps);
  if (remaining <= 0) return { kind: "none", line: "" };

  const stepPart = `${remaining} step${remaining === 1 ? "" : "s"} left of ${input.maxSteps}`;

  const cap = spendCap(input.settings);
  if (!Number.isFinite(cap) || cap <= 0) {
    return { kind: "steps", line: `You have ${stepPart}.` };
  }

  const remainingSpend = Math.max(0, cap - input.spent);
  return {
    kind: "steps-spend",
    line: `You have ${stepPart}; about ${formatCost(remainingSpend)} of spend budget remains (${formatCost(input.spent)} used of ${formatCost(cap)}). Finish, checkpoint or hand back a partial result before it runs out.`,
    spend: formatCost(remainingSpend)
  };
}
