// Isolation audit: run every registered test suite in its own fresh node
// process (no leaked globals from the ~30-suite full runner). Any suite that
// passes in the full gate but fails here is order-dependent - it would
// false-fail in isolated CI. This is the class of wart loop.ts had (and
// now guards against).
const esbuild = require("esbuild");
const { rm } = require("fs/promises");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const raw = fs.readFileSync("scripts/test.mjs", "utf8");
const suites = [...raw.matchAll(/"(src\/test\/[\w-]+\.ts)"/g)].map((m) => m[1]);

(async () => {
  await rm(".tmp", { recursive: true, force: true });
  const results = [];
  for (const suite of suites) {
    const outfile = `.tmp/iso-${suite.split("/").pop().replace(".ts", ".mjs")}`;
    await esbuild.build({
      entryPoints: [suite],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      logLevel: "silent"
    });
    let exit = 0;
    try {
      execFileSync(process.execPath, [outfile], { stdio: "pipe" });
    } catch (e) {
      exit = e.status ?? 1;
    }
    results.push({ suite, exit });
  }
  const bad = results.filter((r) => r.exit !== 0);
  console.log(`suites: ${results.length}  isolated-fails: ${bad.length}`);
  for (const r of bad) console.log(`  FAIL ${r.suite}  (exit ${r.exit})`);
  if (bad.length === 0) console.log("  all suites pass in isolation");
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
