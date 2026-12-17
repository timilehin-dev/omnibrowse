import assert from "node:assert/strict";

/**
 * Drives one real AgentSession cycle — run.start → tool call → finish — without
 * a browser. `streamCompletion` is pointed at a fake `fetch`, `deps.rpc` fakes
 * the service-worker page broker, and the in-memory IndexedDB shim (installed by
 * the store/memory suites' shared helper) backs the journal, memory and skill
 * stores. This is the loop the whole extension is built around: it exercises
 * journal writes, native tool dispatch, the approval gate, repeat/budget stops
 * and the status-event stream in one place.
 */

import { installIdbShim } from "./idb-shim";
import { AgentSession, type AgentEvents } from "../runtime/agent";
import { savePlan } from "../runtime/planner";
import { saveCheckpoint } from "../runtime/checkpoint";
import { chatStore, runStore } from "../lib/db";
import { DEFAULT_SETTINGS, type Message, type Part, type Settings, type Run, type RunStatus } from "../shared/types";

installIdbShim();

// AgentSession drives its compaction, vision and drift controllers with the
// browser's window.setTimeout/clearTimeout. In the real offscreen host that
// global is always present; when this suite runs on its own (not after the
// ~30 other suites that leak a window global into the shared process) it is
// not. Define a stand-in only when it is missing so the run can reach the
// controller code paths at all. Guarded, so the full gate is unaffected.
if (!(globalThis as { window?: unknown }).window) {
  (globalThis as Record<string, unknown>).window = globalThis;
}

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

type Turn = { text?: string; calls?: Array<{ name: string; args?: Record<string, unknown> }>; finish?: string };

