import assert from "node:assert/strict";
import type { Message, Run } from "../shared/types";
import { buildRunReport, runMessagesFor, runReportFilename } from "../panel/report";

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

const run: Run = {
  id: "run_abc123",
  chatId: "chat_1",
  goal: "compare the two carts",
  status: "done",
  model: "gpt-4o",
  startedAt: Date.UTC(2026, 11, 14, 10),
  endedAt: Date.UTC(2026, 11, 14, 10, 3),
  steps: 3,
  toolCalls: 2,
  promptTokens: 1200,
  completionTokens: 300
};

function msgs(): Message[] {
  return [
    {
      id: "m1",
      chatId: "chat_1",
      seq: 1,
      role: "user",
      parts: [{ type: "text", text: "compare the two carts" }],
      createdAt: run.startedAt,
      runId: run.id
    },
    {
      id: "m2",
      chatId: "chat_1",
      seq: 2,
      role: "assistant",
      parts: [
        {
          type: "tool",
          callId: "c1",
          name: "page_snapshot",
          args: { tabId: 1 },
          status: "ok",
          approval: "not-required",
          startedAt: run.startedAt + 1000,
          finishedAt: run.startedAt + 2000,
          outcome: { ok: true, summary: "42 nodes", ms: 900 }
        }
      ],
      createdAt: run.startedAt + 1500,
      runId: run.id
    },
    {
      id: "m3",
      chatId: "chat_1",
      seq: 3,
      role: "assistant",
      parts: [{ type: "text", text: "Cart A is $10 cheaper." }],
      createdAt: run.startedAt + 2500,
      runId: run.id
    },
    {
      id: "other",
      chatId: "chat_1",
      seq: 4,
      role: "user",
      parts: [{ type: "text", text: "unrelated later chat" }],
      createdAt: run.startedAt + 4000
      // no runId -> must be excluded from this run's report
    }
  ];
}

console.log("run report");

await check("runMessagesFor keeps only this run's messages, in order", () => {
  const rows = runMessagesFor(run, msgs());
  assert.deepEqual(rows.map((m) => m.id), ["m1", "m2", "m3"]);
});

await check("buildRunReport is a standalone, printable HTML document", () => {
  const html = buildRunReport(run, msgs(), { costPerMTokIn: 1, costPerMTokOut: 2, maxSpendPerRun: 0.05 });
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<style>/);
  assert.doesNotMatch(html, /<script|src=|href=https?:\/\//, "no external resources or scripts (MV3-safe)");
  assert.match(html, /compare the two carts/);
  assert.match(html, /gpt-4o/);
});

await check("the report shows the goal, a status badge and token/cost stats", () => {
  const html = buildRunReport(run, msgs(), { costPerMTokIn: 1, costPerMTokOut: 2, maxSpendPerRun: 0 });
  assert.match(html, /<span class="badge done">complete<\/span>/);
  assert.match(html, /compare the two carts/);
  assert.match(html, /1200/);
  assert.match(html, /300/);
  // 1200 in + 300 out @ $1/$2 = $0.0012 -> a non-"free" cost figure
  assert.match(html, /\$\d/);
});

await check("model and user text is HTML-escaped, so injected markup shows as text", () => {
  const hostile: Message[] = [
    {
      id: "m1",
      chatId: "chat_1",
      seq: 1,
      role: "assistant",
      parts: [{ type: "text", text: "<img src=x onerror=alert(1)> & <script>" }],
      createdAt: run.startedAt,
      runId: run.id
    }
  ];
  const html = buildRunReport(run, hostile);
  assert.doesNotMatch(html, /<img src=/, "no live injected element");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, "text is entity-escaped");
});

await check("tool calls render their name, args and outcome summary", () => {
  const html = buildRunReport(run, msgs());
  assert.match(html, /page_snapshot/);
  assert.match(html, /&quot;tabId&quot;:1/);
  assert.match(html, /42 nodes/);
});

await check("a run with no transcript gets an explicit empty note, not a crash", () => {
  const html = buildRunReport(run, []);
  assert.match(html, /no message transcript/);
});

await check("an erroring run shows its error line and the right badge", () => {
  const failed = { ...run, status: "error" as const, error: "provider 401" };
  const html = buildRunReport(failed, []);
  assert.match(html, /<span class="badge error">error<\/span>/);
  assert.match(html, /provider 401/);
});

await check("runReportFilename is stable and includes a slugged run id", () => {
  const name = runReportFilename(run);
  // run id run_abc123 -> slug runabc123 -> first 8 chars runabc12
  assert.match(name, /^omnibrowse-run-20261214-runabc12\.html$/);
});

console.log(`\n${passed} report checks passed${process.exitCode ? " (with failures)" : ""}\n`);
