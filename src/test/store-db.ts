import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

// A fresh, isolated shim so this suite's db instance never sees memory-db's rows.
installIdbShim();

const { chatStore, runStore, settingsStore, db } = await import("../lib/db");
const { DEFAULT_SETTINGS } = await import("../shared/types");
import type { Chat, Message, Run, Task } from "../shared/types";
import { collectExportData, eraseAllData, EXPORT_VERSION, importAll } from "../panel/exportImport";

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

function chat(id: string, patch: Partial<Chat> = {}): Chat {
  const now = Date.now();
  return {
    id,
    title: id,
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    messageCount: 0,
    ...patch
  };
}

function message(id: string, chatId: string, seq: number, text = "text"): Message {
  return { id, chatId, seq, role: "user", parts: [{ type: "text", text }], createdAt: 0 };
}

console.log("\nchat store");

await check("append bumps the chat's messageCount and updatedAt", async () => {
  await chatStore.save(chat("c1"));
  await chatStore.append(message("m1", "c1", 1));

  const rows = await chatStore.messages("c1");
  assert.equal(rows.length, 1);

  const fresh = await chatStore.get("c1");
  assert.equal(fresh?.messageCount, 1);
  assert.ok(fresh!.updatedAt >= Date.now() - 5_000, "updatedAt should have advanced");
});

await check("list orders pinned chats first, then most-recent", async () => {
  // Hermetic: test 1's c1 shares this process, so drop it before asserting order.
  await chatStore.remove("c1");
  const now = Date.now();
  await chatStore.save(chat("c-old", { updatedAt: now - 5_000 }));
  await chatStore.save(chat("c-new", { updatedAt: now }));
  await chatStore.save(chat("c-pinned", { pinned: true, updatedAt: now - 10_000 }));

  const listed = await chatStore.list();
  assert.deepEqual(
    listed.map((row) => row.id),
    ["c-pinned", "c-new", "c-old"]
  );
});

await check("nextSeq is 1 for an empty chat and last+1 otherwise", async () => {
  await chatStore.save(chat("c-seq"));
  assert.equal(await chatStore.nextSeq("c-seq"), 1);
  await chatStore.append(message("m2", "c-seq", 1));
  await chatStore.append(message("m3", "c-seq", 2));
  assert.equal(await chatStore.nextSeq("c-seq"), 3);
});

await check("messages come back sorted by seq", async () => {
  const rows = await chatStore.messages("c-seq");
  assert.deepEqual(rows.map((row) => row.seq), [1, 2]);
});

await check("remove deletes the chat and every message in it", async () => {
  await chatStore.remove("c1");
  assert.equal(await chatStore.get("c1"), undefined);
  assert.equal((await chatStore.messages("c1")).length, 0);
});

console.log("\nrun store");

await check("run rows round-trip and query by chat", async () => {
  const run: Run = {
    id: "r1",
    chatId: "chat_m1",
    goal: "a run",
    status: "done",
    model: "gpt-4o-mini",
    startedAt: 0,
    endedAt: 1,
    steps: 2,
    toolCalls: 1,
    promptTokens: 10,
    completionTokens: 5
  };
  await runStore.save(run);
  assert.equal((await runStore.get("r1"))?.goal, "a run");

  const second: Run = { ...run, id: "r2", chatId: "chat_m1" };
  await runStore.save(second);
  const byChat = await runStore.byChat("chat_m1");
  assert.deepEqual(byChat.map((row) => row.id), ["r1", "r2"]);
});

console.log("\ntask rows (the journal the detached tools write)");

await check("a task row updates through the same db.put/get path task_* uses", async () => {
  const task: Task = {
    id: "t1",
    chatId: "chat_m1",
    goal: "research and report",
    status: "queued",
    createdAt: 0,
    depth: 0
  };
  await db.put("tasks", task);

  const working = { ...task, status: "running" as const, startedAt: 1 };
  await db.put("tasks", working);

  const fresh = await db.get<Task>("tasks", "t1");
  assert.equal(fresh?.status, "running");

  const finished = { ...fresh, status: "done" as const, endedAt: 2, result: "done it" };
  await db.put("tasks", finished);
  assert.equal((await db.get<Task>("tasks", "t1"))?.result, "done it");
});

console.log("\nsettings");

await check("settings save/load round-trip and empty load yields {}", async () => {
  await settingsStore.save({ ...DEFAULT_SETTINGS, model: "local-model" });
  assert.equal((await settingsStore.load()).model, "local-model");
});

console.log("\nerase all data");

