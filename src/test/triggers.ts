import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const sent: unknown[] = [];
Object.assign(globalThis, {
  chrome: {
    runtime: { sendMessage: async (message: unknown) => { sent.push(message); } }
  }
});

const { saveTrigger, listTriggers, setTriggerEnabled, deleteTrigger, fireTrigger } = await import("../runtime/triggers");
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

console.log("\nevent triggers and entry points");

await check("a trigger needs an instruction", async () => {
  await assert.rejects(saveTrigger({ name: "empty", event: "idle", prompt: "" }), /prompt is required/);
});

await check("triggers persist and can be paused or removed", async () => {
  const trigger = await saveTrigger({
    name: "Watch examples", event: "navigation", prompt: "Report the heading", pattern: "example.com", cooldownMs: 60_000
  });
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.cooldownMs, 60_000);
  assert.equal((await listTriggers()).some((entry) => entry.id === trigger.id), true);
  await setTriggerEnabled(trigger.id, false);
  assert.equal((await listTriggers()).find((entry) => entry.id === trigger.id)?.enabled, false);
  await deleteTrigger(trigger.id);
  assert.equal((await listTriggers()).some((entry) => entry.id === trigger.id), false);
});

await check("a firing trigger starts one run with its own chat and source", async () => {
  sent.length = 0;
  const trigger = await saveTrigger({ name: "Idle check", event: "idle", prompt: "Report the page title" });
  assert.equal(await fireTrigger(trigger, "Browser became active"), true);
  assert.equal(sent.length, 1);
  const envelope = sent[0] as { kind?: string; source?: string; chatId?: string; text?: string };
  assert.equal(envelope.kind, "run.start");
  assert.equal(envelope.source, "trigger");
  assert.ok(envelope.chatId, "a dedicated chat was created");
  assert.match(envelope.text ?? "", /Browser became active/);

  // Second fire inside the cooldown is suppressed.
  assert.equal(await fireTrigger(trigger, "Again"), false);
  assert.equal(sent.length, 1);
  await deleteTrigger(trigger.id);
});

await check("disabled triggers never fire", async () => {
  sent.length = 0;
  const trigger = await saveTrigger({ name: "Paused", event: "bookmark", prompt: "Check the bookmark" });
  await setTriggerEnabled(trigger.id, false);
  assert.equal(await fireTrigger(trigger, "url"), false);
  assert.equal(sent.length, 0);
  await deleteTrigger(trigger.id);
});

await check("both manifests expose commands, omnibox and idle", () => {
  for (const path of ["src/manifest.json", "src/manifest.store.json"]) {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      permissions: string[]; commands?: Record<string, unknown>; omnibox?: { keyword: string };
    };
    assert.ok(manifest.permissions.includes("idle"), `${path} needs idle`);
    assert.ok(manifest.commands?.["open-panel"], `${path} needs the open-panel command`);
    assert.ok(manifest.commands?.["new-task"], `${path} needs the new-task command`);
    assert.equal(manifest.omnibox?.keyword, "ob");
  }
});

await check("internal routing remains safely empty by default", () => {
  assert.deepEqual(DEFAULT_SETTINGS.routing, {});
});

console.log(`\n${passed} trigger checks passed${process.exitCode ? " (with failures)" : ""}\n`);
