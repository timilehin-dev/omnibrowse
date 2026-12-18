import assert from "node:assert/strict";
import {
  TEXT_FALLBACK_DISABLED,
  decideTextFallback,
  loadTextProtocolInstructions,
  parseTextTurn
} from "../providers/text-adapter";
import { modeForSettings } from "../runtime/agent/session";
import type { Settings } from "../shared/types";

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

const rejection = new Error("endpoint rejected tools");
const base = {
  attempt: 0,
  mode: "native" as const,
  toolMode: "auto" as const,
  textProtocolFallback: true,
  rejectedNative: true,
  error: rejection
};

console.log("\ntext-protocol fallback toggle");

await check("enabled: a rejected native call falls back", () => {
  assert.deepEqual(decideTextFallback(base), { action: "fallback" });
});

await check("disabled: no fallback and a clear error", () => {
  const decision = decideTextFallback({ ...base, textProtocolFallback: false });
  assert.equal(decision.action, "disabled");
  if (decision.action !== "disabled") return;
  assert.equal(decision.error.message, TEXT_FALLBACK_DISABLED);
  assert.match(decision.error.message, /Settings/);
});

await check("only auto mode and a native first attempt may fall back", () => {
  assert.deepEqual(decideTextFallback({ ...base, toolMode: "native" }), { action: "reject", error: rejection });
  assert.deepEqual(decideTextFallback({ ...base, attempt: 1 }), { action: "reject", error: rejection });
  assert.deepEqual(decideTextFallback({ ...base, mode: "text" }), { action: "reject", error: rejection });
  assert.deepEqual(decideTextFallback({ ...base, rejectedNative: false }), { action: "reject", error: rejection });
});

await check("modeForSettings honors the toggle and explicit text mode", () => {
  const settings = (patch: Partial<Settings>): Settings => ({
    baseUrl: "https://text-adapter.test/v1",
    model: "m",
    toolMode: "auto",
    textProtocolFallback: true,
    ...patch
  });
  assert.equal(modeForSettings(settings({ textProtocolFallback: false })), "native");
  assert.equal(modeForSettings(settings({ toolMode: "text" })), "text");
  assert.equal(modeForSettings(settings({ toolMode: "native", textProtocolFallback: true })), "native");
});

await check("the adapter still parses text turns lazily", async () => {
  const parsed = await parseTextTurn('```json\n{"tool":"page","args":{"op":"snapshot"}}\n```');
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0]?.name, "page");
  assert.deepEqual(parsed.calls[0]?.args, { op: "snapshot" });
});

await check("the adapter still exposes the text protocol instructions", async () => {
  const instructions = await loadTextProtocolInstructions();
  assert.match(instructions("page: snapshot"), /Tool protocol/);
});

console.log(`\n${passed} text-adapter checks passed${process.exitCode ? " (with failures)" : ""}\n`);
