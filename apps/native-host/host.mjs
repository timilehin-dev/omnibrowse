import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

const HOST_VERSION = "0.1.0";
const MAX_BODY = 512 * 1024;
const REQUEST_TIMEOUT_MS = 150_000;
const pending = new Map();
let input = Buffer.alloc(0);
let requestCounter = 0;
let server;
const requestTimes = [];

function sendNative(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

function readNativeMessages(chunk) {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const length = input.readUInt32LE(0);
    if (length > 1024 * 1024) {
      process.stderr.write("OmniBrowse native host rejected an oversized message.\n");
      process.exit(1);
    }
    if (input.length < length + 4) return;
    const body = input.subarray(4, length + 4);
    input = input.subarray(length + 4);
    let message;
    try { message = JSON.parse(body.toString("utf8")); } catch { continue; }
    if (message?.type === "TOOL_RESULT" && typeof message.requestId === "string") {
      const resolve = pending.get(message.requestId);
      if (resolve) {
        pending.delete(message.requestId);
        resolve(message);
      }
    }
  }
}

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

function authorized(req, token, port) {
  if (req.headers.host !== "127.0.0.1:" + port) return false;
  if (req.headers.origin) return false;
  const header = req.headers.authorization || "";
  const supplied = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("Request body exceeds 64 KB.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const tools = [
  { name: "browser.get_capabilities", description: "Return the live OmniBrowse capability registry and optional permission availability.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser.list_tabs", description: "List tabs across Chrome windows.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser.create_tab", description: "Create a browser tab.", inputSchema: { type: "object", properties: { url: { type: "string" }, active: { type: "boolean" } }, additionalProperties: false } },
  { name: "browser.navigate_tab", description: "Navigate a known tab to an HTTP or HTTPS URL.", inputSchema: { type: "object", required: ["tabId", "url"], properties: { tabId: { type: "integer" }, url: { type: "string" } }, additionalProperties: false } },
  { name: "browser.reload_tab", description: "Reload a known tab. Requires approval because unsaved page state can be lost.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.go_back", description: "Navigate a known tab backward in history.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.go_forward", description: "Navigate a known tab forward in history.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.close_tab", description: "Close a known tab. Requires explicit user approval.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.run_workflow", description: "Run a validated sequential workflow of up to 15 page actions.", inputSchema: { type: "object", required: ["tabId", "steps"], properties: { tabId: { type: "integer" }, steps: { type: "array", maxItems: 15, items: { type: "object" } } }, additionalProperties: false } },
  { name: "browser.activate_tab", description: "Activate and focus a known tab.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.get_snapshot", description: "Get a semantic page snapshot.", inputSchema: { type: "object", required: ["tabId"], properties: { tabId: { type: "integer" } }, additionalProperties: false } },
  { name: "browser.page_action", description: "Execute one validated page action. Consequential actions pause for user approval.", inputSchema: { type: "object", required: ["tabId", "action"], properties: { tabId: { type: "integer" }, action: { type: "object" } }, additionalProperties: false } },
  { name: "browser.capture_screenshot", description: "Capture the active tab screenshot.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser.list_downloads", description: "List recent Chrome downloads.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser.download_file", description: "Download a user-requested HTTP or HTTPS file. Requires approval.", inputSchema: { type: "object", required: ["url"], properties: { url: { type: "string" }, filename: { type: "string" } }, additionalProperties: false } },
  { name: "workspace.list_files", description: "List files in the user-selected workspace folder.", inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false } },
  { name: "workspace.read_file", description: "Read a UTF-8 text file from the user-selected workspace, up to 500 KB.", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false } },
  { name: "workspace.write_file", description: "Write or overwrite a UTF-8 text file in the selected workspace, up to 500 KB. Requires approval.", inputSchema: { type: "object", required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string", maxLength: 500000 } }, additionalProperties: false } },
  { name: "workspace.create_directory", description: "Create a directory inside the selected workspace.", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false } },
  { name: "workspace.delete_file", description: "Delete a file from the selected workspace. Requires approval.", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false } },
  { name: "browser.inspect_network", description: "Inspect a short window of network metadata. Requires approval.", inputSchema: { type: "object", properties: { durationMs: { type: "integer", minimum: 1000, maximum: 60000 } }, additionalProperties: false } }
];

function cancelNativeRequest(requestId) {
  sendNative({ type: "TOOL_CANCEL", requestId });
  const resolve = pending.get(requestId);
  if (resolve) { pending.delete(requestId); resolve({ error: "The external client disconnected before the tool completed." }); }
}

function callExtension(name, args, onRequestId) {
  if (pending.size >= 16) return Promise.reject(new Error("The local bridge is busy. Try again shortly."));
  const requestId = "native-" + (++requestCounter) + "-" + randomBytes(6).toString("hex");
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(requestId);
      sendNative({ type: "TOOL_CANCEL", requestId });
      reject(new Error("OmniBrowse did not respond within the tool timeout."));
    }, REQUEST_TIMEOUT_MS);
    pending.set(requestId, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(String(message.error)));
      else resolve(message.result);
    });
    onRequestId?.(requestId);
    sendNative({ type: "TOOL_CALL", requestId, name, args });
  });
}

