import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import { DEFAULT_SETTINGS, type Message, type Run, type Settings } from "../shared/types";

installIdbShim();

const {
  evaluateSkillEligibility,
  buildSkillDigest,
  parseSkillCandidates,
  extractSkillReview,
  saveSkillCandidates,
  hasUserCorrection,
  MIN_TOOL_CALLS
} = await import("../runtime/skills/extraction");
const { listSkills, deleteSkill } = await import("../runtime/skills/store");
const { loadPendingLearningReviews } = await import("../runtime/learning");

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

function toolPart(callId: string, name: string, status: "ok" | "error" = "ok") {
  return {
    type: "tool" as const,
    callId,
    name,
    args: {},
    status,
    approval: "not-required" as const,
    startedAt: 0,
    finishedAt: 10,
    outcome: { ok: status === "ok", summary: "ok", content: "ok" }
  };
}

function assistantWith(tools: Array<{ callId: string; name: string; status?: "ok" | "error" }>): Message {
  return {
    id: `m_${Math.random().toString(36).slice(2)}`,
    chatId: "chat",
    seq: 1,
    role: "assistant",
    parts: tools.map((t) => toolPart(t.callId, t.name, t.status ?? "ok")),
    createdAt: 0
  };
}

const baseRun = (goal: string): Run => ({
  id: "run_1",
  chatId: "chat",
  goal,
  status: "done",
  model: "test",
  startedAt: 0,
  steps: 3,
  toolCalls: 5,
  promptTokens: 0,
  completionTokens: 0
});

const settings = (patch: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, apiKey: "k", model: "m", ...patch });

console.log("\nskill eligibility");

await check("a short, clean run is not eligible", async () => {
  const result = evaluateSkillEligibility({
    run: baseRun("open the page"),
    messages: [assistantWith([{ callId: "c1", name: "page_snapshot" }])],
    status: "done",
    settings: settings()
  });
  assert.equal(result.eligible, false);
});

await check(`a run with ${MIN_TOOL_CALLS}+ tool calls is eligible`, async () => {
  const result = evaluateSkillEligibility({
    run: baseRun("find the cheapest flight"),
    messages: [
      assistantWith([
        { callId: "c1", name: "page_snapshot" },
        { callId: "c2", name: "page_click" },
        { callId: "c3", name: "page_type" },
        { callId: "c4", name: "page_snapshot" },
        { callId: "c5", name: "page_click" }
      ])
    ],
    status: "done",
    settings: settings()
  });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, ["long-run"]);
});

await check("a run that recovered from a tool error is eligible", async () => {
  const result = evaluateSkillEligibility({
    run: baseRun("open the settings"),
    messages: [
      assistantWith([
        { callId: "c1", name: "page_snapshot" },
        { callId: "c2", name: "page_click", status: "error" },
        { callId: "c3", name: "page_snapshot" }
      ])
    ],
    status: "done",
    settings: settings()
  });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, ["error-recovery"]);
});

await check("a user correction makes the run eligible", async () => {
  const result = evaluateSkillEligibility({
    run: baseRun("no, I meant the second link"),
    messages: [assistantWith([{ callId: "c1", name: "page_snapshot" }, { callId: "c2", name: "page_click" }])],
    status: "done",
    settings: settings()
  });
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, ["user-correction"]);
});

await check("a failed or cancelled run is never eligible", async () => {
  for (const status of ["error", "cancelled", "budget"] as const) {
    const result = evaluateSkillEligibility({
      run: baseRun("no, I meant the second link"),
      messages: [assistantWith([{ callId: "c1", name: "page_snapshot" }, { callId: "c2", name: "page_click" }])],
      status,
      settings: settings()
    });
    assert.equal(result.eligible, false, `status ${status} must not be eligible`);
  }
});

