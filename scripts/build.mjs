import * as esbuild from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const read = (path) => readFile(path, "utf8");
const write = (path, text) => writeFile(path, text);

const watch = process.argv.includes("--watch");
const store = process.argv.includes("--store");
const outdir = store ? "dist-store" : "dist";
const manifestSrc = store ? "src/manifest.store.json" : "src/manifest.json";

const shared = {
  bundle: true,
  target: "chrome116",
  format: "esm",
  platform: "browser",
  logLevel: "info",
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  legalComments: "none"
};

const entries = [
  { entryPoints: ["src/panel/main.ts"], outfile: `${outdir}/panel.js`, ...shared },
  { entryPoints: ["src/background/service-worker.ts"], outfile: `${outdir}/service-worker.js`, ...shared },
  { entryPoints: ["src/content/bridge.ts"], outfile: `${outdir}/content.js`, ...shared, format: "iife" },
  { entryPoints: ["src/offscreen/offscreen.ts"], outfile: `${outdir}/offscreen.js`, ...shared },
  { entryPoints: ["src/sandbox/runner.ts"], outfile: `${outdir}/sandbox.js`, ...shared, format: "iife" }
];

/** Concatenate the stylesheet parts in the order index.css declares them. */
async function readStyleSheet() {
  const index = await read("src/panel/styles/index.css");
  const parts = [];
  for (const match of index.matchAll(/@import "\.\/(.+?)\.css";/g)) {
    parts.push(await read(`src/panel/styles/${match[1]}.css`));
  }
  return parts.join("\n");
}

async function copyStatic() {
  await mkdir(outdir, { recursive: true });
  await cp(manifestSrc, `${outdir}/manifest.json`);
  await cp("src/panel/index.html", `${outdir}/panel.html`);
  await write(`${outdir}/panel.css`, await readStyleSheet());
  await cp("src/offscreen/offscreen.html", `${outdir}/offscreen.html`);
  await cp("src/sandbox/sandbox.html", `${outdir}/sandbox.html`);
  await cp("src/panel/fonts", `${outdir}/fonts`, { recursive: true });
  for (const size of [16, 32, 48, 128]) await cp(`src/icons/icon-${size}.png`, `${outdir}/icon-${size}.png`);
}

async function verify() {
  const manifest = JSON.parse(await readFile(`${outdir}/manifest.json`, "utf8"));
  const referenced = [
    manifest.background?.service_worker,
    manifest.side_panel?.default_path,
    ...(manifest.content_scripts ?? []).flatMap((cs) => cs.js ?? [])
  ].filter(Boolean);

  for (const file of referenced) {
    await readFile(`${outdir}/${file}`);
  }
  if (!manifest.permissions?.includes("sidePanel")) {
    throw new Error("manifest is missing the sidePanel permission");
  }
  const html = await readFile(`${outdir}/panel.html`, "utf8");
  for (const asset of ["panel.js", "panel.css"]) {
    if (!html.includes(asset)) throw new Error(`panel.html does not reference ${asset}`);
  }
}

async function main() {
  await rm(outdir, { recursive: true, force: true });
  await copyStatic();

  if (watch) {
    const contexts = await Promise.all(entries.map((entry) => esbuild.context(entry)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    await verify();
    console.log("watching — reload the extension after each build");
    return;
  }

  await Promise.all(entries.map((entry) => esbuild.build(entry)));
  await verify();
  const manifest = JSON.parse(await readFile(`${outdir}/manifest.json`, "utf8"));
  await writeFile(
    `${outdir}/build-info.json`,
    JSON.stringify({ builtAt: new Date().toISOString(), version: manifest.version, profile: store ? "store" : "full" }, null, 2)
  );
  console.log(`built ${manifest.name} ${manifest.version} (${store ? "store" : "full"}) -> ${outdir}/`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
