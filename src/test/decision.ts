/**
 * Decision provider + service suite. Every request goes to a local node:http
 * server; no real network is used and the API key is a fake test value.
 */

import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { DEFAULT_SETTINGS, type DecisionSettings, type Settings } from "../shared/types";
import {
  DecisionError,
  decisionChoice as providerChoice,
  decisionsUrl,
  normaliseUsage,
  postDecision
} from "../providers/decision";
import {
  DecisionCache,
  DecisionUsageLedger,
  decideChoice,
  decisionCacheKey,
  normalizeDecisionSettings,
  redactedState,
  type DecisionState
} from "../runtime/decisions";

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

const FAKE_KEY = "decision-test-key-000000000000";
const FORBIDDEN = [
  "PAGE_TEXT_SECRET",
  "SNAPSHOT_SECRET",
  "COOKIE_SECRET",
  "STORAGE_SECRET",
  "MEMORY_SECRET",
  "PROFILE_SECRET",
  "CREDENTIAL_SECRET",
  "TOOL_PAYLOAD_SECRET"
];

type Captured = {
  method: string;
  path: string;
  body: Record<string, unknown> | string | null;
  headers: Record<string, string | string[] | undefined>;
};

const captured: Captured[] = [];
type Responder = (request: Captured, response: ServerResponse) => void;
let respond: Responder = (_request, response) => sendJson(response, 200, {});

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  try {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(body);
  } catch {
    // The client may have timed out and closed the socket.
  }
}

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  request.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Captured["body"] = raw;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      // Keep the raw string so malformed-request tests can inspect it.
    }
    const entry: Captured = {
      method: request.method ?? "",
      path: request.url ?? "",
      body,
      headers: request.headers
    };
    captured.push(entry);
    response.on("error", () => undefined);
    respond(entry, response);
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("the test server did not bind a port");
const baseUrl = `http://127.0.0.1:${address.port}`;

function reset(responder: Responder): void {
  captured.length = 0;
  respond = responder;
}

function settings(patch: Partial<DecisionSettings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    decision: {
      ...DEFAULT_SETTINGS.decision,
      enabled: true,
      baseUrl,
      model: "test-model",
      apiKey: FAKE_KEY,
      timeoutMs: 2000,
      ...patch
    }
  };
}

const choiceBody = (overrides: Record<string, unknown> = {}) => ({
  answers: {
    pick: {
      type: "choice",
      choice: "read",
      probabilities: { read: 0.92, act: 0.08 },
      confidence: 0.92,
      ...overrides
    }
  },
  usage: { input_tokens: 120, output_tokens: 8, total_tokens: 128, cost: 0.0002 },
  model: "backing-model-x"
});

const runState: DecisionState = {
  goal: "Book a table for two",
  planStep: "Open the booking page",
  activeHost: "https://restaurant.example/private/path?token=QUERY_SECRET",
  progressNote: "2 of 4 steps done",
  recentTools: [
    { name: "navigate", outcome: "ok" },
    { name: "click", outcome: "error" }
  ]
};

const criteria = { read: "Read the page", act: "Change the page" };

console.log("\ndecision settings");

await check("defaults are disabled and empty, so an unconfigured install is inert", () => {
  assert.equal(DEFAULT_SETTINGS.decision.enabled, false);
  assert.equal(DEFAULT_SETTINGS.decision.baseUrl, "");
  assert.equal(DEFAULT_SETTINGS.decision.endpoint, "");
  assert.equal(DEFAULT_SETTINGS.decision.model, "");
  assert.equal(DEFAULT_SETTINGS.decision.apiKey, "");
  assert.equal(DEFAULT_SETTINGS.decision.timeoutMs, 2500);
  assert.equal(normalizeDecisionSettings(undefined).enabled, false);
  assert.equal(normalizeDecisionSettings({ enabled: true }).timeoutMs, 2500);
  assert.equal(normalizeDecisionSettings({ confidenceThreshold: 7 }).confidenceThreshold, 1);
});

console.log("\ndecision provider");

await check("the endpoint appends /decisions once, or uses a full override", () => {
  assert.equal(decisionsUrl({ baseUrl: "https://provider.example" }), "https://provider.example/decisions");
  assert.equal(decisionsUrl({ baseUrl: "https://provider.example/" }), "https://provider.example/decisions");
  assert.equal(decisionsUrl({ baseUrl: "https://provider.example/api/v1" }), "https://provider.example/api/v1/decisions");
  assert.equal(decisionsUrl({ baseUrl: "https://provider.example/api/v1/" }), "https://provider.example/api/v1/decisions");
  assert.equal(decisionsUrl({ baseUrl: "https://provider.example/api/decisions" }), "https://provider.example/api/decisions");
  assert.equal(
    decisionsUrl({ baseUrl: "https://ignored.example/v1", endpoint: "https://provider.example/custom" }),
    "https://provider.example/custom"
  );
  assert.throws(() => decisionsUrl({ baseUrl: "" }), (error: unknown) => error instanceof DecisionError);
  assert.throws(() => decisionsUrl({ baseUrl: "ftp://provider.example" }), (error: unknown) => error instanceof DecisionError);
});

