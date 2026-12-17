import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { db } = await import("../lib/db");
const { recordAudit, clearAudit } = await import("../runtime/audit");
const { buildDiagnostics } = await import("../panel/diagnostics");
const { DEFAULT_SETTINGS } = await import("../shared/types");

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

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz";
const BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload";

const state = {
  ready: true,
  status: "idle",
  sending: false,
  hostError: null,
  activeChatId: "chat-1",
  settings: {
    ...DEFAULT_SETTINGS,
    apiKey: SECRET,
    baseUrl: "https://api.example.com/v1?api_key=querysecret123",
    fallbacks: [{ baseUrl: "https://backup.example/v1", apiKey: SECRET, model: "backup" }],
    mcpServers: [{ name: "internal", url: "https://mcp.example/sse", headers: { Authorization: BEARER } }],
    extraHeaders: "Authorization: Bearer topsecretvalue123456"
  }
};

console.log("\ndiagnostic export");

await check("includes structure and counts without any secrets", async () => {
  await clearAudit();
  await db.put("memories", {
    id: "mem-1", kind: "fact", text: "PAGE TEXT THAT MUST NOT BE EXPORTED", tags: [],
    scope: "global", strength: 1, createdAt: 1, lastUsedAt: 1
  });
  await db.put("runs", {
    id: "run-1", chatId: "chat-1", goal: "goal", status: "error", model: "m",
    startedAt: 1, steps: 2, toolCalls: 3, promptTokens: 0, completionTokens: 0,
    error: `provider rejected key ${SECRET}`
  });
  await recordAudit({ kind: "tool", name: "page_type", detail: `typed ${SECRET} into a field`, ok: false });

  const json = await buildDiagnostics({
    state: state as never,
    manifest: { version: "0.3.0", permissions: ["tabs", "idle"], host_permissions: ["<all_urls>"] },
    now: 1700000000000
  });

  const report = JSON.parse(json) as Record<string, any>;
  assert.equal(report.app, "OmniBrowse");
  assert.equal(report.kind, "diagnostics");
  assert.equal(report.extension.version, "0.3.0");
  assert.equal(report.settings.apiKey, undefined, "the API key field must not exist");
  assert.equal(report.settings.fallbacks, undefined, "fallback keys must not be exported");
  assert.equal(report.settings.mcpServers, undefined, "MCP headers must not be exported");
  assert.equal(report.settings.fallbackCount, 1);
  assert.equal(report.settings.mcpServerCount, 1);
  assert.equal(report.counts.memories, 1);
  assert.equal(report.counts.runs, 1);
  assert.equal(report.runs.failed, 1);
  assert.ok(report.failedTools.length >= 1, "failed tool summaries are present");
  assert.ok(report.failedTools[0].detail.includes("[redacted]") || !report.failedTools[0].detail.includes(SECRET));

  assert.doesNotMatch(json, /sk-abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(json, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(json, /topsecretvalue123456/);
  assert.doesNotMatch(json, /querysecret123/);
  assert.doesNotMatch(json, /PAGE TEXT THAT MUST NOT BE EXPORTED/, "full memory/page text is omitted");
});

await check("output stays bounded even with a long history", async () => {
  for (let i = 0; i < 30; i += 1) {
    await recordAudit({ kind: "tool", name: `tool_${i}`, detail: "x".repeat(400), ok: i % 2 === 0 });
  }
  const json = await buildDiagnostics({ state: state as never, manifest: { version: "0.3.0" }, now: 1700000000000 });
  assert.ok(json.length <= 64_000, `diagnostics are ${json.length} chars`);
  assert.doesNotThrow(() => JSON.parse(json));
});

await check("works without panel state", async () => {
  const json = await buildDiagnostics({ manifest: { version: "0.3.0" } });
  const report = JSON.parse(json) as Record<string, any>;
  assert.equal(report.runtime.status, "unknown");
  assert.equal(report.settings.apiKey, undefined);
});

console.log(`\n${passed} diagnostics checks passed${process.exitCode ? " (with failures)" : ""}\n`);
