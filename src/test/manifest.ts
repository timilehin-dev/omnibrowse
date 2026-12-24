import assert from "node:assert/strict";
import { readChatView, readPanelCss } from "./panel-css";
import { readFileSync } from "node:fs";
import { readdirSync, statSync } from "node:fs";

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

function listFiles(root: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const path = `${root}/${entry}`;
    if (statSync(path).isDirectory()) out.push(...listFiles(path, ext));
    else if (entry.endsWith(ext)) out.push(path);
  }
  return out;
}

const manifest = JSON.parse(readFileSync("src/manifest.json", "utf8")) as { permissions: string[]; description: string };
const src = listFiles("src", ".ts")
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");

console.log("\nmanifest audit");

// The Web Store short description is the manifest `description` and is capped at
// 132 characters by Chrome. A manifest whose description grows past that fails
// the store upload, so pin the limit here rather than discovering it at release.
await check("the manifest description fits the 132-char Web Store limit", () => {
  const description = String(manifest.description ?? "");
  assert.ok(description.length > 0, "the manifest has a description");
  assert.ok(description.length <= 132, `description is ${description.length} chars, over the 132 limit`);
});

// Chrome renders the action icon from the per-size entries. Shipping the same
// 128px file for every slot made the 16px toolbar glyph soft, so pin both the
// declared set and the actual PNG dimensions.
await check("both manifests declare and ship every icon size", () => {
  const sizes = ["16", "32", "48", "128"];
  for (const file of ["src/manifest.json", "src/manifest.store.json"]) {
    const entry = JSON.parse(readFileSync(file, "utf8")) as {
      icons?: Record<string, string>;
      action?: { default_icon?: Record<string, string> };
    };
    assert.deepEqual(Object.keys(entry.icons ?? {}).sort(), [...sizes].sort(), `${file} icons`);
    assert.deepEqual(entry.action?.default_icon, entry.icons, `${file} action icons must match the icon set`);
    for (const size of sizes) {
      const name = entry.icons?.[size] ?? "";
      const png = readFileSync(`src/icons/${name}`);
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${name} is a PNG`);
      assert.equal(png.readUInt32BE(16), Number(size), `${name} width`);
      assert.equal(png.readUInt32BE(20), Number(size), `${name} height`);
    }
  }
});

// The four permissions that had no chrome.<ns> usage anywhere in src. They must
// stay out of the full manifest so a future feature cannot silently reintroduce
// a dead permission (which the Web Store review also rejects).
await check("no dead permissions remain in the full manifest", () => {
  for (const dead of ["sessions", "tabGroups", "webRequest", "identity"]) {
    assert.equal(manifest.permissions.includes(dead), false, `${dead} should not be in the manifest`);
  }
});

// Every permission that has a direct chrome namespace token must be referenced
// in the source. This is the guard that makes the audit mean something.
await check("every namespace-backed permission is used in src/", () => {
  const tokens: Record<string, string> = {
    tabs: "chrome.tabs",
    scripting: "chrome.scripting",
    storage: "chrome.storage",
    webNavigation: "chrome.webNavigation",
    alarms: "chrome.alarms",
    notifications: "chrome.notifications",
    contextMenus: "chrome.contextMenus",
    cookies: "chrome.cookies",
    history: "chrome.history",
    bookmarks: "chrome.bookmarks",
    downloads: "chrome.downloads",
    debugger: "chrome.debugger",
    offscreen: "chrome.offscreen",
    sidePanel: "chrome.sidePanel",
    browsingData: "chrome.browsingData",
    pageCapture: "chrome.pageCapture",
    readingList: "readingList",
    declarativeNetRequestWithHostAccess: "chrome.declarativeNetRequest"
  };

  // Special permissions with no chrome.<ns> API to reference: keep them here
  // and assert them by name so an accidental removal still fails the build.
  const special = ["activeTab", "unlimitedStorage", "clipboardRead", "clipboardWrite"];
  for (const permission of special) {
    assert.ok(manifest.permissions.includes(permission), `${permission} was accidentally dropped`);
  }

  for (const permission of manifest.permissions) {
    if (permission in tokens) {
      assert.ok(src.includes(tokens[permission]), `${permission} (${tokens[permission]}) is not referenced in src/`);
    }
  }
});

// The reduced store manifest is a strict subset: it may drop permissions but
// must never add one that the full manifest does not have.
await check("the store manifest is a subset of the full manifest", () => {
  const store = JSON.parse(readFileSync("src/manifest.store.json", "utf8")) as { permissions: string[] };
  for (const permission of store.permissions) {
    assert.ok(manifest.permissions.includes(permission), `store permission "${permission}" missing from the full manifest`);
  }
  assert.ok(!store.permissions.includes("debugger"), "store build must not request the debugger");
});

await check("a panel error never leaves a blank surface", () => {
  const main = readFileSync("src/panel/main.ts", "utf8");
  assert.match(main, /showFatal/);
  assert.match(main, /unhandledrejection/);
  assert.match(main, /app\.start\(\)\.catch\(showFatal\)/);
  const css = readPanelCss();
  assert.match(css, /\.fatal \{/);
});

await check("the panel exposes the sanitised diagnostics export", () => {
  const app = readFileSync("src/panel/app.ts", "utf8");
  assert.match(app, /Download diagnostics/);
  assert.match(app, /downloadDiagnostics\(\{ state: store\.get\(\) \}\)/);
  const diag = readFileSync("src/panel/diagnostics.ts", "utf8");
  assert.match(diag, /redactSecrets/);
  assert.equal(diag.includes("apiKey: settings.apiKey"), false, "the key must never be copied into the report");
});

await check("the step card fits five header cells in one row", () => {
  const css = readPanelCss();
  assert.match(css, /grid-template-columns:\s*10px auto minmax\(0, 1fr\) auto 6px/, "the step header must define all five columns");
  assert.match(css, /\.step-summary \{[^}]*text-overflow:\s*ellipsis/, "long step summaries truncate");
});

await check("view switching uses one compact tab row", () => {
  const app = readFileSync("src/panel/app.ts", "utf8");
  assert.match(app, /class: "view-tabs"/, "the header uses a tab row");
  assert.match(app, /class: "view-tab"/, "each notebook is a tab");
  assert.match(app, /actions\.setView\(item\.view\)/, "clicking a tab switches views");
  assert.doesNotMatch(app, /view-select/, "the old dropdown is gone");
  assert.doesNotMatch(app, /class: "notebooks"/, "no oversized second navigation");
  for (const view of ["history", "jobs", "ledger", "clippings", "rules", "settings"]) {
    assert.ok(app.includes(`view: "${view}"`), `${view} must be reachable`);
  }
});

await check("the field ledger bundles its type and hairline parts", () => {
  const css = readPanelCss();
  assert.match(css, /@font-face/, "bundled fonts are declared");
  assert.match(css, /\.view-tabs \{/, "the tab row is styled");
  assert.match(css, /\.msg-label \{/, "messages carry a margin label");
  assert.match(css, /\.activity-line \{/, "quiet mode has a ledger activity line");
  assert.match(css, /\.plan-strip \{/, "the durable plan has a margin strip");
  assert.doesNotMatch(css, /box-shadow/, "no floating card shadows");
  assert.doesNotMatch(css, /backdrop-filter/, "no glass surface");
});

await check("the panel is the only extension UI surface", () => {
  const html = readFileSync("src/panel/index.html", "utf8");
  assert.match(html, /panel\.js/);
  assert.match(html, /panel\.css/);
  const panel = readFileSync("src/panel/app.ts", "utf8");
  assert.doesNotMatch(panel, /getURL\("desk\.html"\)/, "no full-page desk is linked from the panel");
  const chat = readChatView();
  assert.match(chat, /renderMarkdown/, "the redesigned panel still renders rich chat content");
});

console.log(`\n${passed} manifest checks passed${process.exitCode ? " (with failures)" : ""}\n`);
