import assert from "node:assert/strict";
import { observeAfter, resetObservedSnapshots, snapshotOf } from "../tools/defs/helpers";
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

type Page = {
  url: string;
  title: string;
  nodes: SnapshotNode[];
  quiet: boolean;
  truncated?: boolean;
  /** When set, the fake bridge behaves like a versioned content script. */
  version?: number;
};

const page: Page = { url: "https://example.test/", title: "Example", nodes: [], quiet: true };

/** What the fake content bridge last walked, for mode/max-aware short-circuits. */
let lastWalk: { version: number; mode: string; max: number } | undefined;

function node(ref: string, role: string, name: string, extra: Partial<SnapshotNode> = {}): SnapshotNode {
  return { ref, role, name, depth: 0, flags: [], ...extra };
}

const ctx = {
  rpc: async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "page.info") return { id: 11, title: page.title, url: page.url };
    if (method === "page.op") {
      const op = params.op;
      if (op === "wait") {
        if (!page.quiet) throw new Error("content bridge unavailable");
        return { result: { satisfied: true, elapsedMs: 3 } };
      }
      if (op === "snapshot") {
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
        if (typeof version === "number") {
          lastWalk = { version, mode: String(payload.mode), max: Number(payload.max) };
        }
        return {
          result: {
            nodes: page.nodes,
            total: page.nodes.length,
            truncated: page.truncated === true,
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

async function observe(): Promise<{ content: string; data: Record<string, unknown> }> {
  return observeAfter(ctx, 11, 0, "Clicked the button.");
}

function mode(data: Record<string, unknown>): string {
  return (data.snapshot as { mode: string }).mode;
}

resetObservedSnapshots();

console.log("\nfirst observation");

await check("the first observation returns the full interactive tree", async () => {
  page.nodes = [node("e1", "button", "Sign in"), node("e2", "textbox", "Email")];
  const { content, data } = await observe();
  assert.equal(mode(data), "full");
  assert.ok(content.includes("Clicked the button."), "the lead is kept");
  assert.ok(content.includes("Now: Example"), "the header is kept");
  assert.ok(content.includes("Interactive elements now:"));
  assert.ok(content.includes('[e1] button "Sign in"'));
  assert.ok(content.includes("page_snapshot"), "it points at the full-tree tool");
});

console.log("\nunchanged and changed observations");

// Real pages have dozens of interactive nodes; a diff only wins when it is
// smaller than the full tree, so the fixtures use a realistic base.
const base = (count = 10): SnapshotNode[] =>
  Array.from({ length: count }, (_, i) => node(`e${i + 1}`, "button", `Action ${i + 1}`));

await check("an identical observation returns a quiet no-change note", async () => {
  page.nodes = base();
  await observe();
  const { content, data } = await observe();
  assert.equal(mode(data), "unchanged");
  assert.ok(content.includes("No interactive changes"));
  assert.ok(content.includes("page_snapshot"));
  assert.deepEqual((data.snapshot as { added: number }).added, 0);
});

await check("an added element is reported as a diff, not the whole tree", async () => {
  page.nodes = [...base(), node("e11", "button", "Continue")];
  const { content, data } = await observe();
  assert.equal(mode(data), "diff");
  assert.ok(content.includes("Changes since the last observation"));
  assert.ok(content.includes("1 added"));
  assert.ok(content.includes('+ [e11] button "Continue"'));
  assert.ok(!content.includes('Action 1"'), "unchanged lines are not repeated");
  assert.ok(content.includes("page_snapshot"), "the full-tree hint survives");
});

await check("a removed element is reported with a minus prefix", async () => {
  page.nodes = base();
  const { content, data } = await observe();
  assert.equal(mode(data), "diff");
  assert.ok(content.includes("1 removed"), content);
  assert.ok(content.includes('- [e11] button "Continue"'));
});

await check("a changed value is reported with a tilde prefix", async () => {
  page.nodes = [...base(9), node("e10", "textbox", "Search")];
  await observe();
  page.nodes = [...base(9), node("e10", "textbox", "Search", { value: "shoes" })];
  const { content, data } = await observe();
  assert.equal(mode(data), "diff");
  assert.ok(content.includes("1 changed"), content);
  assert.ok(content.includes('~ [e10] textbox "Search" value="shoes"'));
});

console.log("\nidentity, navigation and fallbacks");

await check("a reused ref with a new role and name is a change, not a move", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/a";
  page.nodes = base();
  await observe();
  page.nodes = [node("e1", "button", "Renamed"), ...base(9).slice(1)];
  const { content, data } = await observe();
  assert.equal(mode(data), "diff");
  assert.ok(content.includes('+ [e1] button "Renamed"'), "the new element is an addition");
  assert.ok(content.includes('- [e1] button "Action 1"'), "the old element is a removal");
});

await check("a navigation returns the full tree again", async () => {
  page.url = "https://example.test/b";
  page.nodes = [node("e1", "button", "Two")];
  const { content, data } = await observe();
  assert.equal(mode(data), "full");
  assert.ok(content.includes("Interactive elements now:"));
});

await check("a diff larger than the full tree falls back to the full tree", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/c";
  page.nodes = [node("e1", "button", "Before")];
  await observe();
  page.nodes = Array.from({ length: 30 }, (_, i) => node(`e${i + 2}`, "button", `Item ${i}`));
  const { content, data } = await observe();
  assert.equal(mode(data), "full", "30 additions vs 30 full lines is not worth a diff");
  assert.ok(content.includes("Interactive elements now:"));
});

await check("an unreadable page keeps its error guidance", async () => {
  resetObservedSnapshots();
  page.nodes = [];
  page.quiet = false;
  page.url = "https://example.test/d";
  const broken = {
    rpc: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "page.info") return { id: 11, title: "Example", url: page.url };
      if (method === "page.op" && params.op === "wait") throw new Error("no bridge");
      if (method === "page.op" && params.op === "snapshot") throw new Error("no receiver");
      throw new Error(`unexpected rpc ${method}`);
    }
  } as unknown as ToolContext;
  const { content } = await observeAfter(broken, 11, 0, "Clicked.");
  assert.ok(content.includes("not readable right now"));
  assert.ok(content.includes("page_snapshot"));
  assert.ok(content.includes("settle timed out"), "the quiet note is preserved");
  page.quiet = true;
});

