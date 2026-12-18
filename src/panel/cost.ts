import type { Settings } from "../shared/types";
import { estimateCost as estimate, formatCost as format } from "../lib/cost";

export function estimateCost(settings: Settings, promptTokens: number, completionTokens: number): number {
  return estimate(settings, promptTokens, completionTokens);
}

export function formatCost(value: number): string {
  return format(value);
}
