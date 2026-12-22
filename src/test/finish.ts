import assert from "node:assert/strict";

/**
 * The explicit finish contract: the `finish` tool's schema and validation, the
 * loop's commit path (report on the run, rendered markdown in the chat, no turn
 * after it), and the compatibility fallback for a prose-only answer.
 */

import { runScenario, type Turn } from "./eval-harness";
import { ALL_TOOLS, executeTool } from "../tools/registry";
import { runStore } from "../lib/db";
import { DEFAULT_SETTINGS, type Message } from "../shared/types";
import { fallbackFinishReport, parseFinishReport, renderChatAnswer, renderFinishReport } from "../runtime/finish-report";
import { looksUnfinishedProse } from "../runtime/agent/loop/prose";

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

const validArgs = {
  summary: "Saved the draft.",
  evidence: ["page_snapshot after save showed 'Draft saved'"],
  confidence: "high",
  next_steps: ["Publish when ready"],
  artifacts: ["artifact-1"]
};

/** The text of the last stored assistant message, joined across text parts. */
function lastText(messages: Message[]): string {
  const final = messages[messages.length - 1];
  assert.ok(final, "a message was stored");
  return final.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function toolCtx() {
  return {
    rpc: (async () => ({})) as <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>,
    settings: { ...DEFAULT_SETTINGS, apiKey: "sk-test" },
    signal: new AbortController().signal,
    run: { id: "run-finish-tool", chatId: "chat-finish-tool" },
    toolbox: {
      load: () => undefined,
      catalog: () => [],
      search: () => []
    }
  };
}

console.log("\nfinish contract");

await check("the finish tool is registered with the required schema", () => {
  const definition = ALL_TOOLS.find((candidate) => candidate.name === "finish");
  assert.ok(definition, "finish is in the tool registry");
  assert.equal(definition.effects, "read", "finish does not touch the page");
  assert.equal(definition.approval, "never", "finish never needs approval");
  assert.deepEqual(definition.parameters.required, ["summary", "evidence", "confidence"]);
  const evidence = definition.parameters.properties.evidence as { type: string };
  assert.equal(evidence.type, "array", "evidence is an array");
  const confidence = definition.parameters.properties.confidence as { enum?: string[] };
  assert.deepEqual(confidence.enum, ["high", "medium", "low"]);
  assert.match(definition.description, /only after verifying/i);
  assert.match(definition.description, /evidence/i);
});

await check("parseFinishReport accepts a complete report and drops empty optionals", () => {
  const parsed = parseFinishReport(validArgs);
  assert.ok(parsed.ok, "valid args parse");
  assert.deepEqual(parsed.report, {
    summary: "Saved the draft.",
    evidence: ["page_snapshot after save showed 'Draft saved'"],
    confidence: "high",
    next_steps: ["Publish when ready"],
    artifacts: ["artifact-1"]
  });

  const bare = parseFinishReport({
    summary: "  Done.  ",
    evidence: ["  saw it  "],
    confidence: "low",
    next_steps: [],
    artifacts: []
  });
  assert.ok(bare.ok);
  assert.equal(bare.report.summary, "Done.", "summary is trimmed");
  assert.deepEqual(bare.report.evidence, ["saw it"]);
  assert.equal(bare.report.next_steps, undefined, "an empty next_steps is omitted");
  assert.equal(bare.report.artifacts, undefined, "an empty artifacts is omitted");
});

await check("parseFinishReport rejects missing summary, empty evidence and bad confidence", () => {
  const noSummary = parseFinishReport({ evidence: ["x"], confidence: "high" });
  assert.equal(noSummary.ok, false);
  assert.match(noSummary.ok === false ? noSummary.error : "", /summary/);

  const noEvidence = parseFinishReport({ summary: "Done.", evidence: [], confidence: "high" });
  assert.equal(noEvidence.ok, false, "an empty evidence list is rejected");

  const blankEvidence = parseFinishReport({ summary: "Done.", evidence: ["   "], confidence: "high" });
  assert.equal(blankEvidence.ok, false, "whitespace-only evidence is rejected");

  const badConfidence = parseFinishReport({ summary: "Done.", evidence: ["x"], confidence: "certain" });
  assert.equal(badConfidence.ok, false);
  assert.match(badConfidence.ok === false ? badConfidence.error : "", /confidence/);

  assert.equal(parseFinishReport(null).ok, false, "null args are rejected");
});

await check("the finish handler returns a normal tool outcome and fails invalid args", async () => {
  const ok = await executeTool("finish", validArgs, toolCtx());
  assert.equal(ok.ok, true);
  assert.equal(ok.summary, "finish recorded");
  assert.ok(ok.content?.includes("Saved the draft."), "the rendered report is the tool content");
  assert.deepEqual(ok.data, {
    summary: validArgs.summary,
    evidence: validArgs.evidence,
    confidence: validArgs.confidence,
    next_steps: validArgs.next_steps,
    artifacts: validArgs.artifacts
  });

  const failed = await executeTool("finish", { summary: "Done.", evidence: [], confidence: "high" }, toolCtx());
  assert.equal(failed.ok, false, "empty evidence is a tool failure");
  assert.match(failed.content ?? "", /Re-issue finish/);
});

await check("a finish call ends the run with the report, rendered text and no extra step", async () => {
  const capture = await runScenario({
    chatId: "chat-finish-ok",
    text: "Save the draft",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { calls: [{ name: "finish", args: validArgs }] }
    ]
  });

  const run = capture.finalRun;
  assert.equal(run?.status, "done");
  assert.ok(run?.endedAt, "the run records when it ended");
  assert.equal(run?.toolCalls, 2, "the snapshot and the finish call are both counted");
  assert.deepEqual(run?.report, validArgs, "the parsed report is persisted on the run");
  assert.equal(capture.fetchBodies.length, 2, "the loop stops right after finish");

  const stored = run?.id ? await runStore.get(run.id) : undefined;
  assert.deepEqual(stored?.report, validArgs, "the report survives a reload of the run row");

  const text = lastText(capture.messages);
  assert.equal(text, "Saved the draft.\n\nArtifacts: artifact-1", "the chat shows the concise deliverable");
  assert.ok(!text.includes("Evidence"), "evidence is not repeated in the chat");
  assert.ok(!text.includes("Confidence"), "confidence is not repeated in the chat");
  assert.equal(capture.messages.at(-1)?.final, true, "the deliverable is marked as final");
  assert.deepEqual(run?.report, validArgs, "the full report still carries the evidence, confidence and next steps");

  const finishPart = capture.parts.find((part) => part.name === "finish");
  assert.equal(finishPart?.status, "ok");
});