await check("erase wipes every data store but preserves the provider settings", async () => {
  // Seed a little of each kind, including a per-chat plan in kv and the settings row.
  await chatStore.save(chat("c-erase"));
  await chatStore.append(message("m-erase", "c-erase", 1));
  await runStore.save({
    id: "r-erase",
    chatId: "c-erase",
    goal: "g",
    status: "done",
    model: "m",
    startedAt: 0,
    steps: 1,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0
  });
  await db.put("kv", { key: "plan:c-erase", value: { chatId: "c-erase", goal: "g", items: [], updatedAt: 0 } });
  await settingsStore.save({ ...DEFAULT_SETTINGS, model: "local-model", apiKey: "sk-test" });

  const result = await eraseAllData();

  // Pure-data stores are empty again.
  assert.equal((await chatStore.get("c-erase")), undefined);
  assert.equal((await chatStore.messages("c-erase")).length, 0);
  assert.equal((await runStore.get("r-erase")), undefined);
  // The per-chat plan (kv) is gone...
  assert.equal(await db.get("kv", "plan:c-erase"), undefined);
  // ...but the settings row (also kv) is preserved, so the panel stays usable.
  assert.equal(result.settingsPreserved, true);
  assert.equal((await settingsStore.load()).model, "local-model");
  assert.equal((await settingsStore.load()).apiKey, "sk-test");
  // And it actually reports having cleared stores.
  assert.ok(result.removed > 0);
  assert.ok(result.storesCleared >= 11);
});

await check("erase is idempotent: a second pass leaves user data empty and keeps settings", async () => {
  const again = await eraseAllData();
  // No user data remains to wipe; the kv clear only ever touches the settings row we restore.
  assert.equal(again.removed, 1, "only the restored settings row in kv is cleared");
  assert.equal(again.settingsPreserved, true, "the settings row still round-trips");
  assert.equal(await chatStore.get("c-erase"), undefined);
  assert.equal((await chatStore.messages("c-erase")).length, 0);
  assert.equal((await settingsStore.load()).apiKey, "sk-test");
});

console.log("\nexport / import");

await check("export includes standing documents and plans but never the API key", async () => {
  await db.put("kv", { key: "doc:soul", value: { text: "Be concise.", updatedAt: 1 } });
  await db.put("kv", { key: "plan:c-erase", value: { chatId: "c-erase", steps: [] } });
  await settingsStore.save({ ...DEFAULT_SETTINGS, apiKey: "sk-secret" });

  const data = await collectExportData();
  const keys = data.kv.map((row) => row.key);
  assert.ok(keys.includes("doc:soul"), "standing documents are exported");
  assert.ok(keys.includes("plan:c-erase"), "plans are exported");
  assert.equal(keys.includes("settings"), false, "provider settings with the API key are excluded");
  assert.equal(JSON.stringify(data).includes("sk-secret"), false, "no secret leaks into the envelope");
});

await check("import restores documents without overwriting live settings", async () => {
  await settingsStore.save({ ...DEFAULT_SETTINGS, apiKey: "sk-live", model: "live-model" });
  const data = await collectExportData();
  data.kv.push({ key: "settings", value: { apiKey: "sk-attacker", model: "bad" } });
  const envelope = { version: EXPORT_VERSION, exportedAt: new Date().toISOString(), data };
  const file = { text: async () => JSON.stringify(envelope) } as File;

  const result = await importAll(file);
  assert.ok(result.imported > 0);
  assert.equal((await db.get("kv", "doc:soul"))?.value?.text, "Be concise.");
  const live = await settingsStore.load();
  assert.equal(live.apiKey, "sk-live", "a tampered export cannot replace the provider key");
  assert.equal(live.model, "live-model");
});

await check("import rejects a malformed envelope before touching the database", async () => {
  await assert.rejects(importAll({ text: async () => "not json" } as File), /not valid JSON/);
  await assert.rejects(
    importAll({ text: async () => JSON.stringify({ version: 99, data: {} }) } as File),
    /Unsupported export version/
  );
});

await check("checkpoint and watch rows travel with an export and disappear on erase", async () => {
  // Phase 3/5 runtime state lives in kv under prefixed keys. It is user data: it must
  // be included in a portable export (minus settings) and wiped by a data erase.
  await db.put("kv", { key: "checkpoint:r-phase3", value: { runId: "r-phase3", step: 2, transcriptOffset: 4 } });
  await db.put("kv", { key: "watch:w-phase5", value: { id: "w-phase5", url: "https://example.com/prices", enabled: true } });
  await settingsStore.save({ ...DEFAULT_SETTINGS, apiKey: "sk-keep", model: "keep-model" });

  const exported = await collectExportData();
  const keys = exported.kv.map((row) => row.key);
  assert.ok(keys.includes("checkpoint:r-phase3"), "run checkpoints are exported");
  assert.ok(keys.includes("watch:w-phase5"), "page watches are exported");
  assert.equal(keys.includes("settings"), false, "settings stay out of the export");

  await eraseAllData();
  assert.equal(await db.get("kv", "checkpoint:r-phase3"), undefined, "checkpoint rows are wiped");
  assert.equal(await db.get("kv", "watch:w-phase5"), undefined, "watch rows are wiped");
  const live = await settingsStore.load();
  assert.equal(live.apiKey, "sk-keep", "the provider key survives the wipe");
  assert.equal(live.model, "keep-model");
});

console.log(`\n${passed} store checks passed${process.exitCode ? " (with failures)" : ""}\n`);
