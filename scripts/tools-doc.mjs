/**
 * Generate `docs/TOOLS.md` from the tool registry.
 *
 * The renderer lives in `src/tools/docs.ts` and imports `MODEL_TOOLS`,
 * `OPS_MAP`, `DEFAULT_GROUPS` and `GROUP_INFO`, so the registry is the only
 * source of truth. Bundle it with esbuild like the other scripts, then either
 * write the file or, with `--check`, fail when it is missing or stale.
 *
 * Usage:
 *   node scripts/tools-doc.mjs          # write docs/TOOLS.md
 *   node scripts/tools-doc.mjs --check  # exit 1 when the file is stale
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const check = process.argv.includes("--check");
const BUNDLE = ".tmp/tools-doc.mjs";
const PATH = "docs/TOOLS.md";

await mkdir(".tmp", { recursive: true });
await esbuild.build({
  entryPoints: ["src/tools/docs.ts"],
  outfile: BUNDLE,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  logLevel: "warning"
});

const docs = await import(pathToFileURL(`${process.cwd()}/${BUNDLE}`).href);
const rendered = docs.renderToolsDoc();

if (!check) {
  await mkdir("docs", { recursive: true });
  await writeFile(PATH, rendered);
  console.log(`wrote ${PATH}`);
  process.exit(0);
}

let current = null;
try {
  current = await readFile(PATH, "utf8");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

const status = docs.toolsDocStatus(current);
if (!status.ok) {
  console.error(`${PATH} is ${status.reason}. Run: node scripts/tools-doc.mjs`);
  process.exit(1);
}
console.log(`${PATH} is up to date`);