await check("disabling skill proposals turns eligibility off", async () => {
  const result = evaluateSkillEligibility({
    run: baseRun("no, I meant the second link"),
    messages: [assistantWith([{ callId: "c1", name: "page_snapshot" }, { callId: "c2", name: "page_click" }])],
    status: "done",
    settings: settings({ skillProposal: false })
  });
  assert.equal(result.eligible, false);
});

console.log("\nskill digest and parsing");

await check("hasUserCorrection spots correction phrasing", async () => {
  assert.equal(hasUserCorrection("no, that's the wrong button"), true);
  assert.equal(hasUserCorrection("actually use the search box"), true);
  assert.equal(hasUserCorrection("open the pricing page"), false);
});

await check("digest includes the goal, tool calls and the final answer", async () => {
  const digest = buildSkillDigest(
    [
      assistantWith([{ callId: "c1", name: "page_snapshot" }]),
      {
        id: "m2",
        chatId: "chat",
        seq: 2,
        role: "assistant",
        parts: [{ type: "text", text: "I found the price." }],
        createdAt: 1
      }
    ],
    baseRun("find the price")
  );
  assert.match(digest, /Goal: find the price/);
  assert.match(digest, /Tool page_snapshot/);
  assert.match(digest, /Final answer: I found the price\./);
});

await check("parses candidates from fenced or prose-wrapped JSON", async () => {
  const raw = 'Sure!\n```json\n{"skills":[{"name":"Export GitHub Issues","description":"Export issues to a table.","whenToUse":"When asked for an issue list","body":"1. Open the issues page\\n2. Snapshot\\n3. Read the table"}]}\n```';
  const candidates = parseSkillCandidates(raw);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.name, "export-github-issues");
  assert.match(candidates[0]?.body ?? "", /Open the issues page/);
});

await check("drops candidates without a name or body", async () => {
  assert.deepEqual(parseSkillCandidates('{"skills":[{"name":"","body":"x"}]}'), []);
  assert.deepEqual(parseSkillCandidates("not json at all"), []);
});

console.log("\nskill extraction pipeline");

await check("a provider result becomes a pending review, then a skill", async () => {
  const run = baseRun("no, I meant the second link");
  const messages = [assistantWith([{ callId: "c1", name: "page_snapshot" }, { callId: "c2", name: "page_click" }])];
  const digest = buildSkillDigest(messages, run);

  const result = await extractSkillReview({
    run,
    messages,
    settings: settings(),
    status: "done",
    digest,
    provider: async () =>
      JSON.stringify({
        skills: [
          {
            name: "open-second-search-result",
            description: "Open the second result of a search.",
            whenToUse: "When the user asks for the second link",
            body: "1. page_snapshot\n2. page_find with the query\n3. page_click the second match"
          }
        ]
      })
  });

  assert.equal(result.saved, true);
  if (!result.saved) return;
  assert.equal(result.review.candidates.length, 1);

  const pending = await loadPendingLearningReviews();
  const stored = pending.find((review) => review.id === result.review.id);
  assert.equal(stored?.skills.length, 1, "the skill wrapper writes to the unified pending store");
  assert.equal(stored?.memories.length, 0);

  const count = await saveSkillCandidates(result.review, ["1"]);
  assert.equal(count, 1);

  const skills = await listSkills();
  const saved = skills.find((skill) => skill.name === "open-second-search-result");
  assert.ok(saved, "skill was not saved");
  for (const skill of skills) await deleteSkill(skill.id);
});

await check("a provider that returns no candidates saves nothing", async () => {
  const run = baseRun("no, I meant the second link");
  const messages = [assistantWith([{ callId: "c1", name: "page_snapshot" }, { callId: "c2", name: "page_click" }])];
  const result = await extractSkillReview({
    run,
    messages,
    settings: settings(),
    status: "done",
    digest: buildSkillDigest(messages, run),
    provider: async () => '{"skills":[]}'
  });
  assert.equal(result.saved, false);
  if (!result.saved) assert.equal(result.reason, "no-candidates");
});

console.log(`\n${passed} skill-extraction checks passed${process.exitCode ? " (with failures)" : ""}\n`);