async function handleMcpRequest(req, res, token, port) {
  if (req.method !== "POST") return json(res, 405, { error: "MCP endpoint accepts POST requests only." });
  if (!authorized(req, token, port)) return json(res, 401, { error: "Unauthorized local bridge request." });
  const accept = req.headers.accept || "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return json(res, 406, { error: "MCP clients must accept application/json and text/event-stream." });
  if (!(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "MCP requests must use application/json." });

  let body;
  try { body = await readJson(req); } catch (error) { return json(res, 400, { error: error instanceof Error ? error.message : "Invalid JSON request." }); }
  const id = body?.id;
  const rpcError = (status, code, message, data) => json(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
  if (body?.jsonrpc !== "2.0" || typeof body.method !== "string" || id === undefined || id === null || !(typeof id === "string" || Number.isInteger(id))) return rpcError(400, -32600, "Invalid JSON-RPC request.");

  const params = body.params && typeof body.params === "object" ? body.params : {};
  const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
  const requestedVersion = meta["io.modelcontextprotocol/protocolVersion"];
  const capabilities = meta["io.modelcontextprotocol/clientCapabilities"];
  if (typeof requestedVersion !== "string" || !capabilities || typeof capabilities !== "object") return rpcError(400, -32602, "Every MCP request must declare protocolVersion and clientCapabilities in params._meta.");
  if (requestedVersion !== "2026-07-28") return rpcError(400, -32022, "Unsupported protocol version", { supported: ["2026-07-28"], requested: requestedVersion });

  const methodHeader = req.headers["mcp-method"];
  if (methodHeader !== body.method || req.headers["mcp-protocol-version"] !== requestedVersion) return rpcError(400, -32020, "MCP request metadata headers do not match the JSON-RPC body.");
  if (body.method === "tools/call" && req.headers["mcp-name"] !== params.name) return rpcError(400, -32020, "Mcp-Name header does not match params.name.");

  const serverMeta = { "io.modelcontextprotocol/serverInfo": { name: "OmniBrowse", version: HOST_VERSION } };
  const complete = (result) => json(res, 200, { jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: serverMeta } });

  if (body.method === "server/discover") {
    return complete({
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      instructions: "OmniBrowse provides browser automation tools. Destructive and sensitive operations pause for user approval. Never assume approval or replay uncertain actions.",
      ttlMs: 60_000,
      cacheScope: "private"
    });
  }
  if (body.method === "tools/list") return complete({ tools, ttlMs: 30_000, cacheScope: "private" });
  if (body.method === "tools/call") {
    if (typeof params.name !== "string" || !tools.some((tool) => tool.name === params.name)) {
      return complete({ content: [{ type: "text", text: "Unknown tool name." }], isError: true });
    }
    try {
      let nativeRequestId;
      res.once("close", () => { if (!res.writableEnded && nativeRequestId) cancelNativeRequest(nativeRequestId); });
      const result = await callExtension(params.name, params.arguments && typeof params.arguments === "object" ? params.arguments : {}, (requestId) => { nativeRequestId = requestId; });
      if (res.destroyed || res.writableEnded) return;
      if (params.name === "browser.capture_screenshot" && result && typeof result === "object" && typeof result.imageDataUrl === "string") {
        const imageMatch = /^data:image\/(png|jpeg);base64,(.+)$/s.exec(result.imageDataUrl);
        if (imageMatch) return complete({ content: [{ type: "image", data: imageMatch[2], mimeType: "image/" + imageMatch[1] }], structuredContent: { captured: true }, isError: false });
      }
      return complete({
        content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }],
        ...(result && typeof result === "object" && !Array.isArray(result) ? { structuredContent: result } : {}),
        isError: false
      });
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      return complete({ content: [{ type: "text", text: error instanceof Error ? error.message : "Tool call failed." }], isError: true });
    }
  }
  return rpcError(404, -32601, "Method not found: " + body.method);
}

function startServer() {
  const token = randomBytes(32).toString("base64url");
  server = createServer(async (req, res) => {
    const now = Date.now();
    while (requestTimes.length && requestTimes[0] < now - 60_000) requestTimes.shift();
    if (requestTimes.length >= 120) return json(res, 429, { error: "Local bridge rate limit exceeded." });
    requestTimes.push(now);
    const port = server.address().port;
    if (!authorized(req, token, port)) return json(res, 401, { error: "Unauthorized local bridge request." });
    if (req.url === "/mcp") return handleMcpRequest(req, res, token, port);
    if (req.method === "GET" && req.url === "/v1/health") return json(res, 200, { ok: true, version: HOST_VERSION });
    if (req.method === "GET" && req.url === "/v1/tools") return json(res, 200, { tools });
    if (req.method === "POST" && req.url === "/v1/tools/call") {
      try {
        const body = await readJson(req);
        if (!body || typeof body.name !== "string" || !tools.some((tool) => tool.name === body.name)) return json(res, 400, { error: "Unknown tool name." });
        let nativeRequestId;
        res.once("close", () => { if (!res.writableEnded && nativeRequestId) cancelNativeRequest(nativeRequestId); });
        const result = await callExtension(body.name, body.arguments && typeof body.arguments === "object" ? body.arguments : {}, (id) => { nativeRequestId = id; });
        if (!res.destroyed && !res.writableEnded) return json(res, 200, { ok: true, result });
      } catch (error) {
        if (!res.destroyed && !res.writableEnded) return json(res, 400, { ok: false, error: error instanceof Error ? error.message : "Tool call failed." });
      }
    }
    return json(res, 404, { error: "Not found." });
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") process.exit(1);
    sendNative({ type: "READY", version: HOST_VERSION, endpoint: "http://127.0.0.1:" + address.port, token });
  });
}

process.stdin.on("data", readNativeMessages);
process.stdin.on("end", () => {
  for (const resolve of pending.values()) resolve({ error: "Native bridge disconnected." });
  pending.clear();
  server?.close();
  process.exit(0);
});
process.on("uncaughtException", (error) => {
  process.stderr.write("OmniBrowse native host error: " + error.message + "\n");
});
startServer();
