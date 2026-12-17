import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { db } = await import("../lib/db");
const { TOOLS } = await import("../tools/impl/breadth");
const { writeDocument, readDocument } = await import("../runtime/memory/documents");
import type { ToolContext } from "../tools/defs";
import type { Memory, MemoryReview, SitePolicy } from "../shared/types";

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

const forget = TOOLS.find((tool) => tool.name === "site_forget")!;
const ctx: ToolContext = {
  rpc: (async () => ({})) as ToolContext["rpc"],
  settings: {} as ToolContext["settings"],
  signal: new AbortController().signal,
  run: { id: "run", chatId: "chat", source: "panel" },
  toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
};

console.log("\nsite-scoped forget");

await check("forgets only the requested host's OmniBrowse data", async () => {
  await db.put("sites", { host: "shop.example", policy: "block", updatedAt: 1 } satisfies SitePolicy);
  await db.put("sites", { host: "other.example", policy: "allow", updatedAt: 1 } satisfies SitePolicy);
  await db.put("memories", {
    id: "m1", kind: "fact", text: "free shipping", tags: [], scope: "site:shop.example",
    strength: 1, createdAt: 1, lastUsedAt: 1
  } satisfies Memory);
  await db.put("memories", {
    id: "m2", kind: "fact", text: "keep me", tags: [], scope: "global",
    strength: 1, createdAt: 1, lastUsedAt: 1
  } satisfies Memory);
  await writeDocument("user", "- Prefers shop.example\n- Prefers plain language");
  await db.put("kv", {
    key: "pending-reviews",
    value: [{
      id: "r1", runId: "run", chatId: "chat",
      candidates: [
        { text: "shop.example uses delayed shipping", kind: "fact", scope: "site:shop.example", tags: [] },
        { text: "User likes short answers", kind: "preference", scope: "global", tags: [] }
      ]
    }] satisfies MemoryReview[]
  });

  const result = await forget.handler({ site: "https://shop.example/item" }, ctx);
  assert.equal(result.ok, true);
  assert.equal(await db.get("sites", "shop.example"), undefined);
  assert.ok(await db.get("sites", "other.example"), "unrelated policy survives");
  assert.equal(await db.get("memories", "m1"), undefined);
  assert.ok(await db.get("memories", "m2"), "global memory survives");
  assert.equal((await readDocument("user")).text, "- Prefers plain language");
  const pending = await db.get<{ key: string; value: MemoryReview[] }>("kv", "pending-reviews");
  assert.equal(pending?.value.length, 1);
  assert.equal(pending?.value[0].candidates.length, 1);
  assert.match(String(result.content), /forgot shop.example/i);
});

await check("a missing site is rejected before anything is deleted", async () => {
  await assert.rejects(forget.handler({ site: "  " }, ctx), /site is required/);
});

await check("a bare host is accepted and reported", async () => {
  await db.put("sites", { host: "bare.example", policy: "ask", updatedAt: 1 } satisfies SitePolicy);
  const result = await forget.handler({ site: "bare.example" }, ctx);
  assert.equal(result.ok, true);
  assert.equal(await db.get("sites", "bare.example"), undefined);
});

console.log(`\n${passed} site-forget checks passed${process.exitCode ? " (with failures)" : ""}\n`);
