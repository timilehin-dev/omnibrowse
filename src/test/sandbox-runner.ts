/**
 * Probe test for the sandbox runner (`src/sandbox/runner.ts`) itself.
 *
 * The driver tests use a fake iframe and never execute runner code. This file
 * simulates the sandbox page environment — a `window` with a parent to post
 * to, message listeners, timers — loads the real runner module, and drives it
 * with host messages exactly as the driver would.
 */
import assert from "node:assert/strict";

type HostToRunner = Record<string, unknown>;
type RunnerToHost = Record<string, unknown>;

const outbound: RunnerToHost[] = [];
const listeners: Array<(event: unknown) => void> = [];

const parent = {
  postMessage(message: RunnerToHost): void {
    outbound.push(message);
  }
};

Object.assign(globalThis, {
  window: {
    parent,
    addEventListener(type: string, fn: (event: unknown) => void): void {
      if (type === "message") listeners.push(fn);
    },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>)
  }
});

// Load the runner AFTER the window shim exists — it registers its listener at import time.
await import("../sandbox/runner");

function sendFromHost(data: HostToRunner): void {
  for (const listener of [...listeners]) listener({ source: parent, data });
}

function sendFromForeign(data: HostToRunner): void {
  for (const listener of [...listeners]) listener({ source: {}, data });
}

async function waitFor<T extends RunnerToHost>(
  predicate: (message: RunnerToHost) => boolean,
  timeoutMs = 2_000
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = outbound.find(predicate);
    if (found) return found as T;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for runner output. Got: ${JSON.stringify(outbound)}`);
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

let runSeq = 0;
function runId(): string {
  runSeq += 1;
  return `probe-${runSeq}`;
}

console.log("\nsandbox runner (real module, simulated page)");

await check("executes code and returns its result", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "return 6 * 7;" });
  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.equal(result.data, 42);
});

await check("passes params into the code", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "return params.a + params.b;", params: { a: 2, b: 3 } });
  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.equal(result.data, 5);
});

await check("captures console output as logs", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "console.log('hello'); return 1;" });
  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.deepEqual(result.logs, ["log: hello"]);
});

await check("a thrown error becomes an error message with the message text", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "throw new Error('kaboom');" });
  const result = await waitFor((m) => m.runId === id && m.type === "error");
  assert.match(String(result.error), /kaboom/);
});

await check("call() posts a call message and resolves with the host's reply", async () => {
  const id = runId();
  sendFromHost({
    source: "omnibrowse-host",
    type: "run",
    id,
    code: "const r = await call('page_text', { ref: 'e1' }); return r.content.length;"
  });

  const call = await waitFor((m) => m.type === "call");
  assert.equal(call.tool, "page_text");
  assert.deepEqual(call.args, { ref: "e1" });

  sendFromHost({
    source: "omnibrowse-host",
    type: "reply",
    id: call.id,
    ok: true,
    data: { ok: true, content: "hello world", summary: "ok" }
  });

  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.equal(result.data, 11);
});

await check("a refused call rejects inside the sandbox code", async () => {
  const id = runId();
  sendFromHost({
    source: "omnibrowse-host",
    type: "run",
    id,
    code: "try { await call('tab_close', {}); return 'should not happen'; } catch (e) { return 'caught: ' + e.message; }"
  });

  const call = await waitFor((m) => m.type === "call" && m.tool === "tab_close");
  sendFromHost({ source: "omnibrowse-host", type: "reply", id: call.id, ok: false, error: "needs approval" });

  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.match(String(result.data), /caught: needs approval/);
});

await check("a non-serialisable result degrades to a string instead of crashing", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "return () => 1;" });
  const result = await waitFor((m) => m.runId === id && m.type === "result");
  assert.equal(typeof result.data, "string");
});

await check("a second run while one is in flight is rejected, not queued", async () => {
  const first = runId();
  const second = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id: first, code: "await sleep(200); return 1;" });
  // Give the first run a tick to start before sending the second.
  await new Promise((resolve) => setTimeout(resolve, 10));
  sendFromHost({ source: "omnibrowse-host", type: "run", id: second, code: "return 2;" });

  const rejection = await waitFor((m) => m.runId === second && m.type === "error");
  assert.match(String(rejection.error), /already in progress/);

  const firstResult = await waitFor((m) => m.runId === first && m.type === "result", 2_000);
  assert.equal(firstResult.data, 1);
});

await check("a wedged run times out on the budget the host passes", async () => {
  const id = runId();
  sendFromHost({
    source: "omnibrowse-host",
    type: "run",
    id,
    code: "await new Promise(() => {});",
    timeoutMs: 60
  });
  const result = await waitFor((m) => m.runId === id && m.type === "error", 1_500);
  assert.match(String(result.error), /timed out/);
});

await check("a message from a foreign source is ignored", async () => {
  const id = runId();
  sendFromForeign({ source: "omnibrowse-host", type: "run", id, code: "return 'should not run';" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(outbound.some((m) => m.runId === id), false, "foreign message must not start a run");
});

await check("an empty code payload is refused", async () => {
  const id = runId();
  sendFromHost({ source: "omnibrowse-host", type: "run", id, code: "   " });
  const result = await waitFor((m) => m.runId === id && m.type === "error");
  assert.match(String(result.error), /No code/);
});

console.log(`\n${passed} sandbox runner checks passed${process.exitCode ? " (with failures)" : ""}\n`);
