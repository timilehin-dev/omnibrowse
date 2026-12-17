import assert from "node:assert/strict";
import { budgetLine } from "../runtime/budget";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

console.log("\nbudget: the remaining-budget line");

await check("with no spend cap set, only the step line is shown", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 }, remainingSteps: 5, spent: 0, maxSteps: 30 });
  assert.equal(line.kind, "steps");
  assert.match(line.line, /5 steps? left of 30/);
});

await check("with a cap and prices, the remaining spend is folded in", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 1, costPerMTokOut: 1, maxSpendPerRun: 0.05 }, remainingSteps: 5, spent: 0.03, maxSteps: 30 });
  assert.equal(line.kind, "steps-spend");
  assert.match(line.line, /0\.02/); // 0.05 cap - 0.03 spent
  assert.match(line.line, /0\.03/); // the spent figure
});

await check("an exhausted step budget yields no line", () => {
  const line = budgetLine({ settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 }, remainingSteps: 0, spent: 0, maxSteps: 30 });
  assert.equal(line.kind, "none");
  assert.equal(line.line, "");
});

await check("the remaining context tokens ride on the line when known", () => {
  const plain = budgetLine({
    settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 },
    remainingSteps: 5,
    spent: 0,
    maxSteps: 30,
    remainingTokens: 12_400
  });
  assert.match(plain.line, /5 steps? left of 30/);
  assert.match(plain.line, /about 12400 context tokens left/);

  const capped = budgetLine({
    settings: { costPerMTokIn: 1, costPerMTokOut: 1, maxSpendPerRun: 0.05 },
    remainingSteps: 2,
    spent: 0.03,
    maxSteps: 30,
    remainingTokens: 800
  });
  assert.equal(capped.kind, "steps-spend");
  assert.match(capped.line, /0\.02/);
  assert.match(capped.line, /about 800 context tokens left/);

  const none = budgetLine({
    settings: { costPerMTokIn: 0, costPerMTokOut: 0, maxSpendPerRun: 0 },
    remainingSteps: 5,
    spent: 0,
    maxSteps: 30,
    remainingTokens: 0
  });
  assert.doesNotMatch(none.line, /context tokens/);
});

console.log(`\n${passed} budget checks passed${process.exitCode ? " (with failures)" : ""}\n`);
