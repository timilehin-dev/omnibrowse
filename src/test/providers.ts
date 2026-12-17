import assert from "node:assert/strict";
import { ProviderError } from "../providers/openai";
import { createFallbackStream, isRetryableError, describeProviderError } from "../providers/fallback";
import { parseFallbacks, formatFallbacks, parseMcpServers, formatMcpServers, sanitizeServerName } from "../lib/providers-text";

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

const config = (model: string) => ({ baseUrl: "https://api.example.com/v1", apiKey: "k", model, temperature: 0, maxTokens: 100 });

console.log("\nfallback chain");

await check("network and server errors are retryable, auth errors are not", () => {
  assert.equal(isRetryableError(new ProviderError("rate limited", 429)), true);
  assert.equal(isRetryableError(new ProviderError("server error", 500)), true);
  assert.equal(isRetryableError(new ProviderError("not found", 404)), true);
  assert.equal(isRetryableError(new ProviderError("bad key", 401)), false);
  assert.equal(isRetryableError(new TypeError("Failed to fetch")), true);
  assert.equal(isRetryableError(new Error("something else")), false);
});

await check("a 400 that is not a tool rejection is retryable across providers", () => {
  assert.equal(isRetryableError(new ProviderError("bad request", 400, "unknown field tools")), false);
  assert.equal(isRetryableError(new ProviderError("bad request", 400, "invalid body")), true);
});

await check("falls back to the next provider and emits a notice", async () => {
  const stream = createFallbackStream(async (options) => {
    if (options.config.model === "primary") throw new ProviderError("overloaded", 429);
    return { text: "ok", toolCalls: [], finishReason: "stop" };
  });
  const notices: string[] = [];
  const turn = await stream({
    configs: [config("primary"), config("backup")],
    messages: [{ role: "user", content: "hi" }],
    signal: new AbortController().signal,
    onNotice: (text) => notices.push(text)
  });
  assert.equal(turn.text, "ok");
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? "", /falling back to backup/);
});

await check("never falls back once text has streamed", async () => {
  const models: string[] = [];
  const stream = createFallbackStream(async (options) => {
    models.push(options.config.model);
    // Simulate a stream that emitted tokens and then dropped the connection.
    options.onText?.("partial");
    throw new ProviderError("connection dropped", 500);
  });
  await assert.rejects(
    stream({
      configs: [config("primary"), config("backup")],
      messages: [{ role: "user", content: "hi" }],
      signal: new AbortController().signal
    }),
    /connection dropped/
  );
  assert.deepEqual(models, ["primary"], "no second provider is tried after tokens reached the user");
});

await check("stops at the first non-retryable failure", async () => {
  const models: string[] = [];
  const stream = createFallbackStream(async (options) => {
    models.push(options.config.model);
    throw new ProviderError("unauthorised", 401);
  });
  await assert.rejects(
    stream({ configs: [config("a"), config("b")], messages: [{ role: "user", content: "hi" }], signal: new AbortController().signal })
  );
  assert.deepEqual(models, ["a"]);
});

await check("describes provider errors with their status", () => {
  assert.equal(describeProviderError(new ProviderError("overloaded", 429)), "HTTP 429: overloaded");
});

console.log("\nprovider text parsing");

await check("parses fallback lines, blank keys reuse the primary key", () => {
  const list = parseFallbacks("https://a.example/v1 | model-a | key-a\nhttps://b.example/v1 | model-b", "primary-key");
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { baseUrl: "https://a.example/v1", apiKey: "key-a", model: "model-a" });
  assert.equal(list[1]?.apiKey, "primary-key");
  assert.deepEqual(parseFallbacks("# comment\n\ngarbage", "k"), []);
});

await check("fallback format round-trips", () => {
  const list = parseFallbacks("https://a.example/v1 | model-a | key-a", "k");
  const text = formatFallbacks(list);
  assert.deepEqual(parseFallbacks(text, "k"), list);
});

await check("parses mcp server lines with headers", () => {
  const list = parseMcpServers("search | https://mcp.example.com/mcp | Authorization:Bearer abc;X-Trace:1");
  assert.equal(list.length, 1);
  assert.equal(list[0]?.name, "search");
  assert.equal(list[0]?.url, "https://mcp.example.com/mcp");
  assert.deepEqual(list[0]?.headers, { Authorization: "Bearer abc", "X-Trace": "1" });
});

await check("server names are sanitised for tool naming", () => {
  assert.equal(sanitizeServerName("My Cool Server!"), "my-cool-server");
  assert.equal(sanitizeServerName("--x--"), "x");
});

await check("mcp format round-trips", () => {
  const list = parseMcpServers("search | https://mcp.example.com/mcp | Authorization:Bearer abc");
  const text = formatMcpServers(list);
  const again = parseMcpServers(text);
  assert.deepEqual(again, list);
});

console.log(`\n${passed} provider-chain checks passed${process.exitCode ? " (with failures)" : ""}\n`);