/** Build the provider JSON for one turn (the non-stream completion shape). */
function turnPayload(turn: Turn): Record<string, unknown> {
  const message: Record<string, unknown> = { role: "assistant", content: turn.text ?? "" };
  if (turn.calls && turn.calls.length > 0) {
    message.tool_calls = turn.calls.map((call, index) => ({
      id: `call_${index}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
    }));
  }
  return {
    choices: [{ message, finish_reason: turn.finish ?? (turn.calls?.length ? "tool_calls" : "stop") }],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  };
}

type Captured = {
  statuses: RunStatus[];
  notices: string[];
  runs: Run[];
  toolUpdates: Array<{ messageId: string; status: string; approval?: string; name?: string }>;
  finalRun: Run | undefined;
  fetchBodies: Array<Record<string, unknown>>;
  messages: import("../shared/types").Message[];
};

async function runScenario(opts: {
  chatId: string;
  text: string;
  turns: Turn[];
  settings?: Partial<Settings>;
  approve?: boolean;
  screenshot?: boolean;
  driftVerdicts?: string[];
  source?: import("../shared/types").RunSource;
}): Promise<Captured> {
  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test", ...opts.settings };
  const capture: Captured = {
    statuses: [],
    notices: [],
    runs: [],
    toolUpdates: [],
    finalRun: undefined,
    fetchBodies: [],
    messages: []
  };

  // A fresh provider queue for this scenario.
  const queue = [...opts.turns];
  const driftQueue = [...(opts.driftVerdicts ?? [])];
  const previousFetch = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = (async (_url: unknown, init?: Record<string, unknown>) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capture.fetchBodies.push(body);
    // The Phase-4 drift check is a separate, cheap-model call: it keys on
    // max_tokens 160 and a marker in the prompt. Answer it with a controlled
    // verdict so the test can drive the on-track / drifting / stop ladder.
    const wire = body.messages as Array<Record<string, unknown>>;
    const isDrift =
      body.max_tokens === 160 &&
      (Array.isArray(wire) && wire.some((m) => String(m.content ?? "").includes("auditing whether a browser-agent")));
    if (isDrift) {
      const verdict = driftQueue.shift() ?? "on-track\nStill on goal.";
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: verdict }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 3 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    const next = queue.shift() ?? { text: "Done.", finish: "stop" };
    const payload = turnPayload(next);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  // The page broker: what the service worker would answer.
  const rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T> = async (method, params) => {
    if (method === "page.info") {
      return {
        tabId: 1,
        windowId: 1,
        title: "Example",
        url: "https://example.com/",
        active: true,
        status: "complete"
      } as unknown;
    }
    if (method === "page.op") {
      return {
        result: {
          nodes: [{ ref: "e1", role: "button", name: "Go", depth: 0, interactive: true, flags: [] }],
          total: 1,
          truncated: false,
          url: "https://example.com/",
          title: "Example"
        }
      } as unknown;
    }
    if (method === "tabs.url") {
      return { url: "https://example.com/" } as unknown;
    }
    if (opts.screenshot && method === "page.screenshot") {
      return { dataUrl: "data:image/png;base64,AAAA", tabId: 1 } as unknown;
    }
    // Default: an empty object.
    return {} as unknown;
  };

  const events: AgentEvents = {
    onDraft: () => undefined,
    onDelta: () => undefined,
    onMessage: (message) => {
      capture.messages.push(message);
    },
    onToolUpdate: (messageId, part) => {
      capture.toolUpdates.push({ messageId, status: part.status, approval: part.approval, name: part.name });
    },
    onStatus: (status) => capture.statuses.push(status),
    onRun: (run) => {
      capture.runs.push(run);
      capture.finalRun = run;
    },
    onNotice: (text) => capture.notices.push(text)
  };

  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events,
    requestApproval: async () => opts.approve ?? false,
    source: opts.source ?? "panel"
  });

  try {
    await session.send(opts.chatId, opts.text);
  } finally {
    (globalThis as Record<string, unknown>).fetch = previousFetch;
  }

  return capture;
}

console.log("\nagent loop");

await check("a tool-then-final run finishes done, dispatches the tool and writes the journal", async () => {
  const capture = await runScenario({
    chatId: "chat-happy",
    text: "Read example.com and tell me the headline",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The headline says Example.", finish: "stop" }
    ]
  });

  assert.equal(capture.finalRun?.status, "done", "run ends done");
  assert.equal(capture.finalRun?.toolCalls, 1, "exactly one tool call recorded");
  // Native mode was used, so the first request carried the tool schemas.
  assert.ok(Array.isArray(capture.fetchBodies[0]?.tools), "native request carried tool schemas");
  assert.ok((capture.fetchBodies[0]?.tools as unknown[]).length > 0);
  // The tool part is relayed through onToolUpdate with its FINAL status; the
  // "running" state lives on the draft append (onMessage), not in this stream.
  const toolUpdates = capture.toolUpdates.filter((row) => row.name === "page_snapshot");
  assert.ok(toolUpdates.some((row) => row.status === "ok"), "the tool part finished ok");
  // The status stream ended idle and passed through acting.
  assert.ok(capture.statuses.includes("acting"), "went to acting while the tool ran");
  assert.equal(capture.statuses[capture.statuses.length - 1], "idle", "returned to idle");
  // No error notices on a clean run.
  assert.ok(capture.notices.every((notice) => !notice.includes("Run failed")), "no failure notice");
});

await check("a destructive tool is gated; denial leaves it un-run", async () => {
  const capture = await runScenario({
    chatId: "chat-deny",
    text: "Close the tab",
    approve: false,
    turns: [
      { calls: [{ name: "tab_close", args: { tabId: 1 } }] },
      { text: "Understood, I will not close it.", finish: "stop" }
    ]
  });

  const toolUpdates = capture.toolUpdates.filter((row) => row.name === "tab_close");
  assert.ok(toolUpdates.some((row) => row.approval === "denied"), "the tool was denied");
  assert.ok(toolUpdates.some((row) => row.status === "denied"), "the tool part is marked denied");
  assert.ok(capture.statuses.includes("waiting-approval"), "waited for the approval");
  assert.equal(capture.finalRun?.status, "done", "the run still completes");
  // A denied tool is never executed, so it is not counted in toolCalls.
  assert.equal(capture.finalRun?.toolCalls, 0, "a denied tool does not count as executed");
});

await check("approval lets a destructive tool run", async () => {
  const capture = await runScenario({
    chatId: "chat-approve",
    text: "Close the tab",
    approve: true,
    settings: { approvalMode: "ask" },
    turns: [
      { calls: [{ name: "tab_close", args: { tabId: 1 } }] },
      { text: "Closed.", finish: "stop" }
    ]
  });

  const toolUpdates = capture.toolUpdates.filter((row) => row.name === "tab_close");
  assert.ok(toolUpdates.some((row) => row.approval === "approved"), "the tool was approved");
  assert.ok(toolUpdates.some((row) => row.status === "ok"), "the approved tool ran to ok");
  assert.equal(capture.finalRun?.toolCalls, 1, "an approved tool counts as executed");
});

await check("a step budget stops the run with a budget status", async () => {
  const capture = await runScenario({
    chatId: "chat-budget",
    text: "Keep snapshotting",
    settings: { maxSteps: 1 },
    // Always answer with a tool call, so the loop can never reach a final turn.
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] }
    ]
  });

  assert.equal(capture.finalRun?.status, "budget", "run ends in budget when the step ceiling is hit");
  assert.match(capture.finalRun?.error ?? "", /Stopped after 1 steps/);
  assert.ok(
    capture.notices.some((notice) => /Stopped after 1 steps/i.test(notice)),
    "the user is told about the budget stop"
  );
});

await check("a pre-flight failure (no API key) is surfaced before any run is created", async () => {
  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "" };
  const runs: Run[] = [];
  const session = new AgentSession({
    getSettings: () => settings,
    rpc: (async <T = unknown>(_method: string, _params?: Record<string, unknown>) => ({})) as <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>,
    events: {
      onDraft: () => undefined,
      onDelta: () => undefined,
      onMessage: () => undefined,
      onToolUpdate: () => undefined,
      onStatus: () => undefined,
      onRun: (run) => runs.push(run),
      onNotice: () => undefined
    },
    source: "panel"
  });

  await assert.rejects(session.send("chat-nosave", "hi"), /Add an API key/);
  assert.equal(runs.length, 0, "no Run row was created for a pre-flight failure");
});

await check("independent read-only calls in one step all execute", async () => {
  const capture = await runScenario({
    chatId: "chat-par", text: "Survey the tabs", turns: [
      { calls: [
        { name: "page_snapshot", args: { mode: "interactive" } },
        { name: "page_snapshot", args: { mode: "full" } }
      ] },
      { text: "Two views captured.", finish: "stop" }
    ]
  });
  const snaps = capture.toolUpdates.filter((row) => row.name === "page_snapshot" && row.status === "ok");
  assert.equal(capture.finalRun?.toolCalls, 2, "both read-only calls counted");
  assert.ok(snaps.length >= 2, "both read-only calls finished ok");
});

await check("an approval-gated write still runs in a step and stays ordered", async () => {
  const capture = await runScenario({
    chatId: "chat-mixed", text: "Read then close", approve: true, settings: { approvalMode: "ask" }, turns: [
      { calls: [
        { name: "page_snapshot", args: { mode: "interactive" } },
        { name: "tab_close", args: { tabId: 1 } }
      ] },
      { text: "Done.", finish: "stop" }
    ]
  });
  assert.equal(capture.finalRun?.toolCalls, 2, "both the read and the write ran");
  assert.ok(capture.toolUpdates.some((row) => row.name === "tab_close" && row.approval === "approved"), "the write was approved and ran");
});

// Build the eight distinct snapshot steps the nudge scenario needs: each has a
// unique repeat key (distinct args) so none trips the guard, and each succeeds
// so none trips the failure streak.
function snapshotTurns(count: number): Turn[] {
  return Array.from({ length: count }).map((_, i) => ({
    calls: [{ name: "page_snapshot", args: { mode: "interactive", max: 20 + i * 20 } }]
  }));
}

await check("the knowledge nudge fires after 8 non-knowledge calls and enters the next request", async () => {
  const capture = await runScenario({
    chatId: "chat-nudge", text: "Survey eight views", turns: [...snapshotTurns(8), { text: "All eight noted.", finish: "stop" }]
  });

  // Eight tool calls executed.
  assert.equal(capture.finalRun?.toolCalls, 8, "all eight non-knowledge calls ran");
  // The ninth model request must carry the consolidation reminder.
  const nudgeRequest = capture.fetchBodies.find((m) =>
    JSON.stringify(m.messages ?? []).includes("Consolidation reminder")
  );
  assert.ok(nudgeRequest, "the consolidation reminder reached a model request");
});

await check("the knowledge nudge is suppressed when its setting is off", async () => {
  const capture = await runScenario({
    chatId: "chat-nudge-off", text: "Survey eight views",
    settings: { knowledgeNudge: false }, turns: [...snapshotTurns(8), { text: "Done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 8);
  const anyNudge = capture.fetchBodies.some((m) => JSON.stringify(m.messages ?? []).includes("Consolidation reminder"));
  assert.equal(anyNudge, false, "no reminder when the toggle is off");
});

await check("the progress reflection fires after 6 steps and enters the next request", async () => {
  const capture = await runScenario({
    chatId: "chat-progress", text: "Walk six views", turns: [...snapshotTurns(6), { text: "All six noted.", finish: "stop" }]
  });

  // Six tool-carrying steps ran.
  assert.equal(capture.finalRun?.toolCalls, 6, "all six steps ran");
  // The seventh model call must carry the progress check.
  const reflection = capture.fetchBodies.find((m) =>
    JSON.stringify(m.messages ?? []).includes("Progress check")
  );
  assert.ok(reflection, "the progress check reached a model request");
});

await check("the progress reflection is suppressed when its setting is off", async () => {
  const capture = await runScenario({
    chatId: "chat-progress-off", text: "Walk six views",
    settings: { progressNudge: false }, turns: [...snapshotTurns(6), { text: "Done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 6);
  const anyReflection = capture.fetchBodies.some((m) => JSON.stringify(m.messages ?? []).includes("Progress check"));
  assert.equal(anyReflection, false, "no reflection when the toggle is off");
});

// The plan nudge: a multi-step run (>=3 tool calls) that has no sub-goal
// checklist yet gets ONE reminder to write it - the recovery anchor. It fires
// on the next model call after the third tool call, stays quiet when a plan
// exists or the toggle is off, and never repeats.
await check("the plan nudge fires when a multi-step run has no plan yet", async () => {
  const capture = await runScenario({
    chatId: "chat-plan-nudge", text: "Walk four views", turns: [...snapshotTurns(4), { text: "Planned and done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 4);
  // Once toolCalls reached 3 with no plan, the next model request carries the reminder.
  const nudgeRequest = capture.fetchBodies.find((m) =>
    JSON.stringify(m.messages ?? []).includes("no sub-goal plan")
  );
  assert.ok(nudgeRequest, "the plan reminder reached a model request");
  // It is a one-time reminder: exactly one request carries it.
  const count = capture.fetchBodies.filter((m) => JSON.stringify(m.messages ?? []).includes("no sub-goal plan")).length;
  assert.equal(count, 1, "the plan nudge fires once, not every step");
});

await check("the plan nudge is suppressed when the run already has a plan", async () => {
  const chatId = "chat-plan-nudge-anchored";
  await savePlan({
    chatId,
    goal: "walk four views",
    items: [
      { id: "s1", text: "view one", status: "pending", updatedAt: 0 },
      { id: "s2", text: "view two", status: "pending", updatedAt: 0 }
    ],
    updatedAt: 0
  });
  const capture = await runScenario({
    chatId, text: "Walk four views", turns: [...snapshotTurns(4), { text: "On track.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 4);
  const anyNudge = capture.fetchBodies.some((m) => JSON.stringify(m.messages ?? []).includes("no sub-goal plan"));
  assert.equal(anyNudge, false, "an anchored run gets no plan reminder");
  // The existing plan keeps reaching the model, though - the anchor is intact.
  const first = JSON.stringify(capture.fetchBodies[0]?.messages ?? []);
  assert.ok(first.includes("view one"), "the saved plan still renders into the fresh context");
});

await check("the plan nudge is suppressed when its setting is off", async () => {
  const capture = await runScenario({
    chatId: "chat-plan-nudge-off", text: "Walk four views",
    settings: { planNudge: false }, turns: [...snapshotTurns(4), { text: "Done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 4);
  const anyNudge = capture.fetchBodies.some((m) => JSON.stringify(m.messages ?? []).includes("no sub-goal plan"));
  assert.equal(anyNudge, false, "no plan reminder when the toggle is off");
});

// The planner is a recovery anchor: a plan saved for this chat must re-enter
// every model request through the fresh context, so a run resumed after an
// interruption knows exactly where it left off instead of re-planning.
await check("a saved plan re-enters the model's fresh context (recovery anchor)", async () => {
  const chatId = "chat-planner";
  await savePlan({
    chatId,
    goal: "compare the two carts",
    items: [
      { id: "s1", text: "open site A", status: "done", updatedAt: 0 },
      { id: "s2", text: "open site B", status: "pending", updatedAt: 0 }
    ],
    updatedAt: 0
  });

  const capture = await runScenario({
    chatId,
    text: "continue the cart comparison",
    turns: [{ text: "Resumed at step two.", finish: "stop" }]
  });

  // The fresh-context system message on the very first model call carries the
  // rendered plan block: the goal, a progress line, and the next item.
  const first = JSON.stringify(capture.fetchBodies[0]?.messages ?? []);
  assert.ok(first.includes("sub-goals done"), "the plan progress line reached the model");
  assert.ok(first.includes("compare the two carts"), "the plan goal reached the model");
  assert.ok(first.includes("Next: open site B"), "the next pending sub-goal reached the model");
});

// Each fake turn reports usage {prompt:10, completion:5}, so with $1/M prices
// every step costs $0.000015. A cap of $0.000030 trips on the 3rd step's
// pre-check, after exactly two tool steps have run.
await check("a run stops when its estimated spend reaches the cap", async () => {
  const capture = await runScenario({
    chatId: "chat-spend", text: "Six views, spend-capped",
    settings: { costPerMTokIn: 1, costPerMTokOut: 1, maxSpendPerRun: 0.00003 },
    turns: [...snapshotTurns(6), { text: "Done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 2, "only two steps ran before the cap tripped");
  assert.equal(capture.finalRun?.status, "over-budget", "the run is flagged over-budget");
  assert.match(capture.finalRun?.error ?? "", /spend cap/);
});

await check("the spend cap is a no-op when unset, so a run runs to completion", async () => {
  const capture = await runScenario({
    chatId: "chat-spend-none", text: "Six views, no cap",
    // Prices are set but maxSpendPerRun stays 0 -> the guard never fires.
    settings: { costPerMTokIn: 1, costPerMTokOut: 1 },
    turns: [...snapshotTurns(6), { text: "All six.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.toolCalls, 6, "all six steps ran");
  assert.equal(capture.finalRun?.status, "done");
});

// Vision: when on, a screenshot tool's image rides on the NEXT model call as a
// user content-array part. Driven through a real loop so we assert it actually
// reaches the provider request body, not just the wire builder.
function screenshotTurns(): Turn[] {
  return [
    { calls: [{ name: "page_screenshot", args: {} }] },
    { text: "I can see the page now.", finish: "stop" }
  ];
}

await check("a screenshot reaches the next model call when vision is on", async () => {
  const capture = await runScenario({
    chatId: "chat-vision", text: "Screenshot and read it",
    settings: { vision: true }, screenshot: true,
    turns: screenshotTurns()
  });
  assert.equal(capture.finalRun?.toolCalls, 1, "the screenshot tool ran");
  // The second model call must carry the image part, not just text.
  const imageCall = capture.fetchBodies.find((m) =>
    JSON.stringify(m.messages ?? []).includes("image_url")
  );
  assert.ok(imageCall, "an image_url content part reached a model request");
  const body = JSON.stringify(imageCall?.messages ?? []);
  assert.ok(body.includes("data:image/png;base64,AAAA"));
  assert.ok(body.includes('"detail":"auto"') || body.includes('"detail":"low"'), "the image carries a detail level");
  // The fake screenshot is tiny, so it keeps full detail.
  assert.ok(body.includes('"detail":"auto"'), "a small image sends at auto detail");
});

await check("no image reaches the model when vision is off", async () => {
  const capture = await runScenario({
    chatId: "chat-vision-off", text: "Screenshot, text only",
    settings: { vision: false }, screenshot: true,
    turns: screenshotTurns()
  });
  assert.equal(capture.finalRun?.toolCalls, 1);
  const anyImage = capture.fetchBodies.some((m) => JSON.stringify(m.messages ?? []).includes("image_url"));
  assert.equal(anyImage, false, "vision off keeps the wire text-only");
});

console.log("resume across host restart");

await check("resuming a running run re-seeds the transcript and does not re-run the committed tool", async () => {
  const chatId = "chat-resume";
  const runId = "run-resume";

  // Seed the chat as it would exist after a host death: the user's goal and
  // one assistant turn that already committed a successful tool call.
  await chatStore.save({
    id: chatId, title: "Resume me", createdAt: 0, updatedAt: 0,
    pinned: false, archived: false, messageCount: 0, model: ""
  });
  await chatStore.append({
    id: "m1", chatId, seq: 1, role: "user",
    parts: [{ type: "text", text: "Read example.com and report the node count" }],
    createdAt: 0, runId
  });
  const toolPart: Part = {
    type: "tool",
    callId: "call_committed",
    name: "page_snapshot",
    args: { mode: "interactive" },
    status: "ok",
    outcome: { ok: true, summary: "50 nodes", content: "50 nodes on example.com" },
    approval: "not-required",
    startedAt: 0,
    finishedAt: 0
  };
  await chatStore.append({
    id: "m2", chatId, seq: 2, role: "assistant",
    parts: [{ type: "text", text: "" }, toolPart],
    createdAt: 0, runId
  });

  // The run is left `running` in the store, at the step where the host died.
  const run: Run = {
    id: runId, chatId, goal: "Read example.com and report the node count",
    status: "running", model: "gpt-4o-mini", startedAt: 0,
    steps: 1, toolCalls: 1, promptTokens: 10, completionTokens: 5
  };
  await runStore.save(run);

  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test" };
  const fetchBodies: Array<Record<string, unknown>> = [];
  const previousFetch = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = (async (_url: unknown, init?: Record<string, unknown>) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    fetchBodies.push(body);
    // The resumed model sees the finished work and gives the final answer — no new tool.
    const payload = turnPayload({ text: "The page has 50 nodes.", finish: "stop" });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  const rpc = (async (method: string) => {
    if (method === "page.info") {
      return { tabId: 1, windowId: 1, title: "Example", url: "https://example.com/", active: true, status: "complete" };
    }
    if (method === "page.op") {
      return { result: { nodes: [], total: 0, truncated: false, url: "https://example.com/", title: "Example" } };
    }
    return {};
  }) as unknown as <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

  const statuses: RunStatus[] = [];
  let finalRun: Run | undefined;
  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events: {
      onDraft: () => undefined,
      onDelta: () => undefined,
      onMessage: () => undefined,
      onToolUpdate: () => undefined,
      onStatus: (status) => statuses.push(status),
      onRun: (r) => {
        finalRun = r;
      },
      onNotice: () => undefined
    },
    requestApproval: async () => false,
    source: "panel"
  });

  try {
    await session.resume(run);
  } finally {
    (globalThis as Record<string, unknown>).fetch = previousFetch;
  }

  assert.equal(finalRun?.status, "done", "the resumed run finishes");
  // The committed tool call was NOT re-executed: the run's tool-call count is
  // still exactly 1 (the one that happened before the restart), so no duplicate.
  assert.equal(finalRun?.toolCalls, 1, "no duplicate tool call on resume");
  // The model saw the prior tool result in the re-seeded transcript.
  const first = JSON.stringify(fetchBodies[0]?.messages ?? []);
  assert.ok(first.includes("50 nodes on example.com"), "the committed tool result re-entered the context");
  // Resume issued exactly one model call, then finished — it did not re-run the tool.
  assert.equal(fetchBodies.length, 1, "resume made one model call, then finished");
});

await check("a run with no committed step resumes from a clean transcript without crashing", async () => {
  const chatId = "chat-resume-empty";
  const runId = "run-resume-empty";
  await chatStore.save({
    id: chatId, title: "Fresh", createdAt: 0, updatedAt: 0,
    pinned: false, archived: false, messageCount: 0, model: ""
  });
  const run: Run = {
    id: runId, chatId, goal: "Just started, died before any step",
    status: "running", model: "gpt-4o-mini", startedAt: 0, steps: 0, toolCalls: 0,
    promptTokens: 0, completionTokens: 0
  };
  await runStore.save(run);

  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test" };
  const previousFetch = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = (async () => {
    const payload = turnPayload({ text: "Nothing to resume; starting over.", finish: "stop" });
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const rpc = (async () => ({})) as unknown as <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  let finalRun: Run | undefined;
  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events: {
      onDraft: () => undefined, onDelta: () => undefined, onMessage: () => undefined,
      onToolUpdate: () => undefined, onStatus: () => undefined,
      onRun: (r) => {
        finalRun = r;
      },
      onNotice: () => undefined
    },
    requestApproval: async () => false,
    source: "panel"
  });

  try {
    await session.resume(run);
  } finally {
    (globalThis as Record<string, unknown>).fetch = previousFetch;
  }

  assert.equal(finalRun?.status, "done", "an empty resume still settles the run");
  assert.equal(finalRun?.toolCalls, 0, "no tool was invented for an empty resume");
});

await check("a resumed run continues from its checkpoint's committed step", async () => {
  const chatId = "chat-resume-step";
  const runId = "run-resume-step";
  await chatStore.save({
    id: chatId, title: "Step resume", createdAt: 0, updatedAt: 0,
    pinned: false, archived: false, messageCount: 0, model: ""
  });
  await chatStore.append({
    id: "m1", chatId, seq: 1, role: "user",
    parts: [{ type: "text", text: "List my tabs" }],
    createdAt: 0, runId
  });
  await chatStore.append({
    id: "m2", chatId, seq: 2, role: "assistant",
    parts: [
      { type: "text", text: "Listing tabs." },
      {
        type: "tool", callId: "call_tabs", name: "tab_list", args: {}, status: "ok",
        outcome: { ok: true, summary: "2 tabs", content: "2 tabs" },
        approval: "not-required", startedAt: 0, finishedAt: 0
      }
    ],
    createdAt: 0, runId
  });
  const run: Run = {
    id: runId, chatId, goal: "List my tabs", status: "running", model: "gpt-4o-mini",
    startedAt: 0, steps: 2, toolCalls: 2, promptTokens: 0, completionTokens: 0
  };
  await runStore.save(run);
  await saveCheckpoint({
    runId, chatId, goal: "List my tabs", step: 2, planItemId: null, lastOutcome: null,
    promptTokens: 0, completionTokens: 0, toolCalls: 2, transcriptOffset: 2, updatedAt: 0
  });

  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test", maxSteps: 3 };
  let modelCalls = 0;
  const previousFetch = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = (async () => {
    modelCalls += 1;
    return new Response(JSON.stringify(turnPayload({ calls: [{ name: "tab_list", args: {} }] })), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  const rpc = (async (method: string) => {
    if (method === "page.info") {
      return { tabId: 1, windowId: 1, title: "Example", url: "https://example.com/", active: true, status: "complete" };
    }
    if (method === "tabs.list") return { tabs: [] };
    return {};
  }) as unknown as <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

  let finalRun: Run | undefined;
  const session = new AgentSession({
    getSettings: () => settings,
    rpc,
    events: {
      onDraft: () => undefined, onDelta: () => undefined, onMessage: () => undefined,
      onToolUpdate: () => undefined, onStatus: () => undefined,
      onRun: (r) => {
        finalRun = r;
      },
      onNotice: () => undefined
    },
    requestApproval: async () => false,
    source: "panel"
  });

  try {
    await session.resume(run);
  } finally {
    (globalThis as Record<string, unknown>).fetch = previousFetch;
  }

  assert.equal(modelCalls, 1, "only the one remaining step was allowed to call the model");
  assert.equal(finalRun?.status, "budget", "the step budget continued from the checkpoint instead of resetting");
  assert.equal(finalRun?.steps, 3, "run.steps reflects the restored step number");
});

console.log("\nphase 4: evidence gate and goal-drift stop");

await check("an unsupported factual claim in the final answer is labelled unverified", async () => {
  const capture = await runScenario({
    chatId: "chat-evidence",
    text: "Read the page and report the total",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      // A specific factual figure the page never showed.
      { text: "The page says the total is $420. It also just looks clean.", finish: "stop" }
    ]
  });
  assert.equal(capture.finalRun?.status, "done");
  // The final assistant message carries the unverified note for the $420 claim.
  const committed = capture.messages
    .map((message) => message.parts)
    .flat()
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  assert.match(committed, /Unverified \(no matching page evidence/);
  assert.match(committed, /420/, "the unsourced figure is the one flagged");
});

await check("repeated goal drift stops the run with status drift", async () => {
  const capture = await runScenario({
    chatId: "chat-drift",
    text: "Compare the two carts",
    settings: { driftEvery: 2, maxSteps: 30 },
    driftVerdicts: [
      "drifting\nstarted booking a hotel instead",
      "drifting\nstill booking a hotel",
      "drifting\nnever returned to the carts"
    ],
    turns: [...snapshotTurns(6), { text: "Done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.status, "drift", "the run is flagged drift, not done");
  assert.match(capture.finalRun?.error ?? "", /goal drift/i);
  // Two consecutive drifting checks were enough to stop it - well before all six
  // steps finished, so it was the drift stop, not the step budget.
  assert.ok((capture.finalRun?.steps ?? 99) < 6, "it stopped early, not at the budget");
  assert.ok(capture.notices.some((notice) => /drift/i.test(notice)), "the user is told about the drift stop");
});

await check("a single drift is nudged, not stopped - the run continues", async () => {
  const capture = await runScenario({
    chatId: "chat-drift-one",
    text: "Compare the two carts",
    settings: { driftEvery: 2, maxSteps: 30 },
    // One drifting verdict, then back on-track: the streak resets, no stop.
    driftVerdicts: [
      "drifting\nstarted booking a hotel instead",
      "on-track\nback to comparing the carts"
    ],
    turns: [...snapshotTurns(4), { text: "All four done.", finish: "stop" }]
  });
  assert.equal(capture.finalRun?.status, "done", "a single drift does not stop the run");
  // The nudge half of the spec's "nudge or stop within three steps": with
  // driftEvery 2 the first check fires at step 2 and the correction rides the
  // next model call (step 3) - so it must actually reach the model, not just
  // leave the run un-stopped.
  assert.ok(
    capture.fetchBodies.some((body) => {
      const messages = (body.messages ?? []) as Array<Record<string, unknown>>;
      return messages.some((message) => String(message.content ?? "").includes("Re-plan against the original goal"));
    }),
    "the re-plan correction reached the model"
  );
});

await check("the drift check uses the dedicated drift routing slot, then extraction, then primary", async () => {
  // Force a short interval so the drift check fires, and set the routing slots.
  const withDrift = await runScenario({
    chatId: "chat-routes-drift",
    text: "Compare the two carts",
    settings: { driftEvery: 2, maxSteps: 30, routing: { drift: "cheap-drift-model", extraction: "cheap-extract" } },
    driftVerdicts: ["on-track\nback to comparing the carts"],
    turns: [...snapshotTurns(4), { text: "All four done.", finish: "stop" }]
  });
  const driftBody = withDrift.fetchBodies.find((body) => body.max_tokens === 160);
  assert.ok(driftBody, "a drift check request was made");
  assert.equal(driftBody.model, "cheap-drift-model", "a dedicated drift slot wins over extraction and primary");

  // With only an extraction slot set, the drift check falls back to it.
  const withFallback = await runScenario({
    chatId: "chat-routes-fallback",
    text: "Compare the two carts",
    settings: { driftEvery: 2, maxSteps: 30, routing: { extraction: "cheap-extract" } },
    driftVerdicts: ["on-track\nback to comparing the carts"],
    turns: [...snapshotTurns(4), { text: "All four done.", finish: "stop" }]
  });
  const fallbackBody = withFallback.fetchBodies.find((body) => body.max_tokens === 160);
  assert.ok(fallbackBody, "a drift check request was made");
  assert.equal(fallbackBody.model, "cheap-extract", "a blank drift slot falls back to the extraction model");
});

console.log("\nphase 5: a watch-fired run");

await check("a diff-triggered watch run executes exactly once under the unattended path", async () => {
  // The run a watch starts looks like any other detached run, but is tagged
  // source "watch" so it takes the stricter unattended safety rules. The
  // fire-once / no-duplicate guarantee itself is proven in the watch store
  // (test/watch.ts); here we confirm that the run such a diff triggers settles
  // cleanly, is tagged watch, and produces exactly one settled run record.
  const capture = await runScenario({
    chatId: "chat-watch",
    source: "watch",
    text: 'Watch "Price" on https://shop - the watched text changed:\n- $42\n+ $39',
    settings: { autonomy: "full" },
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The price dropped to $39.", finish: "stop" }
    ]
  });

  assert.equal(capture.finalRun?.source, "watch", "the run is tagged as watch-fired");
  assert.equal(capture.finalRun?.status, "done", "the watch-fired run settles done");
  // onRun fires on every journal save (creation and each status change), so the
  // emitted array is long - but it must all be the SAME run. No duplicates.
  const ids = new Set(capture.runs.map((run) => run.id));
  assert.equal(ids.size, 1, "exactly one run was produced, not duplicates");
});

console.log(`\n${passed} loop checks passed${process.exitCode ? " (with failures)" : ""}\n`);
