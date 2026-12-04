import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const hostPath = fileURLToPath(new URL("./host.mjs", import.meta.url));
let child;
let endpoint;
let token;
let buffer = Buffer.alloc(0);
const messages = [];
const waiters = [];

function nextMessage(timeoutMs = 5000) {
  if (messages.length) return Promise.resolve(messages.shift());
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for native host message.")), timeoutMs);
    waiters.push((message) => { clearTimeout(timeout); resolve(message); });
  });
}
function frame(message) {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

before(async () => {
  child = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (buffer.length < length + 4) break;
      const body = buffer.subarray(4, length + 4);
      buffer = buffer.subarray(length + 4);
      const message = JSON.parse(body.toString("utf8"));
      const waiter = waiters.shift();
      if (waiter) waiter(message); else messages.push(message);
    }
  });
  const ready = await nextMessage();
  assert.equal(ready.type, "READY");
  endpoint = ready.endpoint;
  token = ready.token;
});

after(() => {
  child?.kill();
});

test("rejects unauthenticated loopback requests", async () => {
  const response = await fetch(endpoint + "/v1/health");
  assert.equal(response.status, 401);
});

test("lists only registered tools to authenticated local clients", async () => {
  const response = await fetch(endpoint + "/v1/tools", { headers: { authorization: "Bearer " + token } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.tools.some((tool) => tool.name === "browser.page_action"));
  assert.ok(body.tools.some((tool) => tool.name === "browser.run_workflow"));
});

test("rejects browser-origin requests even with a token", async () => {
  const response = await fetch(endpoint + "/v1/health", { headers: { authorization: "Bearer " + token, origin: "https://example.com" } });
  assert.equal(response.status, 401);
});

test("forwards authenticated tool calls to the extension and returns the result", async () => {
  const call = fetch(endpoint + "/v1/tools/call", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ name: "browser.list_tabs", arguments: {} })
  });
  const forwarded = await nextMessage();
  assert.equal(forwarded.type, "TOOL_CALL");
  assert.equal(forwarded.name, "browser.list_tabs");
  child.stdin.write(frame({ type: "TOOL_RESULT", requestId: forwarded.requestId, result: { tabs: [{ id: 1 }] } }));
  const response = await call;
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.result, { tabs: [{ id: 1 }] });
});

test("rejects unknown tool names", async () => {
  const response = await fetch(endpoint + "/v1/tools/call", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ name: "system.exec", arguments: { command: "whoami" } })
  });
  assert.equal(response.status, 400);
});
