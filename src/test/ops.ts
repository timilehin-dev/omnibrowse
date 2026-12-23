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
  searchTools,
  registerDynamicTools,
  clearDynamicTools,
  resolveToolTarget,
  toolEffects
} from "../tools/registry";
import { OPS, OPS_MAP, OLD_TO_FACADE, OLD_TO_OP, OP_ARG_ALIASES, type OpDomain } from "../tools/ops";
import { DEFAULT_SETTINGS } from "../shared/types/settings";
import { requiresApproval } from "../runtime/policy";
import type { ToolContext } from "../tools/defs/types";
import type { PropertySchema } from "../tools/schema";
import { installIdbShim } from "./idb-shim";

const POWER_SETTINGS = {
  ...DEFAULT_SETTINGS,
  capabilities: {
    ...DEFAULT_SETTINGS.capabilities,
    power: {
      ...DEFAULT_SETTINGS.capabilities.power,
      enabled: true,
      evaluate: true,
      upload: true,
      networkBodies: true
    }
  }
};

installIdbShim();

const DOMAINS = Object.keys(OPS_MAP) as OpDomain[];

/** Direct tools are model-facing but are not facade ops. */
const DIRECT = new Set(["finish"]);

function facadeOldTools() {
  return ALL_TOOLS.filter(
    (tool) => DOMAINS.includes(groupOf(tool) as OpDomain) && !DIRECT.has(tool.name)
  );
}

function facadeOldNames(): Set<string> {
  return new Set(facadeOldTools().map((tool) => tool.name));
}

/** Old tool -> facade argument key for keys the facade had to rename. */
function facadeKey(oldName: string, key: string): string {
  return OP_ARG_ALIASES[oldName]?.[key] ?? key;
}

function sampleValue(prop: PropertySchema): unknown {
  if (prop.enum?.length) return prop.enum[0];
  switch (prop.type) {
    case "string":
      return "x";
    case "number":
    case "integer":
      return prop.minimum ?? 1;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return null;
  }
}

/** Build the facade arguments a required-args call would need. */
function sampleOpArgs(domain: OpDomain, op: string): Record<string, unknown> {
  const oldName = OPS_MAP[domain][op];
  const old = TOOL_BY_NAME.get(oldName);
  assert.ok(old, `missing old tool ${oldName}`);
  const args: Record<string, unknown> = {};
  for (const key of old.parameters.required ?? []) {
    const prop = old.parameters.properties[key];
    assert.ok(prop, `missing property ${oldName}.${key}`);
    args[facadeKey(oldName, key)] = sampleValue(prop);
  }
  return args;
}

/** Build the old-name arguments a required-args alias call would need. */
function sampleOldArgs(oldName: string): Record<string, unknown> {
  const old = TOOL_BY_NAME.get(oldName);
  assert.ok(old, `missing old tool ${oldName}`);
  const args: Record<string, unknown> = {};
  for (const key of old.parameters.required ?? []) {
    const prop = old.parameters.properties[key];
    assert.ok(prop, `missing property ${oldName}.${key}`);
    args[key] = sampleValue(prop);
  }
  return args;
}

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

function fakeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    ...overrides,
    rpc: overrides.rpc ?? (async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
      calls.push({ method, params });
      switch (method) {
        case "page.info":
          return { tabId: 7, url: "https://example.com/", title: "Example", complete: true } as T;
        case "page.op": {
          const op = params?.op;
          if (op === "wait") return { result: { satisfied: true, elapsedMs: 1 } } as T;
          if (op === "locate") {
            return {
              result: { found: true, ref: "e1", role: "button", name: "Go", tag: "button", matches: 1 }
            } as T;
          }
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
        case "site.policy.list":
          return { policies: [] } as T;
        default:
          throw new Error(`unexpected rpc ${method}`);
      }
    }),
    settings: overrides.settings ?? DEFAULT_SETTINGS,
    signal: new AbortController().signal,
    run: { id: "run-test", chatId: "chat-test" },
    toolbox: overrides.toolbox ?? {
      load: () => undefined,
      mounted: () => [],
      catalog: () => [],
      search: () => []
    }
  };
}

