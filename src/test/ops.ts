import assert from "node:assert/strict";
import {
  ALL_TOOLS,
  MODEL_TOOLS,
  DEFAULT_GROUPS,
  TOOL_BY_NAME,
  catalog,
  executeTool,
  toOpenAITools,
  toolPromptIndex,
  groupOf,
  searchTools
} from "../tools/registry";
import { OPS, OPS_MAP, OLD_TO_FACADE, OLD_TO_OP, type OpDomain } from "../tools/ops";
import { DEFAULT_SETTINGS } from "../shared/types/settings";
import type { ToolContext } from "../tools/defs/types";

const DOMAINS = Object.keys(OPS_MAP) as OpDomain[];

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message.split("\n").join("\n  ")}`);
  }
}

type RpcCall = { method: string; params: Record<string, unknown> | undefined };
const calls: RpcCall[] = [];

function fakeContext(): ToolContext {
  return {
    rpc: async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
      calls.push({ method, params });
      switch (method) {
        case "page.info":
          return { tabId: 7, url: "https://example.com/", title: "Example", complete: true } as T;
        case "page.op": {
          const op = params?.op;
          if (op === "wait") return { result: { satisfied: true, elapsedMs: 1 } } as T;
          if (op === "snapshot") {
            return {
              result: {
                nodes: [
                  {
                    ref: "e1",
                    role: "button",
                    name: "Go",
                    value: "",
                    depth: 0,
                    options: [],
                    flags: [],
                    interactive: true
                  }
                ],
                total: 1,
                truncated: false,
                url: "https://example.com/",
                title: "Example"
              }
            } as T;
          }
          return {
            result: { clicked: "e1", recovered: false, domChanged: true, effect: null, note: "" }
          } as T;
        }
        case "tabs.create":
          return { tab: { id: 7, url: params?.url, title: "Example", active: true, windowId: 1 } } as T;
        case "cdp.ax":
          return { nodes: [{ role: "button", name: "Go", value: "", depth: 0 }], total: 1, truncated: false } as T;
        case "net.block":
          return { urlPattern: params?.urlPattern, action: params?.action, ruleId: 3 } as T;
        case "downloads.cancel":
          return { cancelled: params?.id } as T;
        default:
          throw new Error(`unexpected rpc ${method}`);
      }
    },
    settings: DEFAULT_SETTINGS,
    signal: new AbortController().signal,
    run: { id: "run-test", chatId: "chat-test" },
    toolbox: {
      load: () => undefined,
      mounted: () => [],
      catalog: () => [],
      search: () => []
    }
  };
}

function reset(): ToolContext {
  calls.length = 0;
  return fakeContext();
}

async function main(): Promise<void> {
  await check("the facade exports exactly one tool per domain", () => {
    assert.deepEqual(OPS.map((tool) => tool.name).sort(), [...DOMAINS].sort());
    for (const domain of DOMAINS) assert.equal(TOOL_BY_NAME.get(domain)?.name, domain);
  });

  await check("every old tool maps to exactly one facade op", () => {
    const entries = DOMAINS.flatMap((domain) =>
      Object.entries(OPS_MAP[domain]).map(([op, oldName]) => ({ domain, op, oldName }))
    );
    const seen = new Set<string>();
    for (const entry of entries) {
      assert.ok(!seen.has(entry.oldName), `${entry.oldName} is mapped more than once`);
      seen.add(entry.oldName);
    }
    const facadeTools = ALL_TOOLS.filter((tool) => DOMAINS.includes(groupOf(tool) as OpDomain));
    assert.equal(entries.length, facadeTools.length, "facade map and old registry disagree on size");
    assert.deepEqual(facadeTools.filter((tool) => !OLD_TO_OP[tool.name]).map((tool) => tool.name), []);
    assert.deepEqual(ALL_TOOLS.filter((tool) => !DOMAINS.includes(groupOf(tool) as OpDomain) && OLD_TO_OP[tool.name]).map((tool) => tool.name), []);
    assert.deepEqual(entries.filter((entry) => !TOOL_BY_NAME.has(entry.oldName)).map((entry) => entry.oldName), []);
  });

  await check("each facade advertises its op enum and requires only op", () => {
    for (const domain of DOMAINS) {
      const tool = TOOL_BY_NAME.get(domain);
      assert.ok(tool, `missing facade ${domain}`);
      assert.deepEqual(tool.parameters.required, ["op"]);
      assert.equal(tool.parameters.properties.op.type, "string");
      assert.deepEqual(tool.parameters.properties.op.enum, Object.keys(OPS_MAP[domain]));
      for (const op of Object.keys(OPS_MAP[domain])) {
        assert.ok(tool.description.includes(op), `${domain} description omits op ${op}`);
      }
    }
  });

  await check("facade parameters are the union of the old tools' properties", () => {
    for (const domain of DOMAINS) {
      const facade = TOOL_BY_NAME.get(domain);
      assert.ok(facade);
      const expected = new Set<string>();
      for (const oldName of Object.values(OPS_MAP[domain])) {
        const old = TOOL_BY_NAME.get(oldName);
        assert.ok(old, `missing old tool ${oldName}`);
        for (const key of Object.keys(old.parameters.properties)) {
          if (oldName === "download_cancel" && key === "id") expected.add("downloadId");
          else expected.add(key);
        }
      }
      const actual = new Set(Object.keys(facade.parameters.properties).filter((key) => key !== "op"));
      assert.deepEqual([...actual].sort(), [...expected].sort(), `${domain} property union drifted`);
    }
  });

  await check("the model-facing surface contains facades, not old tool names", () => {
    const oldNames = new Set(
      ALL_TOOLS.filter((tool) => DOMAINS.includes(groupOf(tool) as OpDomain)).map((tool) => tool.name)
    );
    const leaked = MODEL_TOOLS.filter((tool) => oldNames.has(tool.name)).map((tool) => tool.name);
    assert.deepEqual(leaked, []);
    for (const domain of DOMAINS) assert.ok(MODEL_TOOLS.some((tool) => tool.name === domain));
    assert.equal(MODEL_TOOLS.length, 49);
    assert.equal(catalog(DEFAULT_GROUPS).reduce((sum, entry) => sum + entry.tools.length, 0), MODEL_TOOLS.length);
    const openai = toOpenAITools(DEFAULT_GROUPS).map((tool) => tool.function.name);
    assert.deepEqual(openai.filter((name) => oldNames.has(name)), []);
    assert.ok(openai.includes("page") && openai.includes("tabs"));
    const prompt = toolPromptIndex(DEFAULT_GROUPS);
    assert.ok(prompt.includes("page {") || prompt.includes("page("), "the prompt exposes the page facade");
    for (const oldName of oldNames) {
      assert.equal(prompt.includes(`${oldName}(`), false, `${oldName} leaked into the tool prompt`);
    }
  });

  await check("facades inherit their domain group and search reaches old capabilities", () => {
    const groups = new Map(catalog(DEFAULT_GROUPS).map((entry) => [entry.group, entry.tools]));
    for (const domain of DOMAINS) {
      const tool = TOOL_BY_NAME.get(domain);
      assert.ok(tool);
      assert.equal(groupOf(tool), domain);
      assert.deepEqual(groups.get(domain), [domain], `${domain} group exposes only its facade`);
    }
    assert.ok(searchTools("page_snapshot").some((hit) => hit.name === "page"));
    assert.ok(searchTools("cookie").some((hit) => hit.name === "storage"));
    assert.ok(searchTools("pdf").some((hit) => hit.name === "cdp"));
    assert.ok(searchTools("structured extract").some((hit) => hit.name === "extract"));
    const facadeOld = new Set(
      ALL_TOOLS.filter((tool) => DOMAINS.includes(groupOf(tool) as OpDomain)).map((tool) => tool.name)
    );
    for (const hit of searchTools("page_snapshot")) assert.ok(!facadeOld.has(hit.name));
  });

  await check("page dispatches snapshot and click through one facade", async () => {
    const ctx = reset();
    const snapshot = await executeTool("page", { op: "snapshot", mode: "interactive" }, ctx);
    assert.equal(snapshot.ok, true);
    assert.equal(calls.at(-1)?.method, "page.op");
    assert.equal(calls.at(-1)?.params?.op, "snapshot");
    assert.deepEqual((calls.at(-1)?.params?.payload as Record<string, unknown>).mode, "interactive");

    calls.length = 0;
    const click = await executeTool("page", { op: "click", ref: "e1" }, ctx);
    assert.equal(click.ok, true);
    const clickCall = calls.find((call) => call.params?.op === "click");
    assert.ok(clickCall, "click never reached page.op");
    assert.deepEqual(clickCall.params?.payload, { ref: "e1", button: 0, clickCount: 1 });
  });

  await check("tabs new dispatches to the existing tab handler", async () => {
    const ctx = reset();
    const out = await executeTool("tabs", { op: "new", url: "https://example.com/" }, ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(calls[0], { method: "tabs.create", params: { url: "https://example.com/", active: true } });
    assert.equal(calls.some((call) => call.method === "page.info"), true);
  });

  await check("cdp ax dispatches through the debugger handler", async () => {
    const ctx = reset();
    const out = await executeTool("cdp", { op: "ax", tabId: 7 }, ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(calls.at(-1), { method: "cdp.ax", params: { tabId: 7 } });
  });

  await check("network block dispatches with its own arguments", async () => {
    const ctx = reset();
    const out = await executeTool("network", { op: "block", urlPattern: "*://ads.example/*", action: "block" }, ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(calls.at(-1), {
      method: "net.block",
      params: { urlPattern: "*://ads.example/*", action: "block" }
    });
  });

  await check("data dispatches and remaps facade-only argument names", async () => {
    const ctx = reset();
    const out = await executeTool("data", { op: "download_cancel", downloadId: 5 }, ctx);
    assert.equal(out.ok, true);
    assert.deepEqual(calls.at(-1), { method: "downloads.cancel", params: { id: 5 } });

    calls.length = 0;
    const missing = await executeTool("data", { op: "artifact_read" }, ctx);
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /id/i);
    assert.equal(calls.length, 0);
  });

  await check("unknown ops fail without calling a handler", async () => {
    const ctx = reset();
    const out = await executeTool("page", { op: "not_an_op" }, ctx);
    assert.equal(out.ok, false);
    assert.match(String(out.error), /must be one of/);
    assert.equal(calls.length, 0);

    const facade = TOOL_BY_NAME.get("page");
    assert.ok(facade);
    const direct = await facade.handler({ op: "not_an_op" }, ctx);
    assert.equal(direct.ok, false);
    assert.match(String(direct.error), /unknown op/);
    assert.equal(calls.length, 0);
  });

  await check("old tool names still execute as aliases", async () => {
    const ctx = reset();
    const facade = await executeTool("page", { op: "snapshot", mode: "interactive" }, ctx);
    calls.length = 0;
    const alias = await executeTool("page_snapshot", { mode: "interactive" }, ctx);
    assert.equal(alias.ok, true);
    assert.equal(alias.content, facade.content);
    assert.equal(calls.at(-1)?.method, "page.op");
    assert.equal(calls.at(-1)?.params?.op, "snapshot");

    calls.length = 0;
    const click = await executeTool("page_click", { ref: "e1" }, ctx);
    assert.equal(click.ok, true);
    assert.ok(calls.some((call) => call.params?.op === "click"), "alias click never reached page.op");
  });

  await check("old aliases and facades agree on every domain mapping", () => {
    for (const [oldName, ref] of Object.entries(OLD_TO_OP)) {
      assert.equal(OPS_MAP[ref.domain][ref.op], oldName);
      assert.equal(OLD_TO_FACADE[oldName], ref.domain);
      assert.ok(TOOL_BY_NAME.has(oldName));
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main();
