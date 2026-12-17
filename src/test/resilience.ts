import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { redactSecrets, redactClip } = await import("../lib/redact");
const { parseHeaders } = await import("../lib/providers-text");
const { recordAudit, searchAudit, clearAudit } = await import("../runtime/audit");
const { TOOLS } = await import("../tools/meta/system");
const { DEFAULT_SETTINGS } = await import("../shared/types");
const { db } = await import("../lib/db");
const { TOOLS: BREADTH_TOOLS } = await import("../tools/impl/breadth");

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

console.log("\nresilience and efficiency");

await check("redacts provider keys, bearer tokens and query secrets", () => {
  const text = "key sk-abcdefghijklmnopqrst and Bearer eyJhbGciOiJIUzI1NiJ9.xyz and ?api_key=secret123&x=1";
  const clean = redactSecrets(text);
  assert.doesNotMatch(clean, /sk-abcdefghijklmnopqrst/);
  assert.doesNotMatch(clean, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(clean, /secret123/);
  assert.match(clean, /\[redacted\]/);
  assert.ok(redactClip(`${"a ".repeat(300)}sk-abcdefghijklmnopqrst`).length <= 240);
});

await check("header parsing ignores dangerous overrides", () => {
  const headers = parseHeaders("Anthropic-Beta: prompt-caching\nAuthorization: Bearer nope\nHost: evil.example\nbad line");
  assert.equal(headers["Anthropic-Beta"], "prompt-caching");
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers.Host, undefined);
});

await check("the audit log is redacted and searchable", async () => {
  await clearAudit();
  await recordAudit({
    kind: "tool", name: "page_type", detail: "typed sk-abcdefghijklmnopqrst into a field", ok: true, runId: "r1"
  });
  await recordAudit({ kind: "tool", name: "tab_close", detail: "denied by user", ok: false, runId: "r1" });

  const all = await searchAudit("");
  assert.equal(all.length, 2);
  assert.equal(all[0].name, "tab_close", "newest first");
  assert.doesNotMatch(all[1].detail, /sk-abcdefghijklmnopqrst/);

  const hits = await searchAudit("page_type");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "tool");
  assert.equal(await clearAudit(), 2);
  assert.equal((await searchAudit("")).length, 0);
});

await check("audit_search tool exposes the history", async () => {
  const tool = TOOLS.find((entry) => entry.name === "audit_search")!;
  await recordAudit({ kind: "policy", name: "site_policy", detail: "example.com → block", ok: true });
  const result = await tool.handler({ query: "example.com", limit: 5 }, {} as never);
  assert.equal(result.ok, true);
  assert.match(String(result.content), /example\.com/);
  assert.equal((result.data as { entries: unknown[] }).entries.length, 1);
});

await await check("attached files are readable through artifact_get", async () => {
  await db.put("artifacts", {
    id: "art-1", name: "notes.txt", mime: "text/plain", kind: "text", size: 12,
    text: "hello from a local file", createdAt: Date.now()
  });
  const tool = BREADTH_TOOLS.find((entry) => entry.name === "artifact_get")!;
  const byId = await tool.handler({ id: "art-1" }, {} as never);
  assert.equal(byId.ok, true);
  assert.match(String(byId.content), /hello from a local file/);
  const missing = await tool.handler({ name: "absent.txt" }, {} as never);
  assert.equal(missing.ok, false);
});

await check("internal routing and extra headers default to safe values", () => {
  assert.deepEqual(DEFAULT_SETTINGS.routing, {});
  assert.equal(DEFAULT_SETTINGS.extraHeaders, "");
});

console.log(`\n${passed} resilience checks passed${process.exitCode ? " (with failures)" : ""}\n`);