function reset(overrides: Partial<ToolContext> = {}): ToolContext {
  calls.length = 0;
  return fakeContext(overrides);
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
    const facadeTools = facadeOldTools();
    assert.equal(entries.length, facadeTools.length, "facade map and old registry disagree on size");
    assert.deepEqual(
      ALL_TOOLS.filter((tool) => tool.name !== "finish" && !OLD_TO_OP[tool.name]).map((tool) => tool.name),
      [],
      "every built-in except finish must map to a facade op"
    );
    assert.deepEqual(facadeTools.filter((tool) => !OLD_TO_OP[tool.name]).map((tool) => tool.name), []);
    assert.deepEqual(ALL_TOOLS.filter((tool) => !DOMAINS.includes(groupOf(tool) as OpDomain) && OLD_TO_OP[tool.name]).map((tool) => tool.name), []);
    assert.deepEqual(entries.filter((entry) => !TOOL_BY_NAME.has(entry.oldName)).map((entry) => entry.oldName), []);
    // finish commits the run, so it stays a direct tool and out of the map.
    assert.equal(OLD_TO_OP.finish, undefined);
    assert.equal(TOOL_BY_NAME.get("finish")?.name, "finish");
    assert.equal(facadeTools.length + DIRECT.size, ALL_TOOLS.filter((tool) => DOMAINS.includes(groupOf(tool) as OpDomain)).length);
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
        for (const key of Object.keys(old.parameters.properties)) expected.add(facadeKey(oldName, key));
      }
      const actual = new Set(Object.keys(facade.parameters.properties).filter((key) => key !== "op"));
      assert.deepEqual([...actual].sort(), [...expected].sort(), `${domain} property union drifted`);
      for (const [oldName, aliases] of Object.entries(OP_ARG_ALIASES)) {
        if (OLD_TO_OP[oldName]?.domain !== domain) continue;
        for (const facadeName of Object.values(aliases)) {
          assert.ok(actual.has(facadeName), `${domain} is missing renamed argument ${facadeName}`);
        }
      }
    }
  });

  await check("the model-facing surface contains facades, not old tool names", () => {
    const oldNames = facadeOldNames();
    const leaked = MODEL_TOOLS.filter((tool) => oldNames.has(tool.name)).map((tool) => tool.name);
    assert.deepEqual(leaked, []);
    for (const domain of DOMAINS) assert.ok(MODEL_TOOLS.some((tool) => tool.name === domain));
    // finish stays direct because it commits the run.
    assert.ok(MODEL_TOOLS.some((tool) => tool.name === "finish"));
    assert.equal(MODEL_TOOLS.filter((tool) => tool.name === "finish").length, 1);
    assert.ok(MODEL_TOOLS.length <= 20, `built-in surface is ${MODEL_TOOLS.length} tools, expected <= 20`);
    assert.equal(MODEL_TOOLS.length, DOMAINS.length + 1);
    assert.equal(catalog(DEFAULT_GROUPS).reduce((sum, entry) => sum + entry.tools.length, 0), MODEL_TOOLS.length);
    const openai = toOpenAITools(DEFAULT_GROUPS).map((tool) => tool.function.name);
    assert.deepEqual(openai.filter((name) => oldNames.has(name)), []);
    assert.ok(openai.includes("page") && openai.includes("tabs"));
    const prompt = toolPromptIndex(DEFAULT_GROUPS);
    assert.ok(prompt.includes("page {") || prompt.includes("page("), "the prompt exposes the page facade");
    for (const oldName of oldNames) {
      assert.equal(prompt.includes(`${oldName}(`), false, `${oldName} leaked into the tool prompt`);
    }
    for (const facade of ["memory", "schedule", "skill", "system", "task"]) {
      assert.ok(prompt.includes(`${facade}(`) || prompt.includes(`${facade} {`), `${facade} missing from prompt`);
    }
    assert.ok(prompt.includes("finish(") || prompt.includes("finish {"), "finish missing from prompt");
  });

  await check("dynamic MCP tools join the model-facing surface without old names", () => {
    const dynamic = {
      name: "mcp_demo_lookup",
      description: "Look up a record in the demo MCP server",
      parameters: { type: "object" as const, properties: {} },
      effects: "read" as const,
      approval: "never" as const,
      group: "mcp" as const,
      handler: async () => ({ ok: true, summary: "ok" })
    };
    registerDynamicTools([dynamic]);
    try {
      const openai = toOpenAITools(DEFAULT_GROUPS).map((tool) => tool.function.name);
      assert.ok(openai.includes("mcp_demo_lookup"), "dynamic tool missing from toOpenAITools");
      assert.ok(toolPromptIndex(DEFAULT_GROUPS).includes("mcp_demo_lookup"), "dynamic tool missing from the prompt");
      const entries = catalog(DEFAULT_GROUPS);
      assert.deepEqual(entries.find((entry) => entry.group === "mcp")?.tools, ["mcp_demo_lookup"]);
      assert.equal(entries.reduce((sum, entry) => sum + entry.tools.length, 0), MODEL_TOOLS.length + 1);
      assert.equal(TOOL_BY_NAME.get("mcp_demo_lookup"), dynamic);
    } finally {
      clearDynamicTools();
    }
  });

  await check("facades inherit their domain group and search reaches old capabilities", () => {
    const groups = new Map(catalog(DEFAULT_GROUPS).map((entry) => [entry.group, entry.tools]));
    for (const domain of DOMAINS) {
      const tool = TOOL_BY_NAME.get(domain);
      assert.ok(tool);
      assert.equal(groupOf(tool), domain);
      const expected = domain === "system" ? ["system", "finish"] : [domain];
      assert.deepEqual(groups.get(domain), expected, `${domain} group exposes only its facade`);
    }
    assert.ok(searchTools("page_snapshot").some((hit) => hit.name === "page"));
    assert.ok(searchTools("cookie").some((hit) => hit.name === "storage"));
    assert.ok(searchTools("pdf").some((hit) => hit.name === "cdp"));
    assert.ok(searchTools("structured extract").some((hit) => hit.name === "extract"));
    assert.ok(searchTools("conversation_search").some((hit) => hit.name === "memory"));
    assert.ok(searchTools("schedule_run_now").some((hit) => hit.name === "schedule"));
    assert.ok(searchTools("skill_run").some((hit) => hit.name === "skill"));
    assert.ok(searchTools("toolbox_load").some((hit) => hit.name === "system"));
    assert.ok(searchTools("task_fanout").some((hit) => hit.name === "task"));
    const facadeOld = facadeOldNames();
    for (const hit of searchTools("page_snapshot")) assert.ok(!facadeOld.has(hit.name));
  });

  await check("every facade op dispatches to its old handler", async () => {
    for (const domain of DOMAINS) {
      for (const op of Object.keys(OPS_MAP[domain])) {
        const oldName = OPS_MAP[domain][op];
        const target = TOOL_BY_NAME.get(oldName);
        assert.ok(target, `missing old tool ${oldName}`);
        const original = target.handler;
        const seen: Record<string, unknown>[] = [];
        target.handler = async (args) => {
          seen.push(args);
          return { ok: true, summary: "spy", content: "spy" };
        };
        try {
          const ctx = reset({ settings: POWER_SETTINGS });
          const args = sampleOpArgs(domain, op);
          const out = await executeTool(domain, { op, ...args }, ctx);
          assert.equal(out.summary, "spy", `${domain}.${op} did not reach ${oldName}`);
          assert.equal(seen.length, 1, `${domain}.${op} called ${oldName} ${seen.length} times`);
          for (const key of target.parameters.required ?? []) {
            assert.deepEqual(
              seen[0][key],
              args[facadeKey(oldName, key)],
              `${domain}.${op} did not forward ${key}`
            );
          }
          assert.equal(calls.length, 0, `${domain}.${op} bypassed its handler`);
        } finally {
          target.handler = original;
        }
      }
    }
  });

  await check("every old name still resolves and dispatches as an alias", async () => {
    for (const oldName of Object.keys(OLD_TO_OP)) {
      const target = TOOL_BY_NAME.get(oldName);
      assert.ok(target, `missing old tool ${oldName}`);
      const original = target.handler;
      const seen: Record<string, unknown>[] = [];
      target.handler = async (args) => {
        seen.push(args);
        return { ok: true, summary: "alias", content: "alias" };
      };
      try {
        const ctx = reset({ settings: POWER_SETTINGS });
        const args = sampleOldArgs(oldName);
        const out = await executeTool(oldName, args, ctx);
        assert.equal(out.summary, "alias", `${oldName} alias did not reach its handler`);
        assert.equal(seen.length, 1, `${oldName} alias called the handler ${seen.length} times`);
        for (const [key, value] of Object.entries(args)) assert.deepEqual(seen[0][key], value, `${oldName} lost ${key}`);
        assert.equal(calls.length, 0, `${oldName} alias bypassed its handler`);
      } finally {
        target.handler = original;
      }
    }
  });

  await check("facades inherit the strongest effect and approval of their ops", () => {
    const order: Array<"read" | "write" | "destructive" | "external"> = ["read", "write", "destructive", "external"];
    for (const domain of DOMAINS) {
      const facade = TOOL_BY_NAME.get(domain);
      assert.ok(facade, `missing facade ${domain}`);
      const oldTools = Object.values(OPS_MAP[domain]).map((oldName) => TOOL_BY_NAME.get(oldName)!);
      const expectedEffect = oldTools.reduce<(typeof order)[number]>(
        (worst, tool) => (order.indexOf(tool.effects) > order.indexOf(worst) ? tool.effects : worst),
        "read"
      );
      assert.equal(facade.effects, expectedEffect, `${domain} effect is weaker than one of its ops`);
      assert.equal(facade.approval, oldTools.some((tool) => tool.approval === "always") ? "always" : "never");
    }

    const gated: Array<[string, (typeof order)[number]]> = [
      ["memory", "destructive"],
      ["task", "external"],
      ["skill", "destructive"],
      ["system", "destructive"],
      ["schedule", "external"],
      ["task_fanout", "external"],
      ["execute_code", "destructive"],
      ["site_policy", "destructive"],
      ["toolbox_load", "write"],
      ["memory_write", "write"],
      ["schedule_create", "external"],
      ["schedule_update", "external"],
      ["schedule_delete", "destructive"],
      ["schedule_run_now", "external"],
      ["trigger_create", "external"],
      ["trigger_update", "external"],
      ["watch_create", "external"],
      ["watch_update", "external"]
    ];
    for (const [name, minimum] of gated) {
      const tool = TOOL_BY_NAME.get(name);
      assert.ok(tool, `missing gated tool ${name}`);
      assert.ok(order.indexOf(tool.effects) >= order.indexOf(minimum), `${name} effect ${tool.effects} is weaker than ${minimum}`);
      assert.equal(requiresApproval(name, DEFAULT_SETTINGS).required, true, `${name} is not gated`);
    }
    assert.equal(requiresApproval("finish", DEFAULT_SETTINGS).required, false, "finish must stay ungated");
  });

  await check("resolveToolTarget maps a facade op to its old tool", () => {
    assert.deepEqual(resolveToolTarget("memory", { op: "list" }), {
      facade: "memory",
      op: "list",
      target: "memory_list"
    });
    assert.deepEqual(resolveToolTarget("data", { op: "artifact_read", id: "a1" }), {
      facade: "data",
      op: "artifact_read",
      target: "artifact_read"
    });
    for (const [oldName, ref] of Object.entries(OLD_TO_OP)) {
      assert.deepEqual(
        resolveToolTarget(ref.domain, { op: ref.op }),
        { facade: ref.domain, op: ref.op, target: oldName },
        `${ref.domain} ${ref.op} did not resolve to ${oldName}`
      );
    }
  });

  await check("resolveToolTarget leaves non-calls alone", () => {
    const unresolved = { facade: null, op: null, target: "memory" };
    assert.deepEqual(resolveToolTarget("memory"), unresolved);
    assert.deepEqual(resolveToolTarget("memory", {}), unresolved);
    assert.deepEqual(resolveToolTarget("memory", { op: "nope" }), unresolved);
    assert.deepEqual(resolveToolTarget("memory", { op: 7 }), unresolved);
    assert.deepEqual(resolveToolTarget("memory", null), unresolved);
    assert.deepEqual(resolveToolTarget("memory", "list"), unresolved);
    assert.deepEqual(resolveToolTarget("memory", { op: "toString" }), unresolved);
    assert.deepEqual(resolveToolTarget("memory_list", { op: "list" }), {
      facade: null,
      op: null,
      target: "memory_list"
    });
    assert.deepEqual(resolveToolTarget("finish", { op: "list" }), { facade: null, op: null, target: "finish" });
  });

  await check("toolEffects reads the resolved op, not the facade", () => {
    for (const domain of DOMAINS) {
      for (const [op, oldName] of Object.entries(OPS_MAP[domain])) {
        const old = TOOL_BY_NAME.get(oldName);
        assert.ok(old, `missing old tool ${oldName}`);
        assert.deepEqual(toolEffects(domain, { op }), { effects: old.effects, approval: old.approval }, `${domain} ${op}`);
        assert.deepEqual(toolEffects(oldName), toolEffects(domain, { op }), `${oldName} disagrees with ${domain} ${op}`);
      }
      const facade = TOOL_BY_NAME.get(domain)!;
      assert.deepEqual(toolEffects(domain), { effects: facade.effects, approval: facade.approval }, `${domain} lost its fallback`);
    }
  });

  await check("policy gates every facade op exactly like its old alias", () => {
    for (const domain of DOMAINS) {
      for (const [op, oldName] of Object.entries(OPS_MAP[domain])) {
        for (const context of [undefined, { unattended: true }]) {
          const viaFacade = requiresApproval(domain, DEFAULT_SETTINGS, context, { op });
          const viaAlias = requiresApproval(oldName, DEFAULT_SETTINGS, context);
          assert.equal(viaFacade.required, viaAlias.required, `${domain} ${op} disagrees with ${oldName}`);
          if (viaFacade.required) {
            assert.match(viaFacade.reason, new RegExp(`^${domain} ${op}\\b`), `${domain} ${op} reason was "${viaFacade.reason}"`);
          }
        }
      }
    }
  });

  await check("read ops escape the facade's strongest effect", () => {
    // The gated op is checked in the context that actually gates it: destructive
    // and external ops always, outbound write ops (download_start) unattended.
    const cases: Array<[string, string, string, { unattended?: boolean } | undefined]> = [
      ["memory", "list", "write", undefined],
      ["data", "artifact_read", "download_start", { unattended: true }],
      ["task", "status", "fanout", undefined],
      ["skill", "list", "execute_code", undefined],
      ["system", "tool_search", "site_policy", undefined]
    ];
    for (const [domain, readOp, gatedOp, context] of cases) {
      for (const readContext of [undefined, { unattended: true }]) {
        const read = requiresApproval(domain, DEFAULT_SETTINGS, readContext, { op: readOp });
        assert.equal(read.required, false, `${domain} ${readOp} is still gated by ${gatedOp}`);
        assert.equal(read.reason, "", `${domain} ${readOp} produced a reason`);
      }
      const gated = requiresApproval(domain, DEFAULT_SETTINGS, context, { op: gatedOp });
      assert.equal(gated.required, true, `${domain} ${gatedOp} lost its gate`);
      assert.match(gated.reason, new RegExp(`^${domain} ${gatedOp}\\b`), `${domain} ${gatedOp} reason was "${gated.reason}"`);
    }
  });

  await check("unknown or missing ops keep the facade's conservative gate", () => {
    for (const args of [undefined, {}, { op: "nope" }]) {
      const gate = requiresApproval("memory", DEFAULT_SETTINGS, undefined, args);
      assert.equal(gate.required, true, `memory with ${JSON.stringify(args)} slipped through`);
      assert.equal(gate.reason, "memory is irreversible", "the fallback must name only the facade");
    }
    assert.equal(requiresApproval("memory", DEFAULT_SETTINGS, { unattended: true }, { op: "nope" }).required, true);
    assert.equal(requiresApproval("memory", DEFAULT_SETTINGS, { unattended: true }).required, true);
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
    const ctx = reset({ settings: POWER_SETTINGS });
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

  await check("memory ops read and write real memory rows through the facade", async () => {
    const ctx = reset();
    const written = await executeTool(
      "memory",
      { op: "write", text: "Prefers prices in EUR.", kind: "preference", tags: ["formatting"] },
      ctx
    );
    assert.equal(written.ok, true, String(written.error));
    const id = (written.data as { id: string }).id;
    assert.ok(id);

    const searched = await executeTool("memory", { op: "search", query: "EUR" }, ctx);
    assert.equal(searched.ok, true, String(searched.error));
    assert.match(searched.content, /EUR/);

    const listed = await executeTool("memory", { op: "list" }, ctx);
    assert.equal(listed.ok, true);
    assert.match(listed.content, /EUR/);

    const document = await executeTool("memory", { op: "document", name: "soul", action: "read" }, ctx);
    assert.equal(document.ok, true, String(document.error));

    const deleted = await executeTool("memory", { op: "delete", id }, ctx);
    assert.equal(deleted.ok, true, String(deleted.error));
    const gone = await executeTool("memory", { op: "delete", id }, ctx);
    assert.equal(gone.ok, false);
  });

  await check("task ops create, inspect and fan out through the host bridge", async () => {
    let next = 0;
    const host = {
      startTask: async () => ({ taskId: `task-${++next}`, chatId: `chat-${next}` }),
      enqueueTasks: async ({ goals }: { goals: string[] }) =>
        goals.map(() => ({ taskId: `task-${++next}`, chatId: `chat-${next}` })),
      cancelTask: async () => undefined,
      getTask: async (id: string) => ({ id, status: "done", result: "finished" }),
      runCode: async () => ({ ok: true, data: "ran" })
    };
    const ctx = reset({ host });

    const created = await executeTool("task", { op: "create", goal: "Check the price" }, ctx);
    assert.equal(created.ok, true, String(created.error));
    const taskId = (created.data as { taskId: string }).taskId;
    assert.equal(taskId, "task-1");

    const status = await executeTool("task", { op: "status", taskId }, ctx);
    assert.equal(status.ok, true, String(status.error));
    assert.match(status.content, /finished/);

    const fanout = await executeTool(
      "task",
      { op: "fanout", goal: "Compare stores", goals: ["Check A", "Check B"], timeoutMs: 1000 },
      ctx
    );
    assert.equal(fanout.ok, true, String(fanout.error));
    assert.equal((fanout.data as { started: string[] }).started.length, 2);

    const planned = await executeTool(
      "task",
      { op: "plan", action: "set", items: [{ text: "Check the price" }] },
      ctx
    );
    assert.equal(planned.ok, true, String(planned.error));

    const listed = await executeTool("task", { op: "list" }, ctx);
    assert.equal(listed.ok, true, String(listed.error));
  });

  await check("skill ops save, list, get, run and delete through the facade", async () => {
    const ctx = reset();
    const saved = await executeTool(
      "skill",
      { op: "save", name: "facade-check", description: "Checks a page", body: "1. Open the page.\n2. Read it." },
      ctx
    );
    assert.equal(saved.ok, true, String(saved.error));

    const listed = await executeTool("skill", { op: "list" }, ctx);
    assert.equal(listed.ok, true);
    assert.match(listed.content, /facade-check/);

    const got = await executeTool("skill", { op: "get", name: "facade-check" }, ctx);
    assert.equal(got.ok, true, String(got.error));
    assert.match(got.content, /Open the page/);

    const ran = await executeTool("skill", { op: "run", name: "facade-check" }, ctx);
    assert.equal(ran.ok, true, String(ran.error));

    const exported = await executeTool("skill", { op: "export", name: "facade-check" }, ctx);
    assert.equal(exported.ok, true, String(exported.error));

    const deleted = await executeTool("skill", { op: "delete", name: "facade-check" }, ctx);
    assert.equal(deleted.ok, true, String(deleted.error));
  });

  await check("system ops resolve policies and search the toolbox through the facade", async () => {
    const loaded: string[] = [];
    const ctx = reset({
      toolbox: {
        load: (group) => loaded.push(group),
        mounted: () => [],
        catalog: () => [],
        search: (query) => (query.includes("cookie") ? [{ name: "storage", group: "storage", description: "Cookies" }] : [])
      }
    });
    const listed = await executeTool("system", { op: "site_policy", action: "list" }, ctx);
    assert.equal(listed.ok, true, String(listed.error));
    assert.equal(calls.at(-1)?.method, "site.policy.list");

    const found = await executeTool("system", { op: "tool_search", query: "cookie" }, ctx);
    assert.equal(found.ok, true, String(found.error));
    assert.deepEqual(loaded, ["storage"]);
    assert.match(found.content, /storage/);

    const audit = await executeTool("system", { op: "audit_search", query: "" }, ctx);
    assert.equal(audit.ok, true, String(audit.error));
  });

  await check("page actions resolve a semantic locator before acting", async () => {
    const ctx = reset();
    const clicked = await executeTool("page", { op: "click", role: "button", name: "Go" }, ctx);
    assert.equal(clicked.ok, true, String(clicked.error));
    assert.equal((clicked.data as { ref?: string }).ref, "e1");
    assert.ok(calls.some((call) => call.method === "page.op" && call.params?.op === "locate"));

    const missing = await executeTool("page", { op: "click" }, ctx);
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /ref or at least one of role/i);

    const conflict = await executeTool("page", { op: "click", ref: "e1", role: "button" }, ctx);
    assert.equal(conflict.ok, false);
    assert.match(String(conflict.error), /not both/i);
  });

  await check("page snapshot points at page_node and page_attrs", async () => {
    const result = await executeTool("page", { op: "snapshot" }, reset());
    assert.equal(result.ok, true, String(result.error));
    assert.match(String(result.content), /page_node/);
    assert.match(String(result.content), /page_attrs/);
  });

  await check("tool_search mounts one group and uses the intent hint to break ties", async () => {
    const loaded: string[] = [];
    const ctx = reset({
      toolbox: {
        load: (group) => loaded.push(group),
        mounted: () => [],
        catalog: () => [],
        search: () => [
          { name: "cdp", group: "cdp", description: "Page eval", score: 1 },
          { name: "storage", group: "storage", description: "Cookies", score: 1 }
        ]
      }
    });
    const result = await executeTool("system", { op: "tool_search", query: "cookie" }, ctx);
    assert.equal(result.ok, true, String(result.error));
    assert.deepEqual(loaded, ["storage"]);
    assert.match(String(result.content), /Mounted \(storage\)/);
    assert.match(String(result.content), /Also matched cdp/);
  });

  await check("tool_search uses real intent hints to pick one group", async () => {
    for (const [query, group] of [
      ["cookie", "storage"],
      ["computed style", "cdp"],
      ["requests", "network"],
      ["viewport", "emulation"]
    ] as const) {
      const loaded: string[] = [];
      const ctx = reset({
        toolbox: {
          load: (loadedGroup) => loaded.push(loadedGroup),
          mounted: () => [],
          catalog: () => [],
          search: searchTools
        }
      });
      const result = await executeTool("system", { op: "tool_search", query }, ctx);
      assert.equal(result.ok, true, String(result.error));
      assert.deepEqual(loaded, [group], `${query} should mount ${group}`);
      assert.match(String(result.content), new RegExp(`Mounted \\(${group}\\)`));
    }
  });

  await check("handoff pauses through the system facade and returns the user's choice", async () => {
    const seen: Array<{ chatId: string; reason: string; instruction: string }> = [];
    const ctx = reset({
      requestHandoff: async (request) => {
        seen.push(request);
        return "continue";
      }
    });
    const done = await executeTool("system", { op: "handoff", reason: "login", instruction: "Sign in in the tab, then continue." }, ctx);
    assert.equal(done.ok, true, String(done.error));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.chatId, "chat-test");
    assert.equal(seen[0]?.reason, "login");
    assert.match(seen[0]?.instruction ?? "", /Sign in/);

    const cancelled = await executeTool(
      "system",
      { op: "handoff", reason: "payment", instruction: "Complete the payment." },
      reset({ requestHandoff: async () => "cancel" })
    );
    assert.equal(cancelled.ok, false);
    assert.match(String(cancelled.error), /did not complete/i);
  });

  await check("schedule ops create schedules, triggers and watches through the facade", async () => {
    const ctx = reset();
    const schedule = await executeTool(
      "schedule",
      { op: "create", name: "Price check", prompt: "Check the price", when: "every 2h" },
      ctx
    );
    assert.equal(schedule.ok, true, String(schedule.error));
    const schedules = await executeTool("schedule", { op: "list" }, ctx);
    assert.equal(schedules.ok, true, String(schedules.error));
    assert.match(schedules.content, /Price check/);

    const trigger = await executeTool(
      "schedule",
      { op: "trigger_create", name: "On GitHub", event: "navigation", prompt: "Summarize the page", pattern: "github.com" },
      ctx
    );
    assert.equal(trigger.ok, true, String(trigger.error));
    const triggers = await executeTool("schedule", { op: "trigger_list" }, ctx);
    assert.equal(triggers.ok, true);
    assert.match(triggers.content, /On GitHub/);

    const watch = await executeTool(
      "schedule",
      { op: "watch_create", name: "Price watch", target: "#price", prompt: "Report the new price" },
      ctx
    );
    assert.equal(watch.ok, true, String(watch.error));
    const watches = await executeTool("schedule", { op: "watch_list" }, ctx);
    assert.equal(watches.ok, true);
    assert.match(watches.content, /Price watch/);
  });

  await check("skill execute_code runs through the sandbox host", async () => {
    const host = {
      startTask: async () => ({ taskId: "t", chatId: "c" }),
      cancelTask: async () => undefined,
      getTask: async () => undefined,
      runCode: async (code: string) => ({ ok: true, data: code.length, logs: [] })
    };
    const out = await executeTool("skill", { op: "execute_code", code: "return 1" }, reset({ host }));
    assert.equal(out.ok, true, String(out.error));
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
