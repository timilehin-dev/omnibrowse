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


async function mcpRequest(method, params = {}, extraHeaders = {}) {
  const id = randomBytes(4).readUInt32LE(0);
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "OmniBrowseTest", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
  };
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...extraHeaders
  };
  if (method === "tools/call" && typeof params.name === "string" && !("mcp-name" in extraHeaders)) headers["mcp-name"] = params.name;
  return fetch(endpoint + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } })
  });
}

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
  assert.ok(body.tools.some((tool) => tool.name === "workspace.read_file"));
  assert.ok(body.tools.some((tool) => tool.name === "workspace.write_file"));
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


test("supports stateless MCP discovery for the 2026-07-28 protocol", async () => {
  const response = await mcpRequest("server/discover");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.resultType, "complete");
  assert.deepEqual(body.result.supportedVersions, ["2026-07-28"]);
  assert.equal(body.result._meta["io.modelcontextprotocol/serverInfo"].name, "OmniBrowse");
});

test("lists registered browser tools over MCP", async () => {
  const response = await mcpRequest("tools/list");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.result.tools.some((tool) => tool.name === "browser.page_action"));
  assert.ok(body.result.tools.some((tool) => tool.name === "browser.run_workflow"));
});

test("forwards MCP tool calls to the extension", async () => {
  const call = mcpRequest("tools/call", { name: "browser.list_tabs", arguments: {} });
  const forwarded = await nextMessage();
  assert.equal(forwarded.type, "TOOL_CALL");
  assert.equal(forwarded.name, "browser.list_tabs");
  child.stdin.write(frame({ type: "TOOL_RESULT", requestId: forwarded.requestId, result: { tabs: [{ id: 7 }] } }));
  const response = await call;
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.isError, false);
  assert.deepEqual(body.result.structuredContent, { tabs: [{ id: 7 }] });
});

test("propagates a disconnected MCP client as a cancellation to the extension", async () => {
  const controller = new AbortController();
  const request = fetch(endpoint + "/mcp", {
    method: "POST",
    signal: controller.signal,
    headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "browser.list_tabs" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 777, method: "tools/call", params: { name: "browser.list_tabs", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } })
  }).catch(() => undefined);
  const forwarded = await nextMessage();
  assert.equal(forwarded.type, "TOOL_CALL");
  controller.abort();
  const cancelled = await nextMessage();
  assert.equal(cancelled.type, "TOOL_CANCEL");
  assert.equal(cancelled.requestId, forwarded.requestId);
  await request;
});

test("returns screenshot results as MCP image content", async () => {
  const call = mcpRequest("tools/call", { name: "browser.capture_screenshot", arguments: {} });
  const forwarded = await nextMessage();
  child.stdin.write(frame({ type: "TOOL_RESULT", requestId: forwarded.requestId, result: { captured: true, imageDataUrl: "data:image/png;base64,aGVsbG8=" } }));
  const response = await call;
  const body = await response.json();
  assert.deepEqual(body.result.content[0], { type: "image", data: "aGVsbG8=", mimeType: "image/png" });
});

test("rejects MCP requests missing required per-request metadata", async () => {
  const response = await fetch(endpoint + "/mcp", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }, body: JSON.stringify({ jsonrpc: "2.0", id: 88, method: "tools/list", params: {} }) });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, -32602);
});

test("rejects unsupported MCP protocol versions with the specified error code", async () => {
  const id = 99;
  const body = { jsonrpc: "2.0", id, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01", "io.modelcontextprotocol/clientCapabilities": {} } } };
  const response = await fetch(endpoint + "/mcp", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "1900-01-01", "mcp-method": "server/discover" }, body: JSON.stringify(body) });
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.error.code, -32022);
});

test("rejects MCP metadata header mismatches", async () => {
  const response = await mcpRequest("tools/call", { name: "browser.list_tabs", arguments: {} }, { "mcp-name": "browser.close_tab" });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, -32020);
});
