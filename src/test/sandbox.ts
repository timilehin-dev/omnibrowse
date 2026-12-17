import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../shared/types";
import type { ToolContext } from "../tools/defs";
import { installIdbShim } from "./idb-shim";

// Site policy lives in IndexedDB; the driver reads it before every sandbox call.
installIdbShim();
const { db } = await import("../lib/db");

/* ------------------------------------------------------------------ */
/* Minimal DOM shims: document.createElement + a window message bus    */
/* ------------------------------------------------------------------ */

class FakeWindow {
  readonly messages: unknown[] = [];
  postMessage(message: unknown): void {
    this.messages.push(message);
  }
}

class FakeFrame {
  src = "";
  style: Record<string, string> = {};
  readonly contentWindow = new FakeWindow();
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: unknown = {}): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event);
  }
  remove(): void {}
}

let lastFrame: FakeFrame | null = null;

const messageHandlers = new Set<(event: unknown) => void>();

// Numbered timers so the driver's `typeof timeoutId === "number"` guard
// behaves exactly as it does in Chrome.
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextTimerId = 1;

Object.assign(globalThis, {
  document: {
    createElement(): FakeFrame {
      const frame = new FakeFrame();
      lastFrame = frame;
      return frame;
    },
    body: { appendChild(): void {} }
  },
  window: {
    addEventListener(_type: string, handler: (event: unknown) => void): void {
      messageHandlers.add(handler);
    },
    removeEventListener(_type: string, handler: (event: unknown) => void): void {
      messageHandlers.delete(handler);
    },
    setTimeout(fn: () => void, ms: number): number {
      const id = nextTimerId++;
      timers.set(id, setTimeout(() => { timers.delete(id); fn(); }, ms));
      return id;
    },
    clearTimeout(id: number): void {
      const timer = timers.get(id);
      if (timer) {
        clearTimeout(timer);
        timers.delete(id);
      }
    }
  }
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function deliverEvent(event: { source: unknown; data: unknown }): void {
  for (const handler of [...messageHandlers]) handler(event);
}

function runMessageOf(frame: FakeFrame): { type: string; id: string; code: string; params: Record<string, unknown> } {
  const message = frame.contentWindow.messages.find(
    (m) => (m as { type?: string }).type === "run"
  );
  assert.ok(message, "no run message was posted");
  return message as { type: string; id: string; code: string; params: Record<string, unknown> };
}

function settle(driver: SandboxDriverLike, frame: FakeFrame, runId: string, data: unknown): void {
  deliverEvent({ source: frame.contentWindow, data: { source: "omnibrowse-sandbox", type: "result", runId, data } });
  void driver;
}

type SandboxDriverLike = { destroy(): void };

/* ------------------------------------------------------------------ */
/* ToolContext stub                                                    */
/* ------------------------------------------------------------------ */

function makeToolContext(rpcImpl: ToolContext["rpc"]): ToolContext {
  return {
    rpc: rpcImpl,
    settings: { ...DEFAULT_SETTINGS },
    signal: new AbortController().signal,
    run: { id: "run-test", chatId: "chat-test", source: "panel" },
    toolbox: {
      load: () => {},
      mounted: () => ["page", "tabs", "skill"],
      catalog: () => [],
      search: () => []
    }
  };
}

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

const { SandboxDriver } = await import("../runtime/sandbox/driver");

console.log("\nsandbox driver");

await check("runCode posts a run message carrying code and params", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("return 1;", { a: 1 });
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  const runMessage = runMessageOf(frame);
  assert.equal(runMessage.code, "return 1;");
  assert.deepEqual(runMessage.params, { a: 1 });
  settle(driver, frame, runMessage.id, 1);
  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.data, 1);
  driver.destroy();
});

await check("a result message resolves with data and logs", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  const runMessage = runMessageOf(frame);
  deliverEvent({
    source: frame.contentWindow,
    data: { source: "omnibrowse-sandbox", type: "result", runId: runMessage.id, data: { prices: [1, 2] }, logs: ["log: ok"] }
  });
  const result = await promise;
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { prices: [1, 2] });
  assert.deepEqual(result.logs, ["log: ok"]);
  driver.destroy();
});