await check("a call queued behind finish in the same step does not run", async () => {
  const capture = await runScenario({
    chatId: "chat-finish-batch",
    text: "Save then re-read",
    turns: [
      {
        calls: [
          { name: "finish", args: validArgs },
          { name: "page_snapshot", args: { mode: "full" } }
        ]
      }
    ]
  });

  assert.equal(capture.finalRun?.status, "done");
  assert.equal(capture.finalRun?.toolCalls, 1, "only finish ran; the queued snapshot did not");
  const snapshot = capture.parts.find((part) => part.name === "page_snapshot");
  assert.equal(snapshot?.status, "error", "the skipped call is settled, not left running");
  assert.match(snapshot?.outcome?.content ?? "", /finished before this call ran/);
});

await check("an invalid finish does not end the run; a valid one does", async () => {
  const turns: Turn[] = [
    { calls: [{ name: "finish", args: { summary: "Done.", evidence: [], confidence: "high" } }] },
    { calls: [{ name: "finish", args: validArgs }] }
  ];
  const capture = await runScenario({ chatId: "chat-finish-invalid", text: "Save the draft", turns });

  const finishAttempts = capture.attempts.filter((attempt) => attempt.name === "finish");
  assert.equal(finishAttempts.length, 2, "the model got a second chance to finish");
  assert.equal(finishAttempts[0]?.status, "error", "the empty-evidence call was rejected");
  assert.equal(finishAttempts[1]?.status, "ok");
  assert.equal(capture.finalRun?.status, "done");
  assert.equal(capture.finalRun?.report?.confidence, "high", "only the valid report was committed");
});

await check("a prose-only answer still records a low-confidence report", async () => {
  const capture = await runScenario({
    chatId: "chat-finish-fallback",
    text: "Read example.com and tell me the headline",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The headline says Example.", finish: "stop" }
    ]
  });

  const report = capture.finalRun?.report;
  assert.ok(report, "the compatibility path still populates run.report");
  assert.equal(report.confidence, "low", "prose alone never earns high confidence");
  assert.equal(report.summary, "The headline says Example.");
  assert.ok(report.evidence.length > 0, "the report carries the evidence audit");
  assert.equal(capture.finalRun?.status, "done");
  // The user still sees the model's own answer, not a rendered report.
  assert.ok(lastText(capture.messages).includes("The headline says Example."));
  assert.equal(capture.messages.at(-1)?.final, true, "a prose answer is still the run's deliverable");
});

await check("unfinished prose is told apart from a final answer", () => {
  for (const text of [
    "I'll click Save now.",
    "Next, I will open the settings page.",
    "Let me check the second page.",
    "Proceeding.",
    ""
  ]) {
    assert.equal(looksUnfinishedProse(text), true, `should continue: ${JSON.stringify(text)}`);
  }
  for (const text of [
    "The headline says Example.",
    "I will leave the tab open.",
    "Selected Canada.",
    "Closed the tab.",
    "There is no checkout button on this page.",
    "I'll wait for your reply.",
    "I'll go with option A."
  ]) {
    assert.equal(looksUnfinishedProse(text), false, `should finish: ${JSON.stringify(text)}`);
  }
});

await check("a prose-only future action gets one continuation nudge", async () => {
  const capture = await runScenario({
    chatId: "chat-finish-continue",
    text: "Save the draft",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "I'll click Save now." },
      { calls: [{ name: "finish", args: validArgs }] }
    ]
  });

  assert.equal(capture.finalRun?.status, "done");
  assert.equal(capture.finalRun?.report?.confidence, "high", "the model got to the real finish call");
  assert.equal(capture.attempts.filter((attempt) => attempt.name === "finish").length, 1);
  assert.ok(
    capture.fetchBodies.some((body) => JSON.stringify(body.messages ?? "").includes("replied without a tool call")),
    "the continuation nudge reached the next request"
  );
});

await check("fallbackFinishReport keeps the audit verdict in the evidence", () => {
  const report = fallbackFinishReport({
    text: "",
    audit: {
      sentences: 2,
      factual: 1,
      backed: 0,
      unverified: ["the price was $10"],
      note: "1 claim had no page evidence."
    },
    runId: "run-finish-fallback-unit",
    artifactIds: ["artifact-9"]
  });
  assert.equal(report.confidence, "low");
  assert.match(report.summary, /without a written answer/);
  assert.ok(report.evidence.some((item) => item.includes("the price was $10")));
  assert.ok(report.evidence.some((item) => item.includes("1 claim had no page evidence")));
  assert.deepEqual(report.artifacts, ["artifact-9"]);
  assert.ok(renderFinishReport(report).includes("**Confidence:** low"));
  assert.equal(renderChatAnswer(report), "The run ended without a written answer.\n\nArtifacts: artifact-9");
});

console.log(`\n${passed} finish checks passed${process.exitCode ? " (with failures)" : ""}\n`);
