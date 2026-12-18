/**
 * Phase-0 evaluation runner.
 *
 * Bundles the reusable harness (`src/test/eval-harness.ts`) and runs its fixed
 * task set through the real AgentSession loop with a fake `fetch` and fake RPC.
 * No network, no Chrome, no new dependencies. Prints a JSON report to stdout and
 * writes baselines under `.tmp/` (never committed).
 *
 * Usage:
 *   node scripts/eval.mjs                  # run, print JSON, write .tmp/eval-latest.json
 *   node scripts/eval.mjs --write-baseline # also (re)write .tmp/eval-baseline.json
 *   node scripts/eval.mjs --compare        # diff the run against the baseline
 *
 * Exit codes: 0 ok; 1 harness error or a scenario that missed its expectation;
 * 2 the baseline is missing or unreadable for --compare.
 */
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const LATEST = ".tmp/eval-latest.json";
const BASELINE = ".tmp/eval-baseline.json";
const BUNDLE = ".tmp/eval-harness.mjs";

const args = new Set(process.argv.slice(2));
if (args.has("--help") || args.has("-h")) {
  console.log("usage: node scripts/eval.mjs [--write-baseline] [--compare]");
  process.exit(0);
}

const writeBaseline = args.has("--write-baseline") || args.has("--update-baseline");
const compare = args.has("--compare");

await mkdir(".tmp", { recursive: true });

await esbuild.build({
  entryPoints: ["src/test/eval-harness.ts"],
  outfile: BUNDLE,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  logLevel: "warning"
});

const harness = await import(pathToFileURL(`${process.cwd()}/${BUNDLE}`).href);

let run;
try {
  run = await harness.runEvalSuite();
} catch (error) {
  console.error(`eval harness error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}

const { report, harnessError, mismatch } = run;

process.stdout.write(harness.formatReport(report));

await harness.writeBaseline(LATEST, report);

if (writeBaseline) {
  await harness.writeBaseline(BASELINE, report);
  console.error(`\neval: wrote baseline ${BASELINE}`);
}

if (compare) {
  const baseline = await harness.readBaseline(BASELINE);
  if (!baseline) {
    console.error(`\neval: no baseline at ${BASELINE}; run with --write-baseline first`);
    process.exit(2);
  }
  const diff = harness.compareReports(baseline, report);
  if (diff.equal) {
    console.error("\neval: matches baseline");
  } else {
    console.error("\neval: differs from baseline (elapsedMs is ignored)");
    for (const line of diff.lines) console.error(`  ${line}`);
  }
}

if (harnessError) {
  console.error("\neval: harness error (a scenario threw)");
  process.exit(1);
}
if (mismatch) {
  console.error("\neval: a scenario did not match its expected terminal status");
  process.exit(1);
}
