/**
 * Tool-surface fingerprint gate.
 *
 * The refactor contract froze the model-facing tool surface so structure work
 * could not quietly change what the model sees. Feature work may change that
 * surface deliberately; when it does, run `--write` and record the reason in
 * `docs/FINGERPRINT.md`. `--check` is part of `scripts/verify.mjs`.
 */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const BASELINE = "docs/fingerprint.json";
const ENTRY = `
import { DEFAULT_GROUPS, toOpenAITools, toolCatalogPrompt, toolPromptIndex } from "./src/tools/registry";
export const payload = {
  tools: toOpenAITools(DEFAULT_GROUPS),
  index: toolPromptIndex(DEFAULT_GROUPS),
  catalog: toolCatalogPrompt(DEFAULT_GROUPS)
};
`;

async function compute() {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: process.cwd(), sourcefile: "fingerprint.ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent"
  });
  const code = result.outputFiles?.[0]?.text;
  if (!code) throw new Error("fingerprint bundle produced no output");
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  const { payload } = await import(dataUrl);
  const json = JSON.stringify(payload);
  return { sha256: createHash("sha256").update(json).digest("hex"), bytes: Buffer.byteLength(json) };
}

const current = await compute();
const write = process.argv.includes("--write");
const check = process.argv.includes("--check") || !write;

if (write) {
  const baseline = {
    version: 1,
    baselineCommit: "3211f5f",
    updatedForCommit: process.argv.find((arg) => arg.startsWith("--commit="))?.slice("--commit=".length) ?? "working-tree",
    updatedAt: new Date().toISOString().slice(0, 10),
    sha256: current.sha256,
    bytes: current.bytes,
    coverage: [
      "toOpenAITools(DEFAULT_GROUPS)",
      "toolPromptIndex(DEFAULT_GROUPS)",
      "toolCatalogPrompt(DEFAULT_GROUPS)"
    ],
    reason: "Locator action fields and the system handoff op intentionally change the model-facing schemas; the pre-feature 3211f5f fingerprint is not a valid expectation for this surface."
  };
  await writeFile(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`wrote ${BASELINE}: ${current.sha256}`);
}

if (check) {
  const baseline = JSON.parse(await readFile(BASELINE, "utf8"));
  if (baseline.sha256 !== current.sha256) {
    console.error(`fingerprint changed: expected ${baseline.sha256}, got ${current.sha256}`);
    console.error("If this is deliberate, run: node scripts/fingerprint.mjs --write --commit=<hash>");
    console.error("Then explain the surface change in docs/FINGERPRINT.md.");
    process.exit(1);
  }
  console.log(`fingerprint equal: True (${current.sha256})`);
}
