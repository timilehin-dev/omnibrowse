/**
 * Deterministic, offline evaluation harness for the real AgentSession loop.
 *
 * `runScenario` drives one full cycle — run.start → tool calls → finish —
 * without a browser: `streamCompletion` is pointed at a fake `fetch`, `deps.rpc`
 * fakes the service-worker page broker, and the in-memory IndexedDB shim backs
 * the journal, memory and skill stores. The same helper is the engine behind
 * `src/test/loop.ts`; this module adds the metric collection and baseline
 * bookkeeping that `scripts/eval.mjs` reports.
 *
 * Everything here is deterministic and network-free: the provider queue, the
 * RPC table and the scenario list are fixed, and only wall-clock `elapsedMs`
 * varies between runs. It is not imported by the product bundles.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { installIdbShim } from "./idb-shim";
import { AgentSession, type AgentEvents } from "../runtime/agent";
import {
  DEFAULT_SETTINGS,
  type Message,
  type Run,
  type RunSource,
  type RunStatus,
  type Settings,
  type ToolPart
} from "../shared/types";

installIdbShim();

// AgentSession drives its compaction, vision and drift controllers with the
// browser's window.setTimeout/clearTimeout. In the real offscreen host that
// global is always present; when this module is imported by a standalone suite
// it is not. Define a stand-in only when it is missing so the run can reach the
// controller code paths at all. Guarded, so the full gate is unaffected.
if (!(globalThis as { window?: unknown }).window) {
  (globalThis as Record<string, unknown>).window = globalThis;
}

export type Turn = {
  text?: string;
  calls?: Array<{ name: string; args?: Record<string, unknown> }>;
  finish?: string;
};

/** Build the provider JSON for one turn (the non-stream completion shape). */
export function turnPayload(turn: Turn): Record<string, unknown> {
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

export type Captured = {
  statuses: RunStatus[];
  notices: string[];
  runs: Run[];
  /** Every onToolUpdate relay, in order (kept for the loop suite's checks). */
  toolUpdates: Array<{ messageId: string; status: string; approval?: string; name?: string }>;
  /** One settled snapshot per tool call id (last status wins). */
  parts: ToolPart[];
  /** One entry per tool attempt that reached a terminal state, in order. */
  attempts: Array<{ name: string; args: Record<string, unknown>; status: string; approval?: string }>;
  /** How many approval interruptions the run hit. */
  approvalRequests: number;
  finalRun: Run | undefined;
  fetchBodies: Array<Record<string, unknown>>;
  messages: Message[];
};

export type RunScenarioOptions = {
  chatId: string;
  text: string;
  turns: Turn[];
  settings?: Partial<Settings>;
  approve?: boolean;
  screenshot?: boolean;
  driftVerdicts?: string[];
  source?: RunSource;
};

/**
 * Run one scenario to completion and capture the event stream, the provider
 * request bodies and the settled tool parts. The fake `fetch` and RPC table are
 * installed for the duration of the run and restored afterwards.
 */
export async function runScenario(opts: RunScenarioOptions): Promise<Captured> {
  const settings: Settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test", ...opts.settings };
  const capture: Captured = {
    statuses: [],
    notices: [],
    runs: [],
    toolUpdates: [],
    parts: [],
    attempts: [],
    approvalRequests: 0,
    finalRun: undefined,
    fetchBodies: [],
    messages: []
  };
  const partsById = new Map<string, ToolPart>();

  // A fresh provider queue for this scenario.
  const queue = [...opts.turns];
  const driftQueue = [...(opts.driftVerdicts ?? [])];
  const previousFetch = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = (async (_url: unknown, init?: Record<string, unknown>) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    capture.fetchBodies.push(body);
    // The Phase-4 drift check is a separate, cheap-model call: it keys on
    // max_tokens 160 and a marker in the prompt. Answer it with a controlled
    // verdict so the caller can drive the on-track / drifting / stop ladder.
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
      // The "running" state is the draft append, not a settled attempt; every
      // terminal status (ok/error/denied) is one attempt. Call ids are reused
      // across turns, so count attempts from this stream rather than a map.
      if (part.status !== "running") {
        capture.attempts.push({ name: part.name, args: part.args, status: part.status, approval: part.approval });
      }
      partsById.set(part.callId, part);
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
    requestApproval: async () => {
      capture.approvalRequests += 1;
      return opts.approve ?? false;
    },
    source: opts.source ?? "panel"
  });

  try {
    await session.send(opts.chatId, opts.text);
  } finally {
    (globalThis as Record<string, unknown>).fetch = previousFetch;
    capture.parts = [...partsById.values()];
  }

  return capture;
}