await check("an error message resolves with failure", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  const runMessage = runMessageOf(frame);
  deliverEvent({
    source: frame.contentWindow,
    data: { source: "omnibrowse-sandbox", type: "error", runId: runMessage.id, error: "boom", logs: [] }
  });
  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /boom/);
  driver.destroy();
});

await check("a call message routes through executeTool and replies", async () => {
  const driver = new SandboxDriver();
  driver.bindContext(
    makeToolContext(async (method, params) => {
      assert.equal(method, "page.op");
      assert.equal((params as Record<string, unknown>).op, "find");
      return { result: { results: [{ ref: "e1", role: "button", name: "Go", depth: 0, flags: [] }] } };
    })
  );
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  deliverEvent({
    source: frame.contentWindow,
    data: { source: "omnibrowse-sandbox", type: "call", id: "c1", tool: "page_find", args: { query: "Go" } }
  });
  await tick();
  const reply = frame.contentWindow.messages.find(
    (m) => (m as { type?: string }).type === "reply"
  ) as { id: string; ok: boolean; data: unknown };
  assert.ok(reply, "no reply was posted");
  assert.equal(reply.id, "c1");
  assert.equal(reply.ok, true);
  // The reply now carries the whole tool outcome, not just its `data` field —
  // so the readable payload (`content`) survives the postMessage hop.
  assert.deepEqual(reply.data.data, { count: 1 });
  assert.equal(typeof reply.data.content, "string");
  assert.match(reply.data.content as string, /Go/);
  const runMessage = runMessageOf(frame);
  settle(driver, frame, runMessage.id, null);
  await promise;
  driver.destroy();
});

// Regression: call("page_text") must hand the readable page text to the
// sandbox, not just its {characters, truncated} metadata. This is exactly the
// case that forced a live run to fall back to page_eval.
await check("a page_text call resolves with the readable text in content", async () => {
  const driver = new SandboxDriver();
  driver.bindContext(
    makeToolContext(async (method, params) => {
      assert.equal(method, "page.op");
      assert.equal((params as Record<string, unknown>).op, "text");
      return {
        result: {
          title: "Konga",
          url: "https://konga.com/x",
          text: "iPhone ₦14,899,999 · Samsung ₦20,860,000",
          characters: 40,
          truncated: false
        }
      };
    })
  );
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  deliverEvent({
    source: frame.contentWindow,
    data: { source: "omnibrowse-sandbox", type: "call", id: "pt", tool: "page_text", args: {} }
  });
  await tick();
  const reply = frame.contentWindow.messages.find(
    (m) => (m as { type?: string }).type === "reply" && (m as { id?: string }).id === "pt"
  ) as { ok: boolean; data: Record<string, unknown> };
  assert.ok(reply, "no reply was posted");
  assert.equal(reply.ok, true);
  // The readable text must be present on the outcome, not dropped.
  assert.match(reply.data.content as string, /₦14,899,999/);
  assert.match(reply.data.content as string, /₦20,860,000/);
  assert.deepEqual(reply.data.data, { characters: 40, truncated: false });
  const runMessage = runMessageOf(frame);
  settle(driver, frame, runMessage.id, null);
  await promise;
  driver.destroy();
});

await check("a call without a bound context is refused, not thrown", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  deliverEvent({
    source: frame.contentWindow,
    data: { source: "omnibrowse-sandbox", type: "call", id: "c2", tool: "page_find", args: {} }
  });
  await tick();
  const reply = frame.contentWindow.messages.find(
    (m) => (m as { type?: string }).type === "reply"
  ) as { ok: boolean; error: string };
  assert.ok(reply, "no reply was posted");
  assert.equal(reply.ok, false);
  assert.match(reply.error, /no active context/);
  const runMessage = runMessageOf(frame);
  settle(driver, frame, runMessage.id, null);
  await promise;
  driver.destroy();
});

