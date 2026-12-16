import type { Settings } from "../shared/types";
import { estimateCost as estimate, formatCost as format } from "../lib/cost";

export function estimateCost(settings: Settings, promptTokens: number, completionTokens: number): number {
  return estimate(settings, promptTokens, completionTokens);
}

export function formatCost(value: number): string {
  return format(value);
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${trimZero((value / 1000).toFixed(1))}k`;
  return `${trimZero((value / 1_000_000).toFixed(1))}M`;
}

function trimZero(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}
