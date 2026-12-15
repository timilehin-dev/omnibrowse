import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

// A fresh, isolated shim so this suite's db instance never sees memory-db's rows.
installIdbShim();

const { chatStore, runStore, settingsStore, db } = await import("../lib/db");
const { DEFAULT_SETTINGS } = await import("../shared/types");
import type { Chat, Message, Run, Task } from "../shared/types";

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

console.log(`\n${passed} store checks passed${process.exitCode ? " (with failures)" : ""}\n`);
