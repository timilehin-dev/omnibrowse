import type { Settings } from "../shared/types";

/** The pricing fields the cost math needs; a full Settings is assignable to it. */
export type CostSettings = Pick<Settings, "costPerMTokIn" | "costPerMTokOut" | "maxSpendPerRun">;

function sanitise(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Estimated cost of a run in the currency the settings are priced in
 * (cost-per-million-tokens). Both prices are optional; a missing or zero
 * price means the run is treated as "free" so the guardrail never fires.
 *
 * Lives in lib/ (not the panel) so both the panel's cost readout and the
 * agent loop's spend guardrail share one implementation.
 */
export function estimateCost(settings: CostSettings, promptTokens: number, completionTokens: number): number {
  const priceIn = sanitise(settings.costPerMTokIn);
  const priceOut = sanitise(settings.costPerMTokOut);
  const prompt = sanitise(promptTokens);
  const completion = sanitise(completionTokens);
  const total = (prompt / 1_000_000) * priceIn + (completion / 1_000_000) * priceOut;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/** The run's spend cap in the same currency; undefined/0 disables the guard. */
export function spendCap(settings: CostSettings): number {
  return sanitise(settings.maxSpendPerRun);
}

/** Human-facing cost label, shared by the panel readout and the loop's stop message. */
export function formatCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "free";
  if (value < 0.0001) return "<$0.0001";
  const decimals = value < 0.01 ? 4 : value < 1 ? 3 : 2;
  return `$${value.toFixed(decimals)}`;
}