await check("messages from a foreign source, wrong envelope, or stale run are ignored", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  const runMessage = runMessageOf(frame);
  // Wrong source window.
  deliverEvent({ source: new FakeWindow(), data: { source: "omnibrowse-sandbox", type: "result", runId: runMessage.id, data: "x" } });
  // Right window, wrong envelope source.
  deliverEvent({ source: frame.contentWindow, data: { source: "other", type: "result", runId: runMessage.id, data: "x" } });
  // Right everything but a stale runId.
  deliverEvent({ source: frame.contentWindow, data: { source: "omnibrowse-sandbox", type: "result", runId: "stale", data: "x" } });
  await tick();
  // Still pending — settle it properly.
  settle(driver, frame, runMessage.id, "settled");
  const result = await promise;
  assert.equal(result.data, "settled");
  driver.destroy();
});

await check("a wedged runner times out", async () => {
  const driver = new SandboxDriver();
  const promise = driver.runCode("code", {}, 60);
  await tick();
  lastFrame!.dispatch("load");
  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /timed out/);
  driver.destroy();
});

await check("a second concurrent runCode is refused", async () => {
  const driver = new SandboxDriver();
  const first = driver.runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  const second = await driver.runCode("other");
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /already in progress/);
  const runMessage = runMessageOf(frame);
  settle(driver, frame, runMessage.id, 1);
  await first;
  driver.destroy();
});

async function callTool(driver: SandboxDriverLike, tool: string, args: Record<string, unknown> = {}) {
  const promise = (driver as unknown as { runCode: (c: string, p?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: string }> }).runCode("code");
  await tick();
  const frame = lastFrame!;
  frame.dispatch("load");
  await tick();
  deliverEvent({ source: frame.contentWindow, data: { source: "omnibrowse-sandbox", type: "call", id: "probe", tool, args } });
  await tick();
  const reply = frame.contentWindow.messages.find(
    (m) => (m as { type?: string }).type === "reply" && (m as { id?: string }).id === "probe"
  ) as { ok: boolean; error?: string; data?: { content?: string } } | undefined;
  const runMessage = runMessageOf(frame);
  settle(driver, frame, runMessage.id, null);
  await promise;
  return reply;
}

await check("a tool that needs approval is refused from the sandbox", async () => {
  const driver = new SandboxDriver();
  driver.bindContext(makeToolContext(async () => ({})));
  const reply = await callTool(driver, "tab_close", { tabId: 1 });
  assert.ok(reply, "no reply");
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /needs approval/);
  driver.destroy();
});

await check("a tool from an unmounted group is refused", async () => {
  const driver = new SandboxDriver();
  driver.bindContext(makeToolContext(async () => ({})));
  const reply = await callTool(driver, "page_eval", { code: "1" });
  assert.ok(reply, "no reply");
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /group|cdp/i);
  driver.destroy();
});

await check("a blocked site is refused before the tool runs", async () => {
  await db.put("sites", { host: "blocked.example", policy: "block", updatedAt: Date.now() });
  const driver = new SandboxDriver();
  let called = false;
  driver.bindContext(makeToolContext(async () => { called = true; return {}; }));
  const reply = await callTool(driver, "navigate", { url: "https://blocked.example/page" });
  assert.ok(reply, "no reply");
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /blocks automation on blocked\.example/);
  assert.equal(called, false, "the tool must not have been executed");
  driver.destroy();
});

await check("an ask-policy site is refused too, because the sandbox cannot ask", async () => {
  await db.put("sites", { host: "ask.example", policy: "ask", updatedAt: Date.now() });
  const driver = new SandboxDriver();
  driver.bindContext(makeToolContext(async () => ({})));
  const reply = await callTool(driver, "navigate", { url: "https://ask.example/x" });
  assert.ok(reply, "no reply");
  assert.equal(reply.ok, false);
  assert.match(reply.error ?? "", /requires approval/);
  driver.destroy();
});

console.log(`\n${passed} sandbox checks passed${process.exitCode ? " (with failures)" : ""}\n`);
