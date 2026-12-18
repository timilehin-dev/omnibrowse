import assert from "node:assert/strict";
import { TOOL_BY_NAME } from "../tools/registry";
import {
  lastSnapshotVersion,
  observeAfter,
  resetObservedSnapshots,
  shouldEscalateToScreenshot,
  snapshotOf
} from "../tools/defs/helpers";
import type { SnapshotNode } from "../shared/types";
import type { ToolContext } from "../tools/defs";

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

const screenshot = TOOL_BY_NAME.get("page_screenshot");
assert.ok(screenshot, "page_screenshot is registered");

const HINT = "Text diff is empty; call page_screenshot only if visual confirmation matters.";

type Page = { url: string; title: string; nodes: SnapshotNode[]; version?: number };

const page: Page = { url: "https://example.test/", title: "Example", nodes: [] };

let lastWalk: { version: number; mode: string; max: number } | undefined;
let walks = 0;
let captures = 0;

function reset(): void {
  resetObservedSnapshots();
  page.url = "https://example.test/";
  page.nodes = [];
  page.version = undefined;
  lastWalk = undefined;
  walks = 0;
  captures = 0;
}

function node(ref: string, role: string, name: string): SnapshotNode {
  return { ref, role, name, depth: 0, flags: [] };
}

const ctx = {
  settings: { vision: false },
  rpc: async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "page.info") return { id: 21, title: page.title, url: page.url };
    if (method === "page.screenshot") {
      captures += 1;
      return { dataUrl: "data:image/png;base64,AAAA", tabId: 21 };
    }
    if (method === "page.op") {
      if (params.op === "wait") return { result: { satisfied: true, elapsedMs: 1 } };
      if (params.op === "snapshot") {
        const payload = (params.payload ?? {}) as Record<string, unknown>;
        const version = page.version;
        if (
          typeof version === "number" &&
          payload.force !== true &&
          payload.sinceVersion === version &&
          lastWalk?.version === version &&
          lastWalk.mode === payload.mode &&
          lastWalk.max === payload.max
        ) {
          return {
            result: {
              nodes: [],
              total: 0,
              truncated: false,
              url: page.url,
              title: page.title,
              version,
              unchanged: true,
              generation: 1
            }
          };
        }
        walks += 1;
        if (typeof version === "number") {
          lastWalk = { version, mode: String(payload.mode), max: Number(payload.max) };
        }
        return {
          result: {
            nodes: page.nodes,
            total: page.nodes.length,
            truncated: false,
            url: page.url,
            title: page.title,
            ...(typeof version === "number" ? { version } : {})
          }
        };
      }
    }
    throw new Error(`unexpected rpc ${method}`);
  }
} as unknown as ToolContext;

async function capture(args: Record<string, unknown> = {}) {
  return screenshot!.handler({ tabId: 21, ...args }, ctx);
}

reset();

console.log("\nschema");

await check("onlyIfUnchanged is an optional boolean", () => {
  const prop = screenshot!.parameters.properties.onlyIfUnchanged;
  assert.equal(prop.type, "boolean");
  assert.ok(!(screenshot!.parameters.required ?? []).includes("onlyIfUnchanged"));
});

console.log("\ncapture decisions");

await check("an explicit screenshot always captures, even after a version change", async () => {
  reset();
  page.version = 5;
  await snapshotOf(ctx, 21, 0, "interactive", 50);
  page.version = 6;
  const outcome = await capture();
  assert.equal(outcome.ok, true);
  assert.equal(captures, 1);
  const data = outcome.data as { dataUrl: string; skipped?: boolean };
  assert.equal(data.skipped, undefined);
  assert.ok(data.dataUrl.startsWith("data:image/png"));
});

await check("onlyIfUnchanged skips the capture when the version changed", async () => {
  reset();
  page.version = 5;
  await snapshotOf(ctx, 21, 0, "interactive", 50);
  page.version = 6;
  const outcome = await capture({ onlyIfUnchanged: true });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.summary, "screenshot skipped");
  assert.equal(captures, 0, "no screenshot was taken");
  const data = outcome.data as { skipped: boolean; lastVersion: number; currentVersion: number };
  assert.equal(data.skipped, true);
  assert.equal(data.lastVersion, 5);
  assert.equal(data.currentVersion, 6);
  assert.ok(outcome.content?.includes("Inspect the snapshot diff first"));
  assert.ok(outcome.content?.includes("without onlyIfUnchanged"));
});

