import assert from "node:assert/strict";
import { TOOL_BY_NAME } from "../tools/defs";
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

type Call = { method: string; params: Record<string, unknown> };

function tab(id: number, windowId: number, url: string, title = `Tab ${id}`) {
  return {
    id,
    windowId,
    title,
    url,
    active: true,
    pinned: false,
    status: "complete",
    audible: false,
    discarded: false,
    index: id - 1
  };
}

function context(calls: Call[], overrides: Record<string, (params: Record<string, unknown>) => unknown> = {}): ToolContext {
  return {
    rpc: (async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      const override = overrides[method];
      if (override) return override(params);
      if (method === "tabs.list") {
        return { tabs: [tab(1, 1, "https://one.example/"), tab(2, 2, "chrome://settings/")] };
      }
      if (method === "tabs.activate") {
        return { tab: tab(Number(params.tabId ?? 2), 2, "https://two.example/") };
      }
      if (method === "page.info") {
        return { tabId: Number(params.tabId ?? 1), url: "https://two.example/", title: "Two", status: "complete" };
      }
      if (method === "page.op") {
        const tabId = Number(params.tabId ?? 1);
        return {
          result: {
            nodes: [{ ref: "e1", role: "button", name: `Buy on tab ${tabId}`, depth: 0, interactive: true, flags: [] }],
            total: 1,
            truncated: false,
            url: `https://tab-${tabId}.example/`,
            title: `Tab ${tabId}`,
            version: 1,
            title_text: "",
            text: `readable text from tab ${tabId}`,
            characters: 25,
            satisfied: true,
            elapsedMs: 1
          }
        };
      }
      return {};
    }) as ToolContext["rpc"],
    settings: {},
    signal: new AbortController().signal,
    run: { id: "run-1", chatId: "chat-1" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  } as never;
}

console.log("\nmulti-tab access");

await check("tab_list reports every window and flags pages that cannot be scripted", async () => {
  const calls: Call[] = [];
  const list = TOOL_BY_NAME.get("tab_list")!;
  const result = await list.handler({}, context(calls));
  assert.equal(result.ok, true);
  const body = String(result.content);
  assert.match(body, /1 \* \[win 1\] Tab 1/);
  assert.match(body, /2 \* \[win 2\] Tab 2/);
  assert.match(body, /settings \(not scriptable\)/);
  assert.deepEqual(calls.map((call) => call.method), ["tabs.list"]);
});

await check("page_text targets a background tab by tabId without switching", async () => {
  const calls: Call[] = [];
  const text = TOOL_BY_NAME.get("page_text")!;
  const result = await text.handler({ tabId: 2 }, context(calls));
  assert.equal(result.ok, true);
  assert.match(String(result.content), /readable text from tab 2/);
  const op = calls.find((call) => call.method === "page.op");
  assert.ok(op, "the page broker was called");
  assert.equal(op!.params.tabId, 2);
  assert.equal(calls.some((call) => call.method === "tabs.activate"), false, "no tab switch was needed");
});

await check("page_snapshot carries the tabId through the snapshot broker", async () => {
  const calls: Call[] = [];
  const snapshot = TOOL_BY_NAME.get("page_snapshot")!;
  const result = await snapshot.handler({ tabId: 2, force: true }, context(calls));
  assert.equal(result.ok, true);
  assert.match(String(result.content), /Buy on tab 2/);
  const op = calls.find((call) => call.method === "page.op");
  assert.ok(op);
  assert.equal(op!.params.tabId, 2);
  assert.equal(op!.params.op, "snapshot");
});

await check("tab_switch activates the requested tab and waits for it", async () => {
  const calls: Call[] = [];
  const switchTab = TOOL_BY_NAME.get("tab_switch")!;
  const result = await switchTab.handler({ tabId: 2 }, context(calls));
  assert.equal(result.ok, true);
  const activate = calls.find((call) => call.method === "tabs.activate");
  assert.ok(activate);
  assert.equal(activate!.params.tabId, 2);
  assert.ok(calls.some((call) => call.method === "page.info" && call.params.tabId === 2));
});

await check("two tabs can be read in the same turn as independent calls", async () => {
  const calls: Call[] = [];
  const text = TOOL_BY_NAME.get("page_text")!;
  const ctx = context(calls);
  const [first, second] = await Promise.all([
    text.handler({ tabId: 1 }, ctx),
    text.handler({ tabId: 2 }, ctx)
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.match(String(first.content), /readable text from tab 1/);
  assert.match(String(second.content), /readable text from tab 2/);
  const tabIds = calls.filter((call) => call.method === "page.op").map((call) => call.params.tabId);
  assert.deepEqual(tabIds.sort(), [1, 2]);
});

console.log(`\n${passed} multi-tab checks passed${process.exitCode ? " (with failures)" : ""}\n`);