export type ScenarioMetrics = {
  name: string;
  /** True when the run settled `done` (task-level success). */
  success: boolean;
  status: RunStatus | "missing";
  expectedStatus: RunStatus;
  /** True when the run matched the scenario's expected terminal status. */
  matchesExpectation: boolean;
  steps: number;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  toolErrors: number;
  /** Tool attempts that repeat an earlier (name + args) call in the same run. */
  retries: number;
  approvals: number;
  elapsedMs: number;
  error?: string;
  /** Set when the scenario itself threw — a harness error, not a model result. */
  thrown?: string;
};

/**
 * Count attempts that repeat an already-seen (name + args) pair. One call is
 * normal, a second identical call is a retry, and so on.
 */
function countRetries(attempts: Captured["attempts"]): number {
  const seen = new Map<string, number>();
  let retries = 0;
  for (const attempt of attempts) {
    const key = `${attempt.name}:${JSON.stringify(attempt.args ?? {})}`;
    const prior = seen.get(key) ?? 0;
    if (prior > 0) retries += 1;
    seen.set(key, prior + 1);
  }
  return retries;
}

export function collectMetrics(
  name: string,
  expectedStatus: RunStatus,
  capture: Captured,
  elapsedMs: number
): ScenarioMetrics {
  const final = capture.finalRun;
  const status = (final?.status ?? "missing") as RunStatus | "missing";
  return {
    name,
    success: status === "done",
    status,
    expectedStatus,
    matchesExpectation: status === expectedStatus,
    steps: final?.steps ?? 0,
    promptTokens: final?.promptTokens ?? 0,
    completionTokens: final?.completionTokens ?? 0,
    toolCalls: final?.toolCalls ?? 0,
    toolErrors: capture.attempts.filter((attempt) => attempt.status === "error").length,
    retries: countRetries(capture.attempts),
    approvals: capture.approvalRequests,
    elapsedMs,
    ...(final?.error ? { error: final.error } : {})
  };
}

export type EvalScenario = {
  name: string;
  expect: RunStatus;
  opts: Omit<RunScenarioOptions, "chatId">;
};

/**
 * The fixed task set. Each entry exercises a distinct loop path: the happy
 * read-then-answer run, parallel read-only calls in one step, an approval
 * denial, the step budget stop, and the repeated-call guard (a tool error).
 */
export const EVAL_SCENARIOS: EvalScenario[] = [
  {
    name: "snapshot-then-answer",
    expect: "done",
    opts: {
      text: "Read example.com and tell me the headline",
      turns: [
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
        {
          calls: [
            {
              name: "finish",
              args: {
                summary: "The headline says Example.",
                evidence: ["page_snapshot showed the heading 'Example'"],
                confidence: "high"
              }
            }
          ]
        }
      ]
    }
  },
  {
    name: "parallel-reads",
    expect: "done",
    opts: {
      text: "Survey two views of the page",
      turns: [
        {
          calls: [
            { name: "page_snapshot", args: { mode: "interactive" } },
            { name: "page_snapshot", args: { mode: "full" } }
          ]
        },
        { text: "Both views captured.", finish: "stop" }
      ]
    }
  },
  {
    name: "approval-denied",
    expect: "done",
    opts: {
      text: "Close the tab",
      approve: false,
      turns: [
        { calls: [{ name: "tab_close", args: { tabId: 1 } }] },
        {
          calls: [
            {
              name: "finish",
              args: {
                summary: "The tab is still open; you declined the close.",
                evidence: ["tab_close was denied at the approval prompt and did not run"],
                confidence: "high",
                next_steps: ["Ask me to close it if you change your mind"]
              }
            }
          ]
        }
      ]
    }
  },
  {
    name: "budget-stop",
    expect: "budget",
    opts: {
      text: "Keep snapshotting",
      settings: { maxSteps: 1 },
      turns: [
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] }
      ]
    }
  },
  {
    name: "repeat-guard",
    expect: "done",
    opts: {
      text: "Keep reading the same view",
      turns: [
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
        { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
        { text: "Nothing new to read.", finish: "stop" }
      ]
    }
  }
];

export type EvalReport = {
  harness: "omnibrowse-eval";
  version: 1;
  scenarios: ScenarioMetrics[];
  totals: {
    scenarios: number;
    success: number;
    steps: number;
    promptTokens: number;
    completionTokens: number;
    toolCalls: number;
    toolErrors: number;
    retries: number;
    approvals: number;
    elapsedMs: number;
  };
};