await check("a choice answer parses with probabilities, confidence and usage", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const result = await providerChoice(
    { baseUrl, model: "test-model", apiKey: FAKE_KEY },
    { state: "Goal: book a table", questionId: "pick", instructions: "Pick one", criteria }
  );

  assert.equal(result.answer.type, "choice");
  assert.equal(result.answer.choice, "read");
  assert.deepEqual(result.answer.probabilities, { read: 0.92, act: 0.08 });
  assert.equal(result.answer.confidence, 0.92);
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 8, totalTokens: 128, cost: 0.0002 });
  assert.equal(result.model, "backing-model-x", "the provider's backing model is passed through, never pinned");

  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.path, "/decisions");
  assert.equal(captured[0]?.method, "POST");
  assert.deepEqual(captured[0]?.body, {
    model: "test-model",
    state: "Goal: book a table",
    questions: { pick: { type: "choice", instructions: "Pick one", criteria } }
  });
  assert.equal(captured[0]?.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.ok(!JSON.stringify(captured[0]?.body).includes(FAKE_KEY), "the key never travels in the body");
});

await check("a full endpoint override replaces the appended /decisions path", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  await providerChoice(
    { baseUrl, endpoint: `${baseUrl}/custom/classify`, model: "m", apiKey: FAKE_KEY },
    { state: "Goal: x", questionId: "pick", instructions: "Pick", criteria }
  );
  assert.equal(captured[0]?.path, "/custom/classify");
});

await check("score and noul questions pass through with their types", async () => {
  reset((_request, response) =>
    sendJson(response, 200, {
      answers: {
        risk: { type: "score", score: 0.35, rationale: "read-only" },
        go: { type: "noul" }
      },
      usage: { prompt_tokens: 10, completion_tokens: 2 }
    })
  );

  const result = await postDecision(
    { baseUrl, model: "m", apiKey: FAKE_KEY },
    {
      model: "m",
      state: "Goal: x",
      questions: {
        risk: { type: "score", instructions: "How risky?", criteria: ["low", "high"] },
        go: { type: "noul", instructions: "Anything to add?" }
      }
    }
  );

  const risk = result.answers.risk;
  assert.ok(risk);
  assert.equal(risk.type, "score");
  if (risk.type === "score") {
    assert.equal(risk.score, 0.35);
    assert.equal(risk.rationale, "read-only");
  }
  assert.equal(result.answers.go?.type, "noul");
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12, cost: 0 });
});

await check("usage spellings are normalised and missing totals are summed", () => {
  assert.deepEqual(normaliseUsage({ promptTokens: 5, completionTokens: 3 }), {
    inputTokens: 5,
    outputTokens: 3,
    totalTokens: 8,
    cost: 0
  });
  assert.deepEqual(normaliseUsage({ input_tokens: "4", output_tokens: "2", total_tokens: "9", cost_usd: "0.5" }), {
    inputTokens: 4,
    outputTokens: 2,
    totalTokens: 9,
    cost: 0.5
  });
  assert.deepEqual(normaliseUsage(undefined), { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 });
});

await check("a timeout is reported as a timeout, not a network error", async () => {
  reset((_request, response) => {
    setTimeout(() => sendJson(response, 200, choiceBody()), 400);
  });

  await assert.rejects(
    providerChoice(
      { baseUrl, model: "m", apiKey: FAKE_KEY, timeoutMs: 80 },
      { state: "Goal: x", questionId: "pick", instructions: "Pick", criteria }
    ),
    (error: unknown) => {
      assert.ok(error instanceof DecisionError);
      assert.equal(error.kind, "timeout");
      assert.match(error.message, /within 80 ms/);
      return true;
    }
  );
});

await check("4xx maps to an http error with provider type/code and no key in the message", async () => {
  reset((_request, response) =>
    sendJson(response, 401, {
      error: { type: "authentication_error", code: "invalid_api_key", message: `bad key ${FAKE_KEY}` }
    })
  );

  await assert.rejects(
    providerChoice(
      { baseUrl, model: "m", apiKey: FAKE_KEY },
      { state: "Goal: x", questionId: "pick", instructions: "Pick", criteria }
    ),
    (error: unknown) => {
      assert.ok(error instanceof DecisionError);
      assert.equal(error.kind, "http");
      assert.equal(error.status, 401);
      assert.equal(error.type, "authentication_error");
      assert.equal(error.code, "invalid_api_key");
      assert.match(error.message, /rejected the API key/);
      assert.ok(!error.message.includes(FAKE_KEY), "the API key is scrubbed from errors");
      return true;
    }
  );
});