await check("the settle note is preserved on a busy page", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/e";
  page.nodes = [node("e1", "button", "Busy")];
  page.quiet = false;
  const { content } = await observe();
  assert.ok(content.includes("settle timed out"));
  page.quiet = true;
});

console.log("\nversion short-circuit and force");

await check("a matching content version short-circuits to a short note", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/version";
  page.nodes = base();
  page.version = 3;
  const first = await observe();
  assert.equal(mode(first.data), "full");
  const second = await observe();
  assert.equal(mode(second.data), "unchanged");
  assert.ok(second.content.includes("No interactive changes since the last snapshot."));
  assert.ok(second.content.includes("Clicked the button."), "the lead is kept");
  assert.ok(second.content.includes("Now: Example"), "the header is kept");
  assert.ok(second.content.includes("page_snapshot"), "the full-tree hint is kept");
  assert.equal(second.data.nodes, 0, "no nodes were walked");
  assert.equal(second.data.version, 3);
  page.version = undefined;
});

await check("a bumped version returns a diff instead of the short note", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/bump";
  page.nodes = base();
  page.version = 4;
  await observe();
  page.version = 5;
  page.nodes = [...base(), node("e11", "button", "Continue")];
  const { content, data } = await observe();
  assert.equal(mode(data), "diff");
  assert.ok(content.includes("1 added"));
  assert.ok(content.includes('+ [e11] button "Continue"'));
  page.version = undefined;
});

await check("force bypasses the version cache", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/force";
  page.nodes = base();
  page.version = 8;
  const first = await snapshotOf(ctx, 11, 0, "interactive", 50);
  assert.equal(first.unchanged, undefined);
  assert.equal(first.version, 8);
  const forced = await snapshotOf(ctx, 11, 0, "interactive", 50, { force: true });
  assert.equal(forced.unchanged, undefined, "force always walks");
  assert.equal(forced.nodes.length, base().length);
  page.version = undefined;
});

await check("snapshotOf reuses the cached version on the next call", async () => {
  resetObservedSnapshots();
  page.url = "https://example.test/cache";
  page.nodes = base();
  page.version = 9;
  const first = await snapshotOf(ctx, 11, 0, "interactive", 50);
  assert.equal(first.unchanged, undefined);
  const second = await snapshotOf(ctx, 11, 0, "interactive", 50);
  assert.equal(second.unchanged, true);
  assert.equal(second.version, 9);
  assert.deepEqual(second.nodes, []);
  const changedMax = await snapshotOf(ctx, 11, 0, "interactive", 60);
  assert.equal(changedMax.unchanged, undefined, "a different mode/max walks again");
  const stale = await snapshotOf(ctx, 11, 0, "interactive", 50, { sinceVersion: 1 });
  assert.equal(stale.unchanged, undefined, "an explicit stale version walks");
  page.version = undefined;
});

console.log(`\n${passed} snapshot-diff checks passed${process.exitCode ? " (with failures)" : ""}\n`);
