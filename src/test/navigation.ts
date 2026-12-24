import assert from "node:assert/strict";

const { TOOLS } = await import("../tools/defs");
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

const navigate = TOOLS.find((tool) => tool.name === "navigate")!;

function fakeContext(calls: Array<{ method: string; params: Record<string, unknown> }>): ToolContext {
  return {
    rpc: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "tabs.create") {
        return { tab: { id: 7, title: "", url: String(params.url), status: "complete" } };
      }
      if (method === "tabs.navigate") {
        return { tab: { id: Number(params.tabId ?? 1), title: "", url: String(params.url), status: "complete" } };
      }
      if (method === "page.info") {
        return { tabId: Number(params.tabId ?? 7), url: "https://example.com/", title: "Example", status: "complete" };
      }
      if (method === "page.op") {
        if (params.op === "wait") return { result: { satisfied: true, elapsedMs: 1 } };
        return { result: { nodes: [], total: 0, truncated: false } };
      }
      return {};
    },
    settings: {},
    signal: new AbortController().signal,
    run: { id: "r", chatId: "c" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  } as never;
}

console.log("\ntab targeting");

await check("opening a URL uses a new tab and leaves the current tab alone", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const result = await navigate.handler({ url: "https://example.com" }, fakeContext(calls));
  assert.equal(result.ok, true);
  assert.ok(calls.some((call) => call.method === "tabs.create"), "tabs.create must be used");
  assert.equal(calls.some((call) => call.method === "tabs.navigate"), false, "the active tab must not be navigated");
  assert.equal((result.data as { newTab?: boolean }).newTab, true);
  assert.match(String(result.content), /previous tab was left open/i);
});

await check("sameTab is opt-in", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const result = await navigate.handler({ url: "https://example.com", sameTab: true }, fakeContext(calls));
  assert.equal(result.ok, true);
  assert.ok(calls.some((call) => call.method === "tabs.navigate"));
  assert.equal(calls.some((call) => call.method === "tabs.create"), false);
  assert.equal((result.data as { newTab?: boolean }).newTab, false);
});

await check("an explicit tabId navigates that tab in place", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const result = await navigate.handler({ url: "https://example.com", tabId: 3 }, fakeContext(calls));
  assert.equal(result.ok, true);
  const call = calls.find((entry) => entry.method === "tabs.navigate");
  assert.ok(call);
  assert.equal(call.params.tabId, 3);
});

await check("the prompt tells the agent not to replace the user's tab", async () => {
  const { buildStablePrompt } = await import("../runtime/prompt");
  const prompt = buildStablePrompt({ toolCatalog: "" });
  assert.match(prompt, /Never replace the user's current tab/);
  assert.match(prompt, /navigate does this by default/);
  assert.match(prompt, /keep several tabs open/);
  assert.match(prompt, /pass tabId to read or act on another tab/);
  assert.match(prompt, /Independent read-only calls on different tabs/);
});

console.log(`\n${passed} navigation checks passed${process.exitCode ? " (with failures)" : ""}\n`);
