/**
 * Host-side handoff handshake: the card is only a signal, and no secret ever
 * crosses the bus. Chrome messaging is stubbed so this stays a unit test.
 */

import assert from "node:assert/strict";
import { pendingHandoffs, requestHandoff } from "../runtime/host/state";
import type { HostEvent } from "../shared/bus";
import type { HandoffRequest } from "../shared/types";

const events: HostEvent[] = [];
Object.assign(globalThis, {
  chrome: {
    runtime: {
      sendMessage: async (message: { event?: HostEvent }) => {
        if (message.event) events.push(message.event);
        if (message.event?.type === "handoff") {
          const id = message.event.request.id;
          setTimeout(() => pendingHandoffs.get(id)?.resolve("continue"), 0);
        }
      }
    }
  } as unknown as typeof chrome
});

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message}`);
  }
}

function request(id: string): HandoffRequest {
  return { id, chatId: "chat-handoff", reason: "login", instruction: "Sign in in the tab, then continue." };
}

await check("a panel handoff publishes the card and resumes on continue", async () => {
  events.length = 0;
  const action = await requestHandoff(request("h1"), "panel");
  assert.equal(action, "continue");
  assert.ok(events.some((event) => event.type === "handoff"), "the panel received a handoff event");
  assert.ok(events.some((event) => event.type === "handoff.cleared"), "the card was cleared");
  assert.ok(!pendingHandoffs.has("h1"), "the pending handoff was cleaned up");
  const handoff = events.find((event) => event.type === "handoff");
  assert.equal(handoff?.type === "handoff" ? handoff.request.instruction : "", request("h1").instruction);
});

await check("an unattended run cannot wait for a handoff", async () => {
  const action = await requestHandoff(request("h2"), "schedule");
  assert.equal(action, "cancel");
  assert.ok(events.some((event) => event.type === "notice"), "the host explains why it refused");
});

await check("aborting the run cancels a pending handoff", async () => {
  const controller = new AbortController();
  const pending = requestHandoff(request("h3"), "panel", controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  assert.equal(await pending, "cancel");
  assert.ok(!pendingHandoffs.has("h3"));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
