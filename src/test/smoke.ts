import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Message } from "../shared/types";
import { renderSnapshot, subtreeOf } from "../shared/protocol";
import { validateArgs } from "../tools/schema";
import { parseTextProtocol } from "../providers/text-protocol";
import { buildTranscript, trimHistory } from "../runtime/context";
import { normalizeUrl, isScriptableUrl } from "../lib/url";
import { chatCompletionsUrl } from "../providers/openai";
import { readSse } from "../providers/sse";
import { ALL_TOOLS, MODEL_TOOLS, DEFAULT_GROUPS } from "../tools/registry";
import { toOpenAITools } from "../tools/registry";

let passed = 0;

function test(name: string, fn: () => void | Promise<void>): void {
  try {
    const result = fn();
    if (result instanceof Promise) {
      result.then(() => {
        passed += 1;
        console.log(`  ok  ${name}`);
      });
    } else {
      passed += 1;
      console.log(`  ok  ${name}`);
    }
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  console.log("\nschema validation");

  const schema = {
    type: "object" as const,
    properties: {
      ref: { type: "string" as const, description: "" },
      count: { type: "number" as const, description: "", minimum: 1, maximum: 5 },
      mode: { type: "string" as const, description: "", enum: ["a", "b"] }
    },
    required: ["ref"]
  };

  test("accepts valid args", () => {
    const result = validateArgs(schema, { ref: "e1", count: 3, mode: "a" });
    assert.equal(result.ok, true);
  });

  test("rejects a missing required field", () => {
    const result = validateArgs(schema, { count: 2 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /missing required "ref"/);
  });

  test("coerces numeric strings", () => {
    const result = validateArgs(schema, { ref: "e1", count: "4" });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.count, 4);
  });

  test("enforces enum membership", () => {
    const result = validateArgs(schema, { ref: "e1", mode: "z" });
    assert.equal(result.ok, false);
  });

  test("enforces numeric bounds", () => {
    assert.equal(validateArgs(schema, { ref: "e1", count: 9 }).ok, false);
  });

  test("strips unknown keys", () => {
    const result = validateArgs(schema, { ref: "e1", bogus: true });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal("bogus" in result.value, false);
  });

  console.log("\ntool registry");

  test("every tool has a unique name and a handler", () => {
    const names = new Set<string>();
    for (const tool of ALL_TOOLS) {
      assert.equal(names.has(tool.name), false, `duplicate tool ${tool.name}`);
      names.add(tool.name);
      assert.ok(tool.description.length > 30, `${tool.name} description is too short`);
      assert.equal(tool.parameters.type, "object");
    }
  });

  test("openai schema carries name and parameters", () => {
    const tools = toOpenAITools(DEFAULT_GROUPS);
    assert.ok(tools.length > 10);
    assert.ok(tools.length <= MODEL_TOOLS.length);
    const page = tools.find((tool) => tool.function.name === "page");
    assert.ok(page);
    assert.equal(page.type, "function");
    const params = page.function.parameters as { properties?: { op?: { enum?: string[] } } };
    assert.ok(params.properties?.op?.enum?.includes("snapshot"), "page exposes snapshot as an op");
  });

  console.log("\ntext protocol");

  test("parses a single fenced call", () => {
    const parsed = parseTextProtocol('Let me look.\n```json\n{"tool":"page_snapshot","args":{"mode":"interactive"}}\n```');
    assert.equal(parsed.calls.length, 1);
    assert.equal(parsed.calls[0]?.name, "page_snapshot");
    assert.deepEqual(parsed.calls[0]?.args, { mode: "interactive" });
    assert.equal(parsed.text, "Let me look.");
  });

  test("parses an array of calls", () => {
    const parsed = parseTextProtocol('```json\n[{"tool":"tab_list","args":{}},{"tool":"page_text","args":{}}]\n```');
    assert.equal(parsed.calls.length, 2);
  });

  test("leaves plain prose alone", () => {
    const parsed = parseTextProtocol("The page shows three plans.");
    assert.equal(parsed.calls.length, 0);
    assert.equal(parsed.text, "The page shows three plans.");
  });

  test("ignores malformed json blocks", () => {
    const parsed = parseTextProtocol("```json\n{ not json }\n```");
    assert.equal(parsed.calls.length, 0);
  });

  console.log("\ntranscript assembly");

  const userMessage: Message = {
    id: "m1",
    chatId: "c1",
    seq: 1,
    role: "user",
    parts: [{ type: "text", text: "open the docs" }],
    createdAt: 0
  };

  const assistantMessage: Message = {
    id: "m2",
    chatId: "c1",
    seq: 2,
    role: "assistant",
    parts: [
      { type: "text", text: "Looking." },
      {
        type: "tool",
        callId: "call_1",
        name: "page_snapshot",
        args: { mode: "full" },
        status: "ok",
        approval: "not-required",
        startedAt: 0,
        finishedAt: 5,
        outcome: { ok: true, summary: "3 nodes", content: "[e1] button \"Go\"" }
      }
    ],
    createdAt: 0
  };

  test("native mode emits tool_calls plus tool results", () => {
    const transcript = buildTranscript([userMessage, assistantMessage], "native");
    assert.equal(transcript.length, 3);
    assert.equal(transcript[0]?.role, "user");
    const assistant = transcript[1] as { role: string; tool_calls?: Array<{ id: string }> };
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.tool_calls?.length, 1);
    assert.equal(assistant.tool_calls?.[0]?.id, "call_1");
    const toolMessage = transcript[2] as { role: string; tool_call_id?: string; content?: string };
    assert.equal(toolMessage.role, "tool");
    assert.equal(toolMessage.tool_call_id, "call_1");
    assert.equal(toolMessage.content, "[e1] button \"Go\"");
  });

  test("text mode converts results into user turns", () => {
    const transcript = buildTranscript([userMessage, assistantMessage], "text");
    assert.equal(transcript.length, 3);
    assert.equal(transcript[2]?.role, "user");
    assert.match(String(transcript[2]?.content), /TOOL RESULT page_snapshot/);
  });

  test("denied tools produce an instruction not to retry", () => {
    const denied: Message = {
      ...assistantMessage,
      parts: [
        {
          type: "tool",
          callId: "call_9",
          name: "tab_close",
          args: { tabId: 4 },
          status: "denied",
          approval: "denied",
          startedAt: 0
        }
      ]
    };
    const transcript = buildTranscript([denied], "native");
    const toolMessage = transcript.at(-1) as { content?: string };
    assert.match(String(toolMessage.content), /denied/i);
  });

  test("trimHistory keeps the tail and reports trimming", () => {
    const messages: Message[] = [];
    for (let i = 0; i < 40; i += 1) {
      messages.push({
        id: `x${i}`,
        chatId: "c1",
        seq: i,
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: "x".repeat(4000) }],
        createdAt: i
      });
    }
    const trimmed = trimHistory(messages, 5000);
    assert.equal(trimmed.trimmed, true);
    assert.ok(trimmed.messages.length < messages.length);
    assert.equal(trimmed.messages.at(-1)?.id, "x39");
  });

  console.log("\nsnapshot rendering");

  test("renders refs with role, name, value and flags", () => {
    const text = renderSnapshot([
      { ref: "e1", role: "button", name: "Sign in", depth: 0, flags: [] },
      { ref: "e2", role: "textbox", name: "Email", depth: 1, value: "a@b.c", flags: ["required"] }
    ]);
    assert.equal(text, '[e1] button "Sign in"\n  [e2] textbox "Email" value="a@b.c" required');
  });

  test("subtreeOf expands the run of deeper nodes under a ref", () => {
    const nodes = [
      { ref: "e1", role: "link", name: "Home", depth: 0, flags: [] },
      { ref: "e2", role: "article", name: "", depth: 0, flags: [] },
      { ref: "e3", role: "heading", name: "Title", depth: 1, flags: [] },
      { ref: "e4", role: "paragraph", name: "Body", depth: 2, flags: [] },
      { ref: "e5", role: "button", name: "Buy", depth: 1, flags: ["interactive"] },
      { ref: "e6", role: "link", name: "Next", depth: 0, flags: [] }
    ];
    const sub = subtreeOf(nodes, "e2");
    assert.equal(sub.root?.ref, "e2");
    assert.deepEqual(sub.nodes.map((n) => n.ref), ["e2", "e3", "e4", "e5"], "the article's children, not the next top-level link");
    assert.equal(sub.truncated, false);
  });

  test("subtreeOf returns an empty, untruncated result for an unknown ref", () => {
    const sub = subtreeOf([{ ref: "e1", role: "link", depth: 0, flags: [] }], "e99");
    assert.equal(sub.root, null);
    assert.equal(sub.nodes.length, 0);
    assert.equal(sub.truncated, false);
  });

  test("subtreeOf truncates at max and flags it", () => {
    const nodes = [
      { ref: "r", role: "article", depth: 0, flags: [] },
      { ref: "c1", role: "text", depth: 1, flags: [] },
      { ref: "c2", role: "text", depth: 1, flags: [] },
      { ref: "c3", role: "text", depth: 1, flags: [] }
    ];
    const sub = subtreeOf(nodes, "r", 3);
    assert.equal(sub.nodes.length, 3, "root + 2 children");
    assert.equal(sub.truncated, true);
    assert.deepEqual(sub.nodes.map((n) => n.ref), ["r", "c1", "c2"]);
  });

  console.log("\nurl handling");

  test("adds https to a bare domain", () => {
    assert.equal(normalizeUrl("example.com"), "https://example.com/");
  });

  test("refuses javascript urls", () => {
    assert.throws(() => normalizeUrl("javascript:alert(1)"));
  });

  test("only http, https and file are scriptable", () => {
    assert.equal(isScriptableUrl("https://a.test"), true);
    assert.equal(isScriptableUrl("chrome://settings"), false);
    assert.equal(isScriptableUrl("chrome-extension://abc/x.html"), false);
  });

  test("normalises the chat completions endpoint", () => {
    assert.equal(chatCompletionsUrl("https://api.openai.com/v1"), "https://api.openai.com/v1/chat/completions");
    assert.equal(
      chatCompletionsUrl("https://api.openai.com/v1/chat/completions"),
      "https://api.openai.com/v1/chat/completions"
    );
    assert.equal(chatCompletionsUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1/chat/completions");
  });

  console.log("\nsse parsing");

  await test("reassembles frames split across chunks", async () => {
    const encoder = new TextEncoder();
    const chunks = ['data: {"a":1}\n', '\ndata: {"b":2}\n\ndata: [DONE]\n\n'];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      }
    });
    const frames: string[] = [];
    for await (const frame of readSse(stream)) frames.push(frame.data);
    assert.deepEqual(frames, ['{"a":1}', '{"b":2}', "[DONE]"]);
  });

  await test("ignores comment lines", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": keep-alive\n\ndata: {}\n\n"));
        controller.close();
      }
    });
    const frames: string[] = [];
    for await (const frame of readSse(stream)) frames.push(frame.data);
    assert.deepEqual(frames, ["{}"]);
  });

  await test("the documented tool count matches the live registry", () => {
    const count = MODEL_TOOLS.length;
    const names = MODEL_TOOLS.map((tool) => tool.name);
    assert.equal(new Set(names).size, count, "tool names are unique");
    const readme = readFileSync("README.md", "utf8");
    const capabilities = readFileSync("docs/CAPABILITIES.md", "utf8");
    assert.ok(readme.includes(`${count} tools`), `README must state the live count (${count} tools)`);
    assert.ok(capabilities.includes(`${count} tools`), `CAPABILITIES must state the live count (${count} tools)`);
    const stale = readme.match(/\b(?:77|78|88|94) tools\b/);
    assert.equal(stale, null, "no stale tool count remains in README");
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}\n`);
}

void main();
