import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { McpClient, extractSseData } = await import("../runtime/mcp/client");
const { mapInputSchema, buildMcpTool, syncMcpTools } = await import("../runtime/mcp/manager");
const { TOOL_BY_NAME, toolsInGroup, clearDynamicTools } = await import("../tools/registry");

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

/** A fake fetch that answers MCP JSON-RPC calls and records every request. */
function fakeFetch(responses: Record<string, unknown>, headers: Record<string, string> = {}) {
  const requests: Array<{ url: string; body: Record<string, unknown>; init: RequestInit }> = [];
  const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(input), body, init: init ?? {} });
    const method = String(body.method ?? "");
    const payload = responses[method];
    const id = body.id;
    if (payload === undefined) {
      return new Response("", { status: 202, headers });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: payload }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...headers }
    });
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

const server = { name: "Search Server", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer abc" } };

console.log("\nmcp client");

await check("extractSseData pulls data lines out of an SSE body", () => {
  const data = extractSseData("event: message\ndata: {\"a\":1}\n\nevent: ping\ndata: [DONE]\n");
  assert.deepEqual(data, ['{"a":1}'], "the OpenAI-style [DONE] sentinel is filtered out");
});

await check("initialize + tools/list + tools/call over JSON-RPC", async () => {
  const { fetchImpl, requests } = fakeFetch({
    initialize: { protocolVersion: "2025-06-18", serverInfo: { name: "s" } },
    "tools/list": {
      tools: [
        { name: "search", description: "Search the web.", inputSchema: { type: "object", properties: { q: { type: "string", description: "query" } }, required: ["q"] } }
      ]
    },
    "tools/call": { content: [{ type: "text", text: "3 results" }] }
  }, { "Mcp-Session-Id": "sess-1" });

  const client = new McpClient(server, fetchImpl);
  await client.connect();
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.name, "search");

  const call = await client.callTool("search", { q: "flights" });
  assert.equal(call.content, "3 results");
  assert.equal(call.isError, false);

  const init = requests[0];
  assert.equal(init.body.method, "initialize");
  assert.equal((init.body.params as Record<string, unknown>).protocolVersion, "2025-06-18");
  const list = requests.find((r) => r.body.method === "tools/list");
  assert.ok(list, "tools/list was sent");
  assert.equal((list.init.headers as Record<string, string>)["Mcp-Session-Id"], "sess-1");
  const authorized = requests.every((r) => (r.init.headers as Record<string, string>)["Authorization"] === "Bearer abc");
  assert.equal(authorized, true, "configured headers must be sent on every request");
});

await check("a JSON-RPC error surfaces as a thrown Error", async () => {
  const { fetchImpl } = fakeFetch({
    initialize: { protocolVersion: "2025-06-18" },
    "tools/list": undefined
  });
  // tools/list returns a JSON-RPC *error* — encode it through a custom responder.
  const client = new McpClient(server, async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (body.method === "tools/list") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  });
  void fetchImpl;
  await assert.rejects(client.listTools(), /Method not found/);
});

await check("an SSE response is parsed for the matching id", async () => {
  const client = new McpClient(server, async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const result =
      body.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "search", description: "d", inputSchema: null }] };
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`;
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
});

console.log("\nmcp tool registration");

await check("mapInputSchema maps types, descriptions and required", () => {
  const schema = mapInputSchema({
    type: "object",
    properties: { q: { type: "string", description: "query" }, limit: { type: "number" }, flag: { type: "bogus" } },
    required: ["q", "unknown"]
  });
  assert.equal(schema.properties.q?.type, "string");
  assert.equal(schema.properties.q?.description, "query");
  assert.equal(schema.properties.limit?.type, "number");
  assert.equal(schema.properties.flag?.type, "string", "unknown types degrade to string");
  assert.deepEqual(schema.required, ["q"], "required entries without a property are dropped");
});

await check("a registered MCP tool is callable through the registry", async () => {
  const { fetchImpl } = fakeFetch({ "tools/call": { content: [{ type: "text", text: "found it" }] } });
  const client = new McpClient(server, fetchImpl);
  const tool = buildMcpTool(server, { name: "search", description: "Search the web.", inputSchema: { type: "object" } }, client);
  assert.equal(tool.name, "mcp_search-server_search");
  assert.equal(tool.group, "mcp");

  const outcome = await tool.handler({ q: "flights" }, {
    rpc: async () => ({}),
    settings: { ...({} as never) },
    signal: new AbortController().signal,
    run: { id: "r", chatId: "c" },
    toolbox: { load() {}, mounted: () => [], catalog: () => [], search: () => [] }
  });
  assert.equal(outcome.ok, true);
  assert.match(outcome.content, /found it/);
});

await check("a server error is reported as a failed outcome, not a throw", async () => {
  const client = new McpClient(server, async () => {
    throw new Error("connection refused");
  });
  const tool = buildMcpTool(server, { name: "search", description: "d", inputSchema: null }, client);
  const outcome = await tool.handler({}, {
    rpc: async () => ({}),
    settings: { ...({} as never) },
    signal: new AbortController().signal,
    run: { id: "r", chatId: "c" },
    toolbox: { load() {}, mounted: () => [], catalog: () => [], search: () => [] }
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.content, /connection refused/);
});

await check("syncMcpTools registers tools into the registry, failures are reported", async () => {
  const good = fakeFetch({
    initialize: {},
    "tools/list": { tools: [{ name: "search", description: "Search.", inputSchema: { type: "object" } }] }
  }).fetchImpl;
  const bad = async () => {
    throw new Error("unreachable");
  };

  clearDynamicTools();
  const result = await syncMcpTools(
    [
      { name: "good-server", url: "https://mcp.example.com/mcp", headers: {} },
      { name: "bad-server", url: "https://down.example/mcp", headers: {} }
    ],
    (serverConfig) => (serverConfig.name === "good-server" ? new McpClient(serverConfig, good) : new McpClient(serverConfig, bad as unknown as typeof fetch))
  );

  assert.equal(result.registered, 1);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0] ?? "", /bad-server/);

  const registered = toolsInGroup("mcp");
  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.name, "mcp_good-server_search");
  assert.ok(TOOL_BY_NAME.get("mcp_good-server_search"), "dynamic tool is in the name index");

  clearDynamicTools();
  assert.equal(toolsInGroup("mcp").length, 0);
  assert.equal(TOOL_BY_NAME.get("mcp_good-server_search"), undefined);
});

console.log(`\n${passed} mcp checks passed${process.exitCode ? " (with failures)" : ""}\n`);