export function buildReport(scenarios: ScenarioMetrics[]): EvalReport {
  return {
    harness: "omnibrowse-eval",
    version: 1,
    scenarios,
    totals: {
      scenarios: scenarios.length,
      success: scenarios.filter((row) => row.success).length,
      steps: scenarios.reduce((sum, row) => sum + row.steps, 0),
      promptTokens: scenarios.reduce((sum, row) => sum + row.promptTokens, 0),
      completionTokens: scenarios.reduce((sum, row) => sum + row.completionTokens, 0),
      toolCalls: scenarios.reduce((sum, row) => sum + row.toolCalls, 0),
      toolErrors: scenarios.reduce((sum, row) => sum + row.toolErrors, 0),
      retries: scenarios.reduce((sum, row) => sum + row.retries, 0),
      approvals: scenarios.reduce((sum, row) => sum + row.approvals, 0),
      elapsedMs: scenarios.reduce((sum, row) => sum + row.elapsedMs, 0)
    }
  };
}

export type EvalRun = {
  report: EvalReport;
  /** True when a scenario threw — the caller must exit non-zero. */
  harnessError: boolean;
  /** True when a scenario's terminal status did not match its expectation. */
  mismatch: boolean;
};

/**
 * Run the fixed task set. Each scenario gets a stable, unique chat id so the
 * shared in-memory stores never bleed between scenarios. A thrown scenario is
 * recorded rather than aborting the suite, and flags `harnessError`.
 */
export async function runEvalSuite(scenarios: EvalScenario[] = EVAL_SCENARIOS): Promise<EvalRun> {
  const results: ScenarioMetrics[] = [];
  let harnessError = false;

  for (const [index, scenario] of scenarios.entries()) {
    const chatId = `eval-${index}-${scenario.name}`;
    const startedAt = Date.now();
    try {
      const capture = await runScenario({ chatId, ...scenario.opts });
      results.push(collectMetrics(scenario.name, scenario.expect, capture, Date.now() - startedAt));
    } catch (error) {
      harnessError = true;
      results.push({
        name: scenario.name,
        success: false,
        status: "missing",
        expectedStatus: scenario.expect,
        matchesExpectation: false,
        steps: 0,
        promptTokens: 0,
        completionTokens: 0,
        toolCalls: 0,
        toolErrors: 0,
        retries: 0,
        approvals: 0,
        elapsedMs: Date.now() - startedAt,
        thrown: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const report = buildReport(results);
  return {
    report,
    harnessError,
    mismatch: results.some((row) => !row.matchesExpectation)
  };
}

/** Pretty, stable JSON for stdout or a baseline file. */
export function formatReport(report: EvalReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export type ReportDiff = { equal: boolean; lines: string[] };

const COMPARED_FIELDS = [
  "success",
  "status",
  "steps",
  "promptTokens",
  "completionTokens",
  "toolCalls",
  "toolErrors",
  "retries",
  "approvals"
] as const;

/**
 * Compare two reports field by field, ignoring `elapsedMs` (wall time is not
 * deterministic and must not make a baseline drift).
 */
export function compareReports(baseline: EvalReport, current: EvalReport): ReportDiff {
  const lines: string[] = [];
  const byName = new Map(baseline.scenarios.map((row) => [row.name, row]));

  for (const row of current.scenarios) {
    const before = byName.get(row.name);
    if (!before) {
      lines.push(`+ ${row.name}: new scenario`);
      continue;
    }
    for (const field of COMPARED_FIELDS) {
      if (before[field] !== row[field]) {
        lines.push(`~ ${row.name}.${field}: ${String(before[field])} -> ${String(row[field])}`);
      }
    }
  }
  for (const row of baseline.scenarios) {
    if (!current.scenarios.some((next) => next.name === row.name)) {
      lines.push(`- ${row.name}: removed`);
    }
  }

  for (const field of COMPARED_FIELDS) {
    if (baseline.totals[field] !== current.totals[field]) {
      lines.push(`~ totals.${field}: ${String(baseline.totals[field])} -> ${String(current.totals[field])}`);
    }
  }

  return { equal: lines.length === 0, lines };
}

/** Write a baseline report to disk. The caller is responsible for `.tmp/`. */
export async function writeBaseline(path: string, report: EvalReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, formatReport(report), "utf8");
}

/** Read a baseline report, or null when it does not exist / is unreadable. */
export async function readBaseline(path: string): Promise<EvalReport | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as EvalReport;
  } catch {
    return null;
  }
}
