import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from "../shared/types";
import { OPS_MAP } from "../tools/ops";
import { capabilityRefusal, DATA_TOOL_TARGETS, POWER_TOOL_TARGETS } from "../tools/capabilities";
import { executeTool, TOOL_BY_NAME } from "../tools/registry";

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

function enabled(): Settings {
  const settings = mergeSettings(DEFAULT_SETTINGS);
  settings.capabilities.power.enabled = true;
  return settings;
}

console.log("\ncapability gates");

await check("power tools are refused until Power mode is enabled", () => {
  for (const target of POWER_TOOL_TARGETS) {
    assert.match(capabilityRefusal(target, DEFAULT_SETTINGS) ?? "", /Power mode is off/, target);
  }
});

await check("the cdp facade is covered by the Power gate", () => {
  for (const target of Object.values(OPS_MAP.cdp)) {
    assert.match(capabilityRefusal(target, DEFAULT_SETTINGS) ?? "", /Power mode is off/, target);
  }
});

await check("page evaluation stays off after Power mode is enabled until explicitly allowed", () => {
  const settings = enabled();
  assert.match(capabilityRefusal("page_eval", settings) ?? "", /Page evaluation is disabled/);
  settings.capabilities.power.evaluate = true;
  assert.equal(capabilityRefusal("page_eval", settings), null);
});

await check("each Power sub-toggle refuses only its own tools", () => {
  const settings = enabled();
  settings.capabilities.power.upload = false;
  assert.match(capabilityRefusal("page_upload", settings) ?? "", /File upload is disabled/);
  assert.equal(capabilityRefusal("page_pdf", settings), null);
});

await check("data tools are refused when their toggle is off", () => {
  const settings = mergeSettings(DEFAULT_SETTINGS);
  settings.capabilities.data.cookies = false;
  assert.match(capabilityRefusal("cookie_get", settings) ?? "", /Cookies access is disabled/);
  assert.equal(capabilityRefusal("storage_get", settings), null);
  for (const target of DATA_TOOL_TARGETS) {
    if (target.startsWith("cookie_")) {
      assert.match(capabilityRefusal(target, settings) ?? "", /Cookies access is disabled/, target);
      continue;
    }
    assert.equal(capabilityRefusal(target, settings), null, target);
  }
});

await check("executeTool refuses before the handler runs", async () => {
  const target = TOOL_BY_NAME.get("page_eval");
  assert.ok(target);
  const original = target.handler;
  let called = false;
  target.handler = async () => {
    called = true;
    return { ok: true, summary: "ran", content: "ran" };
  };
  try {
    const out = await executeTool("page_eval", { expression: "1" }, {
      rpc: async () => {
        throw new Error("the handler must not run");
      },
      settings: DEFAULT_SETTINGS,
      signal: new AbortController().signal,
      run: { id: "run-test", chatId: "chat-test" },
      toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
    });
    assert.equal(out.ok, false);
    assert.equal(out.summary, "capability disabled");
    assert.equal(called, false);
  } finally {
    target.handler = original;
  }
});

await check("mergeSettings restores nested capability defaults for old saved settings", () => {
  const merged = mergeSettings({ model: "local", capabilities: { power: { enabled: true } } } as never);
  assert.equal(merged.model, "local");
  assert.equal(merged.capabilities.power.enabled, true);
  assert.equal(merged.capabilities.power.evaluate, false);
  assert.equal(merged.capabilities.data.cookies, true);
  assert.equal(merged.capabilities.data.downloads, true);
});

await check("the full manifest installs debugger and the store manifest does not", () => {
  const full = JSON.parse(readFileSync("src/manifest.json", "utf8")) as { permissions: string[] };
  const store = JSON.parse(readFileSync("src/manifest.store.json", "utf8")) as { permissions: string[] };
  assert.ok(full.permissions.includes("debugger"), "the full build needs debugger for Power mode");
  assert.ok(!store.permissions.includes("debugger"), "the store build must not install debugger");
});

console.log(`\n${passed} capability checks passed${process.exitCode ? " (with failures)" : ""}\n`);
