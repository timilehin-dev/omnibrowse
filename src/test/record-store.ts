import assert from "node:assert/strict";
import type { Trigger, Watch } from "../shared/types";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { db } = await import("../lib/db");
const { newRecordId, recordStore } = await import("../runtime/recordStore");
const { getWatch, listWatches } = await import("../runtime/watches");
const { listTriggers } = await import("../runtime/triggers");

type Row = { id: string; name: string; enabled: boolean; order: number };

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

const row = (id: string, patch: Partial<Row> = {}): Row => ({
  id,
  name: id,
  enabled: true,
  order: 0,
  ...patch
});

const store = recordStore<Row>("row:");

console.log("\nrecord store");

await check("put/get round-trips a row under prefix + id", async () => {
  const record = row("a", { name: "first" });
  await store.put(record);
  assert.deepEqual(await store.get("a"), record);

  const raw = await db.get<{ key: string; value: Row }>("kv", "row:a");
  assert.equal(raw?.key, "row:a");
  assert.deepEqual(raw?.value, record);
});

await check("list returns only this store's prefix", async () => {
  await store.put(row("b", { order: 2 }));
  const other = recordStore<Row>("other:");
  await other.put(row("a", { name: "other-a" }));
  await db.put("kv", { key: "row-extra:c", value: row("c", { name: "not ours" }) });

  assert.deepEqual((await store.list()).map((item) => item.id).sort(), ["a", "b"]);
  assert.deepEqual((await other.list()).map((item) => item.id), ["a"]);
  assert.equal((await other.get("b")), undefined);
});

await check("list sorts and limits when configured", async () => {
  const ranked = recordStore<Row>("ranked:", { sort: (left, right) => left.order - right.order, limit: 2 });
  await ranked.put(row("third", { order: 3 }));
  await ranked.put(row("first", { order: 1 }));
  await ranked.put(row("second", { order: 2 }));

  assert.deepEqual((await ranked.list()).map((item) => item.id), ["first", "second"]);
});

await check("update mutates the stored row and returns it", async () => {
  const updated = await store.update("a", (record) => {
    record.name = "updated";
  });
  assert.equal(updated?.name, "updated");
  assert.equal((await store.get("a"))?.name, "updated");
});

await check("update accepts a replacement object", async () => {
  const updated = await store.update("a", (record) => ({ ...record, name: "replaced" }));
  assert.equal(updated?.name, "replaced");
  assert.equal((await store.get("a"))?.name, "replaced");
});

await check("update of a missing row is a no-op", async () => {
  assert.equal(await store.update("missing", (record) => void (record.name = "nope")), undefined);
  assert.equal(await store.get("missing"), undefined);
});

await check("setEnabled flips enabled and ignores missing rows", async () => {
  await store.setEnabled("a", false);
  assert.equal((await store.get("a"))?.enabled, false);
  await store.setEnabled("a", true);
  assert.equal((await store.get("a"))?.enabled, true);
  await store.setEnabled("missing", false);
});

await check("delete removes one row and leaves the rest", async () => {
  await store.delete("a");
  assert.equal(await store.get("a"), undefined);
  assert.equal((await store.get("b"))?.id, "b");
});

await check("the configured id factory backs newId", async () => {
  let sequence = 0;
  const generated = recordStore<Row>("generated:", { id: () => `fixed-${(sequence += 1)}` });
  assert.equal(generated.newId(), "fixed-1");
  assert.equal(generated.newId(), "fixed-2");

  const record = row(generated.newId());
  await generated.put(record);
  assert.deepEqual(await generated.get("fixed-3"), record);
});

await check("the default id factory produces unique non-empty ids", () => {
  const first = newRecordId();
  const second = newRecordId();
  assert.ok(first.length > 0);
  assert.notEqual(first, second);
});

console.log("\nlegacy rows and existing stores");

await check("legacy kv rows written without the helper remain readable", async () => {
  const legacy: Watch = {
    id: "legacy-watch",
    name: "Legacy watch",
    target: "h1",
    prompt: "summarise it",
    pattern: "",
    cooldownMs: 30_000,
    enabled: true,
    createdAt: 1
  };
  await db.put("kv", { key: "watch:legacy-watch", value: legacy });
  await db.put("kv", { key: "watch-extra:not-a-watch", value: { ...legacy, id: "not-a-watch" } });

  assert.deepEqual(await getWatch("legacy-watch"), legacy);
  assert.ok((await listWatches()).some((watch) => watch.id === "legacy-watch"));
  assert.ok(!(await listWatches()).some((watch) => watch.id === "not-a-watch"));
});

await check("legacy trigger rows keep the trigger: key and stay isolated", async () => {
  const legacy: Trigger = {
    id: "legacy-trigger",
    name: "Legacy trigger",
    event: "navigation",
    prompt: "summarise it",
    pattern: "",
    cooldownMs: 30_000,
    enabled: true,
    createdAt: 1
  };
  await db.put("kv", { key: "trigger:legacy-trigger", value: legacy });
  await db.put("kv", { key: "trigger-extra:not-a-trigger", value: { ...legacy, id: "not-a-trigger" } });

  assert.ok((await listTriggers()).some((trigger) => trigger.id === "legacy-trigger"));
  assert.ok(!(await listTriggers()).some((trigger) => trigger.id === "not-a-trigger"));
});

console.log(`\nrecord-store: ${passed} checks passed`);
