import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CACHE = path.join(process.env.LOCALAPPDATA ?? "", "npm-cache", "_cacache");
const INDEX = path.join(CACHE, "index-v5");
const ROOT = path.resolve(import.meta.dirname, "..");

const WANTED = [
  ["typescript", "5.9.3"],
  ["esbuild", "0.25.12"],
  ["@esbuild/win32-x64", "0.25.12"],
  ["@types/chrome", "0.0.287"]
];

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function findIntegrity(spec) {
  if (!fs.existsSync(INDEX)) return null;
  for (const file of walk(INDEX)) {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes(spec)) continue;
      const start = line.indexOf("{");
      if (start < 0) continue;
      try {
        const parsed = JSON.parse(line.slice(start));
        if (parsed.integrity) return parsed.integrity;
      } catch {
        /* malformed cache line */
      }
    }
  }
  return null;
}

function install(name, version) {
  const base = name.split("/").pop();
  const spec = `${name}/-/${base}-${version}.tgz`;
  const integrity = findIntegrity(spec);
  if (!integrity) {
    console.log(`missing from cache: ${name}@${version}`);
    return false;
  }
  const [algo, hash] = integrity.split("-");
  const hex = Buffer.from(hash, "base64").toString("hex");
  const source = path.join(CACHE, "content-v2", algo, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  if (!fs.existsSync(source)) {
    console.log(`cached content missing: ${name}@${version}`);
    return false;
  }

  const target = path.join(ROOT, "node_modules", name);
  fs.mkdirSync(target, { recursive: true });
  const tmp = path.join(ROOT, "node_modules", `.vendor-${base}.tgz`);
  fs.copyFileSync(source, tmp);
  try {
    execFileSync("tar", ["-xzf", tmp, "-C", target, "--strip-components=1"], { stdio: "inherit" });
  } catch (error) {
    console.log(`extract failed for ${name}: ${String(error)}`);
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  console.log(`vendored ${name}@${version}`);
  return true;
}

let count = 0;
for (const [name, version] of WANTED) {
  if (install(name, version)) count += 1;
}
console.log(`\n${count}/${WANTED.length} packages vendored into node_modules/`);
if (count < WANTED.length) {
  console.log("Some packages were unavailable. Run `npm install` with network access instead.");
}
