/**
 * One-command verification gate: typecheck, generated tool docs, full build,
 * store build, and the whole test suite. Fails fast and exits non-zero on the
 * first problem.
 *
 * Runs as a single node process with child invocations, so it works on any
 * platform without depending on node_modules/.bin shims being on PATH.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function step(name, fn) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const startedAt = Date.now();
  const ok = fn();
  if (!ok) {
    console.error(`\nFAIL: ${name}`);
    process.exit(1);
  }
  console.log(`ok: ${name} (${Math.round((Date.now() - startedAt) / 1000)}s)`);
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  return result.status === 0;
}

step("typecheck", () => {
  const ts = require("typescript");
  const raw = readFileSync("tsconfig.json", "utf8");
  const parsed = JSON.parse(raw);
  // Resolve relative to the tsconfig directory, as tsc does.
  const config = ts.parseJsonConfigFileContent(parsed, ts.sys, process.cwd());
  const program = ts.createProgram(config.fileNames, config.options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    for (const diagnostic of diagnostics.slice(0, 40)) {
      const file = diagnostic.file ? `${diagnostic.file.fileName}` : "";
      console.error(`${file} -> ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
    }
    console.error(`${diagnostics.length} typecheck error(s)`);
    return false;
  }
  console.log("0 typecheck errors");
  return true;
});

step("tools docs", () => runNode(["scripts/tools-doc.mjs", "--check"]));

step("tool fingerprint", () => runNode(["scripts/fingerprint.mjs", "--check"]));

step("build full", () => runNode(["scripts/build.mjs"]));

step("build store", () => runNode(["scripts/build.mjs", "--store"]));

step("tests", () => runNode(["scripts/test.mjs"]));

console.log("\nverify: all gates passed (typecheck, tool docs, fingerprint, full build, store build, tests)");
