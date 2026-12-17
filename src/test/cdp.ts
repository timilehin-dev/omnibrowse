import assert from "node:assert/strict";
import { withCdp, isAttached } from "../background/cdp";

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

/**
 * The store build profile drops the `debugger` permission, so `chrome.debugger`
 * is undefined there. These tests pin the guard's behaviour on both sides of
 * that boundary: no `chrome` at all, a `chrome` without `debugger`, and a real
 * `debugger` that attaches and detaches cleanly.
 */

console.log("\ncdp guard");

await check("rejects a non-integer tabId before touching the debugger", async () => {
  await assert.rejects(withCdp("nope" as unknown as number, async () => {}), /numeric tabId/);
  await assert.rejects(withCdp(NaN, async () => {}), /numeric tabId/);
});

await check("throws the actionable guard message when chrome.debugger is absent", async () => {
  // Simulate the store build: a chrome global with no debugger namespace.
  const previous = (globalThis as Record<string, unknown>).chrome;
  (globalThis as Record<string, unknown>).chrome = { runtime: {} };
  try {
    await assert.rejects(
      withCdp(42, async () => {}),
      (error: Error) => {
        assert.match(error.message, /debugger` permission|trusted-input tier needs the `debugger/);
        return true;
      }
    );
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>).chrome;
    else (globalThis as Record<string, unknown>).chrome = previous;
  }
});

await check("isAttached is false, not an error, when the debugger is unavailable", async () => {
  const previous = (globalThis as Record<string, unknown>).chrome;
  (globalThis as Record<string, unknown>).chrome = {};
  try {
    assert.equal(await isAttached(42), false);
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>).chrome;
    else (globalThis as Record<string, unknown>).chrome = previous;
  }
});

await check("a real debugger attaches, runs, and detaches even when the body throws", async () => {
  const calls: string[] = [];
  const previous = (globalThis as Record<string, unknown>).chrome;
  (globalThis as Record<string, unknown>).chrome = {
    debugger: {
      attach: async (_target: unknown) => {
        calls.push("attach");
      },
      detach: async (_target: unknown) => {
        calls.push("detach");
      },
      sendCommand: async () => ({}),
      getTargets: async () => []
    }
  };
  try {
    // 1. The happy path: attach → run → detach.
    await withCdp(7, async (send) => {
      await send("Runtime.enable");
    });
    assert.deepEqual(calls, ["attach", "detach"]);
    calls.length = 0;

    // 2. A throwing body still detaches (finally block), and the error propagates.
    await assert.rejects(
      withCdp(7, async () => {
        throw new Error("the command exploded");
      }),
      /the command exploded/
    );
    assert.deepEqual(calls, ["attach", "detach"], "must detach even on failure");
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>).chrome;
    else (globalThis as Record<string, unknown>).chrome = previous;
  }
});

console.log(`\n${passed} cdp checks passed${process.exitCode ? " (with failures)" : ""}\n`);
