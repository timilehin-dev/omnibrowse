import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sizes = [16, 32, 48, 128];
const candidates = [
  process.env.CHROMIUM_PATH,
  process.env.CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable"
].filter(Boolean);
const browser = candidates.find((candidate) => existsSync(candidate));
if (!browser) {
  console.error(`gen-icon: Chromium not found. Set CHROMIUM_PATH. Looked at: ${candidates.join(", ")}`);
  process.exit(1);
}

const svgPath = join(root, "src/icons/icon.svg");
const scratch = mkdtempSync(join(tmpdir(), "omnibrowse-icon-"));
const page = join(scratch, "icon.html");
writeFileSync(
  page,
  `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100%;height:100%}</style><img src="${pathToFileURL(svgPath).href}" alt="">`
);

try {
  for (const size of sizes) {
    const shot = join(scratch, `icon-${size}.png`);
    const run = spawnSync(
      browser,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-color-profile=srgb",
        "--default-background-color=00000000",
        "--virtual-time-budget=1000",
        `--window-size=${size},${size}`,
        `--screenshot=${shot}`,
        pathToFileURL(page).href
      ],
      { encoding: "utf8", timeout: 60_000 }
    );
    if (run.status !== 0 || !existsSync(shot)) {
      throw new Error(`Chromium failed for ${size}px: ${(run.stderr || run.stdout || "").trim()}`);
    }
    const png = readFileSync(shot);
    if (png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error(`${size}px output is not a PNG`);
    if (png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size) {
      throw new Error(`${size}px output is ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`);
    }
    writeFileSync(join(root, `src/icons/icon-${size}.png`), png);
    console.log(`wrote src/icons/icon-${size}.png (${png.length} bytes)`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