await check("5xx maps to an http error carrying its status", async () => {
  reset((_request, response) => sendJson(response, 503, { error: { message: "overloaded" } }));
  await assert.rejects(
    providerChoice(
      { baseUrl, model: "m", apiKey: FAKE_KEY },
      { state: "Goal: x", questionId: "pick", instructions: "Pick", criteria }
    ),
    (error: unknown) => {
      assert.ok(error instanceof DecisionError);
      assert.equal(error.kind, "http");
      assert.equal(error.status, 503);
      assert.match(error.message, /overloaded/);
      return true;
    }
  );
});

console.log("\ndecision service");

await check("an accepted choice is returned with usage and recorded in the ledger", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const ledger = new DecisionUsageLedger();
  const result = await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache: null, usage: ledger });

  assert.equal(result.source, "provider");
  assert.equal(result.choice, "read");
  assert.equal(result.suggestedChoice, "read");
  assert.equal(result.confidence, 0.92);
  assert.equal(result.attempted, true);
  assert.equal(result.questionId, "pick");
  assert.equal(result.model, "backing-model-x");
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 8, totalTokens: 128, cost: 0.0002 });

  const totals = ledger.snapshot();
  assert.equal(totals.calls, 1);
  assert.equal(totals.providerCalls, 1);
  assert.equal(totals.cacheHits, 0);
  assert.equal(totals.fallbacks, 0);
  assert.equal(totals.totalTokens, 128);
  assert.equal(totals.cost, 0.0002);
});

await check("a second identical call is served from the cache without a request", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const cache = new DecisionCache();
  const ledger = new DecisionUsageLedger();

  const first = await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache, usage: ledger });
  const second = await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache, usage: ledger });

  assert.equal(captured.length, 1, "only the first call reaches the provider");
  assert.equal(first.source, "provider");
  assert.equal(second.source, "cache");
  assert.equal(second.attempted, false);
  assert.equal(second.choice, "read");
  assert.equal(second.suggestedChoice, "read");
  assert.deepEqual(second.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 });

  const totals = ledger.snapshot();
  assert.equal(totals.calls, 2);
  assert.equal(totals.providerCalls, 1);
  assert.equal(totals.cacheHits, 1);
  assert.equal(totals.totalTokens, 128);

  await decideChoice(settings(), runState, "pick", "Pick one", { read: "Read", act: "Change" }, { cache, usage: ledger });
  assert.equal(captured.length, 2, "different criteria are a different cache key");
});

await check("the cache key is stable across criteria insertion order", () => {
  const base = { model: "m", state: "s", questionId: "q", instructions: "i" };
  const a = decisionCacheKey({ ...base, criteria: { read: "Read", act: "Change" } });
  const b = decisionCacheKey({ ...base, criteria: { act: "Change", read: "Read" } });
  const c = decisionCacheKey({ ...base, criteria: { read: "Read" } });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

await check("a low-confidence answer falls back but keeps the suggestion", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody({ confidence: 0.4 })));
  const result = await decideChoice(settings({ confidenceThreshold: 0.6 }), runState, "pick", "Pick one", criteria, {
    cache: null
  });

  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "low-confidence");
  assert.equal(result.choice, null);
  assert.equal(result.suggestedChoice, "read");
  assert.equal(result.confidence, 0.4);
  assert.equal(result.attempted, true, "the provider was still called");
  assert.equal(result.usage.totalTokens, 128, "the call's usage is still accounted for");
});

await check("a timeout falls back locally after one attempt", async () => {
  reset((_request, response) => {
    setTimeout(() => sendJson(response, 200, choiceBody()), 400);
  });
  const result = await decideChoice(settings({ timeoutMs: 80 }), runState, "pick", "Pick one", criteria, {
    cache: null,
    timeoutMs: 80
  });

  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "timeout");
  assert.equal(result.choice, null);
  assert.equal(result.attempted, true);
  assert.match(result.error ?? "", /within 80 ms/);
  assert.ok(!(result.error ?? "").includes(FAKE_KEY));
});

await check("a 4xx falls back locally and never leaks the key", async () => {
  reset((_request, response) =>
    sendJson(response, 403, { error: { code: "forbidden", message: `denied ${FAKE_KEY}` } })
  );
  const result = await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache: null });

  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "http");
  assert.equal(result.attempted, true);
  assert.match(result.error ?? "", /rejected the API key/);
  assert.ok(!(result.error ?? "").includes(FAKE_KEY));
});

