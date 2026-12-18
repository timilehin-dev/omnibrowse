/**
 * Fixture-driven evaluation runner.
 *
 * Bundles the reusable harness (`src/test/eval-harness.ts`), runs the named
 * fixtures through the real AgentSession loop with a fake `fetch` and fake RPC,
 * and prints a stable JSON scoreboard. No network, no Chrome, no new
 * dependencies. Baselines live under `.tmp/` and are never committed.
 *
 * Usage:
 *   node scripts/eval.mjs                       # run all fixtures, print JSON
 *   node scripts/eval.mjs --write-baseline      # also write .tmp/eval-baseline.json
 *   node scripts/eval.mjs --compare             # diff against the baseline (elapsed ignored)
 *   node scripts/eval.mjs --filter read         # only fixtures tagged "read"
 *   node scripts/eval.mjs --replay run.json     # score a recorded event log
 *
 * Exit codes: 0 ok; 1 harness error, a fixture that missed its expectation, a
 * baseline diff, or an unreadable replay file; 2 usage error or a missing
 * baseline for --compare.
 */
import { mkdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const LATEST = ".tmp/eval-latest.json";
const BASELINE = ".tmp/eval-baseline.json";
const BUNDLE = ".tmp/eval-harness.mjs";

function usage(stream = process.stdout) {
  stream.write(
    [
      "usage: node scripts/eval.mjs [--write-baseline] [--compare] [--filter <tag>] [--replay <file>]",
      "",
      "  --write-baseline   write the current report to .tmp/eval-baseline.json",
      "  --compare          diff the current report against that baseline (elapsedMs ignored)",
      "  --filter <tag>     run only fixtures carrying the tag",
      "  --replay <file>    score a JSON event log instead of running fixtures"
    ].join("\n") + "\n"
  );
}

function fail(message, code = 2) {
  console.error(`eval: ${message}`);
  process.exit(code);
}

const options = { writeBaseline: false, compare: false, filter: null, replay: null };
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  }
  if (arg === "--write-baseline" || arg === "--update-baseline") {
    options.writeBaseline = true;
    continue;
  }
  if (arg === "--compare") {
    options.compare = true;
    continue;
  }
  if (arg === "--filter" || arg.startsWith("--filter=")) {
    const value = arg === "--filter" ? argv[++index] : arg.slice("--filter=".length);
    if (!value || value.startsWith("--")) fail("--filter needs a tag");
    options.filter = value;
    continue;
  }
  if (arg === "--replay" || arg.startsWith("--replay=")) {
    const value = arg === "--replay" ? argv[++index] : arg.slice("--replay=".length);
    if (!value || value.startsWith("--")) fail("--replay needs a file");
    options.replay = value;
    continue;
  }
  fail(`unknown argument ${arg}`);
}

if (options.replay && (options.writeBaseline || options.compare || options.filter)) {
  fail("--replay cannot be combined with --write-baseline, --compare or --filter");
}
if (options.filter && (options.writeBaseline || options.compare)) {
  fail("--filter cannot be combined with baseline operations; run the full suite for those");
}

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

if (options.replay) {
  let raw;
  try {
    raw = await readFile(options.replay, "utf8");
  } catch (error) {
    fail(`cannot read replay file ${options.replay}: ${error instanceof Error ? error.message : String(error)}`, 1);
  }
  let metrics;
  try {
    metrics = harness.replayRun(raw);
  } catch (error) {
    fail(`invalid replay log: ${error instanceof Error ? error.message : String(error)}`, 1);
  }
  const report = harness.buildReport([metrics]);
  process.stdout.write(harness.formatReport(report));
  if (!metrics.matchesExpectation) {
    console.error(
      `eval: replay ${metrics.name} did not match its expectation (status ${metrics.status}, expected ${metrics.expectedStatus}` +
        `${metrics.missingTools.length ? `, missing tools ${metrics.missingTools.join(",")}` : ""})`
    );
    process.exit(1);
  }
  process.exit(0);
}

const fixtures = options.filter
  ? harness.EVAL_FIXTURES.filter((fixture) => fixture.tags.includes(options.filter))
  : harness.EVAL_FIXTURES;
if (options.filter && fixtures.length === 0) {
  fail(`no fixtures tagged "${options.filter}"`, 1);
}

let run;
try {
  run = await harness.runEvalSuite(fixtures);
} catch (error) {
  console.error(`eval harness error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}

const { report, harnessError, mismatch } = run;

process.stdout.write(harness.formatReport(report));

await harness.writeBaseline(LATEST, report);

let code = 0;

if (options.writeBaseline) {
  await harness.writeBaseline(BASELINE, report);
  console.error(`\neval: wrote baseline ${BASELINE}`);
}

if (options.compare) {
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
    code = 1;
  }
}

if (harnessError) {
  console.error("\neval: harness error (a fixture threw)");
  code = 1;
}
if (mismatch) {
  console.error("\neval: a fixture did not match its expected status, tools or step limit");
  code = 1;
}

process.exit(code);