await check("a skipped probe does not consume the cached version", async () => {
  reset();
  page.version = 5;
  await snapshotOf(ctx, 21, 0, "interactive", 50);
  page.version = 6;
  const first = await capture({ onlyIfUnchanged: true });
  const second = await capture({ onlyIfUnchanged: true });
  assert.equal((first.data as { skipped?: boolean }).skipped, true);
  assert.equal((second.data as { skipped?: boolean }).skipped, true, "still skipped until a real snapshot is taken");
  assert.equal(captures, 0);
  assert.equal(lastSnapshotVersion(21, 0), 5, "the probe did not overwrite the last snapshot");
});

await check("onlyIfUnchanged captures when the version is unchanged", async () => {
  reset();
  page.version = 7;
  await snapshotOf(ctx, 21, 0, "interactive", 50);
  const outcome = await capture({ onlyIfUnchanged: true });
  assert.equal(outcome.ok, true);
  assert.equal(captures, 1);
  assert.equal((outcome.data as { skipped?: boolean }).skipped, undefined);
});

await check("onlyIfUnchanged captures when no snapshot version is known", async () => {
  reset();
  page.version = 7;
  const outcome = await capture({ onlyIfUnchanged: true });
  assert.equal(outcome.ok, true);
  assert.equal(captures, 1);
  assert.equal(walks, 0, "no snapshot probe without a known version");
});

console.log("\npure decision helper");

await check("requested false never captures", () => {
  assert.equal(
    shouldEscalateToScreenshot({ requested: false, onlyIfUnchanged: true, lastVersion: 1, currentVersion: 2 }),
    false
  );
});

await check("without the flag a request always captures", () => {
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: false, lastVersion: 1, currentVersion: 2 }),
    true
  );
});

await check("with the flag it captures only on an equal known version", () => {
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: true, lastVersion: 3, currentVersion: 3 }),
    true
  );
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: true, lastVersion: 3, currentVersion: 4 }),
    false
  );
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: true, lastVersion: 3, currentVersion: 2 }),
    false,
    "any version change counts"
  );
});

await check("a missing known version falls back to capturing", () => {
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: true, lastVersion: undefined, currentVersion: 4 }),
    true
  );
  assert.equal(
    shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged: true, lastVersion: 4, currentVersion: undefined }),
    true
  );
});

console.log("\nlastSnapshotVersion");

await check("it reports the cached version and clears with the observation cache", async () => {
  reset();
  page.version = 9;
  await snapshotOf(ctx, 21, 0, "interactive", 50);
  assert.equal(lastSnapshotVersion(21, 0), 9);
  resetObservedSnapshots();
  assert.equal(lastSnapshotVersion(21, 0), undefined);
});

console.log("\nobserveAfter hint");

await check("an unchanged versioned observation carries the screenshot hint", async () => {
  reset();
  page.version = 3;
  page.nodes = [node("e1", "button", "Sign in")];
  await observeAfter(ctx, 21, 0, "Clicked.");
  const { content } = await observeAfter(ctx, 21, 0, "Clicked.");
  assert.ok(content.includes("No interactive changes since the last snapshot."));
  assert.ok(content.includes(HINT), content);
});

await check("an empty text diff without versions carries the screenshot hint", async () => {
  reset();
  page.nodes = [node("e1", "button", "Sign in")];
  await observeAfter(ctx, 21, 0, "Clicked.");
  const { content } = await observeAfter(ctx, 21, 0, "Clicked.");
  assert.ok(content.includes("No interactive changes since the last observation."));
  assert.ok(content.includes(HINT), content);
});

reset();

console.log(`\n${passed} screenshot-escalation checks passed${process.exitCode ? " (with failures)" : ""}\n`);