await check("malformed JSON falls back without throwing", async () => {
  reset((_request, response) => sendJson(response, 200, "{not json"));
  const result = await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache: null });

  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "malformed");
  assert.equal(result.attempted, true);
  assert.match(result.error ?? "", /not valid JSON/);
});

await check("disabled config returns a typed fallback with no network call", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const result = await decideChoice(settings({ enabled: false }), runState, "pick", "Pick one", criteria, {
    cache: null
  });

  assert.equal(captured.length, 0);
  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "disabled");
  assert.equal(result.choice, null);
  assert.equal(result.attempted, false);
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 });
});

await check("empty config returns a typed fallback with no network call", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const result = await decideChoice(settings({ baseUrl: "", endpoint: "", apiKey: "", model: "" }), runState, "pick", "Pick one", criteria, {
    cache: null
  });

  assert.equal(captured.length, 0);
  assert.equal(result.source, "fallback");
  assert.equal(result.reason, "unconfigured");
  assert.equal(result.attempted, false);
});

await check("an empty state or empty criteria falls back without a call", async () => {
  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const emptyState = await decideChoice(settings(), {}, "pick", "Pick one", criteria, { cache: null });
  const emptyCriteria = await decideChoice(settings(), runState, "pick", "Pick one", {}, { cache: null });

  assert.equal(captured.length, 0);
  assert.equal(emptyState.reason, "empty-state");
  assert.equal(emptyCriteria.reason, "invalid-question");
});

console.log("\ndecision redaction");

await check("redactedState renders only the allowlisted fields", () => {
  const rendered = redactedState(runState);
  assert.match(rendered, /Goal: Book a table for two/);
  assert.match(rendered, /Plan step: Open the booking page/);
  assert.match(rendered, /Active host: restaurant\.example/);
  assert.match(rendered, /Recent tools: navigate \(ok\), click \(error\)/);
  assert.match(rendered, /Progress note: 2 of 4 steps done/);
  assert.ok(!rendered.includes("/private/path"), "paths are stripped from the host");
  assert.ok(!rendered.includes("QUERY_SECRET"), "query strings are stripped from the host");
});

await check("forbidden page, storage and tool data never reach the request body", async () => {
  const dirty = {
    ...runState,
    pageText: "PAGE_TEXT_SECRET",
    snapshot: "SNAPSHOT_SECRET",
    cookies: "COOKIE_SECRET",
    storage: { key: "STORAGE_SECRET" },
    memories: ["MEMORY_SECRET"],
    profile: { name: "PROFILE_SECRET" },
    credentials: { password: "CREDENTIAL_SECRET" },
    toolArgs: { selector: "TOOL_PAYLOAD_SECRET" },
    recentTools: [
      { name: "navigate", outcome: "ok", args: "TOOL_PAYLOAD_SECRET" },
      { name: "fill", outcome: "CREDENTIAL_SECRET", args: { value: "PAGE_TEXT_SECRET" } }
    ]
  } as unknown as DecisionState;

  const rendered = redactedState(dirty);
  for (const token of FORBIDDEN) {
    assert.ok(!rendered.includes(token), `${token} must not appear in the rendered state`);
  }
  assert.ok(rendered.includes("fill"), "the tool name is allowlisted");
  assert.ok(!rendered.includes("CREDENTIAL_SECRET"), "an unknown outcome is dropped");

  reset((_request, response) => sendJson(response, 200, choiceBody()));
  const result = await decideChoice(settings(), dirty, "pick", "Pick one", criteria, { cache: null });
  assert.equal(result.source, "provider");

  const wire = JSON.stringify(captured[0]?.body);
  for (const token of FORBIDDEN) {
    assert.ok(!wire.includes(token), `${token} must never appear in the request body`);
  }
  assert.ok(!wire.includes(FAKE_KEY), "the key is only in the Authorization header");
  assert.match(wire, /Book a table for two/);
});

await check("fallbacks are counted by reason in the ledger", async () => {
  reset((_request, response) => sendJson(response, 500, { error: { message: "boom" } }));
  const ledger = new DecisionUsageLedger();
  await decideChoice(settings(), runState, "pick", "Pick one", criteria, { cache: null, usage: ledger });
  await decideChoice(settings({ enabled: false }), runState, "pick", "Pick one", criteria, { cache: null, usage: ledger });

  const totals = ledger.snapshot();
  assert.equal(totals.calls, 2);
  assert.equal(totals.providerCalls, 1);
  assert.equal(totals.fallbacks, 2);
  assert.equal(totals.byReason.http, 1);
  assert.equal(totals.byReason.disabled, 1);
  assert.equal(totals.totalTokens, 0);
});

server.closeAllConnections?.();
await new Promise<void>((resolve) => server.close(() => resolve()));

console.log(`\n${passed} decision checks passed${process.exitCode ? " (with failures)" : ""}\n`);
