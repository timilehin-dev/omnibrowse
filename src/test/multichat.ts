import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import { RPC_MARK } from "../shared/protocol";
import { busEvent, busRequest, type HostEvent } from "../shared/bus";

installIdbShim();

const listeners: Array<(message: unknown) => boolean | void> = [];
const published: Array<Record<string, unknown>> = [];

Object.assign(globalThis, {
  window: { setTimeout, clearTimeout },
  chrome: {
    runtime: {
      onMessage: { addListener: (fn: (message: unknown) => boolean | void) => listeners.push(fn) },
      sendMessage: (message: Record<string, unknown>, callback?: (response: unknown) => void) => {
        if (message && message[RPC_MARK]) {
          const response = { ok: true, data: { created: false } };
          if (typeof callback === "function") callback(response);
          return Promise.resolve(response);
        }
        published.push(message);
        if (typeof callback === "function") callback(undefined);
        return Promise.resolve(undefined);
      },
      lastError: undefined
    },
    storage: {
      session: { get: async () => ({}), remove: async () => undefined }
    }
  }
});

const { actions, store } = await import("../panel/store");
const { executeTool } = await import("../tools/registry");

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

function emit(event: HostEvent): void {
  for (const listener of listeners) listener(busEvent(event));
}

console.log("\nconcurrent chats and cancellation");

await check("a second chat can start while the first is still running", async () => {
  await actions.init();
  await actions.send("first task");
  const firstId = store.get().activeChatId;
  assert.ok(firstId, "first chat exists");
  assert.equal(store.get().status, "thinking");

  actions.newChat();
  assert.equal(store.get().activeChatId, null, "new task starts a fresh chat");
  assert.equal(store.get().status, "idle", "the new chat is not blocked by the old run");
  assert.equal(store.get().sending, false);

  await actions.send("second task");
  const secondId = store.get().activeChatId;
  assert.ok(secondId && secondId !== firstId, "second chat is independent");
  assert.equal(store.get().status, "thinking");

  // Events from the first chat must not overwrite the active second chat.
  emit({ type: "status", chatId: firstId, status: "acting" });
  assert.equal(store.get().status, "thinking", "background chat status is isolated");
  emit({ type: "status", chatId: secondId, status: "idle" });
  assert.equal(store.get().status, "idle", "active chat status updates normally");

  await actions.openChat(firstId);
  assert.equal(store.get().status, "acting", "switching back restores that chat's runtime state");
  assert.equal(store.get().chatStates[firstId]?.status, "acting");
});

await check("stop targets the active chat's run", async () => {
  published.length = 0;
  const active = store.get().activeChatId;
  actions.stop();
  const cancel = published.find((message) => message.kind === "run.cancel");
  assert.ok(cancel, "a run.cancel request is published");
  assert.equal(cancel.chatId, active);
  assert.deepEqual({ ...cancel }, { ...busRequest({ kind: "run.cancel", chatId: active! }) });
});

await check("a hanging tool resolves immediately when its signal aborts", async () => {
  const controller = new AbortController();
  const ctx = {
    rpc: () => new Promise(() => undefined),
    settings: {},
    signal: controller.signal,
    run: { id: "r", chatId: "c" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  } as never;
  const pending = executeTool("page_text", {}, ctx);
  setTimeout(() => controller.abort(), 10);
  const started = Date.now();
  const outcome = await pending;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.summary, "cancelled");
  assert.ok(Date.now() - started < 1000, "abort must not wait for the 45s timeout");
});

console.log(`\n${passed} multi-chat checks passed${process.exitCode ? " (with failures)" : ""}\n`);
