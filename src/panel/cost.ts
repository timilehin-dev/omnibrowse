import type { Settings } from "../shared/types";

function sanitise(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function estimateCost(settings: Settings, promptTokens: number, completionTokens: number): number {
  const priceIn = sanitise(settings.costPerMTokIn);
  const priceOut = sanitise(settings.costPerMTokOut);
  const prompt = sanitise(promptTokens);
  const completion = sanitise(completionTokens);
  const total = (prompt / 1_000_000) * priceIn + (completion / 1_000_000) * priceOut;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

export function formatCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "free";
  if (value < 0.0001) return "<$0.0001";
  const decimals = value < 0.01 ? 4 : value < 1 ? 3 : 2;
  return `$${value.toFixed(decimals)}`;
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
