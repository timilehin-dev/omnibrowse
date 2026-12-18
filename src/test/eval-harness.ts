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
 * Fixtures live in `eval-fixtures.ts`. A fixture names the scripted turns, the
 * fake page/RPC surface and the expectations; `runFixture` turns it into one
 * metric row. `replayRun` rebuilds the same row from a JSON event log, so a
 * recorded run can be scored without a provider.
 *
 * Everything here is deterministic and network-free: the provider queue, the
 * RPC table and the fixture list are fixed, and only wall-clock `elapsedMs`
 * varies between runs. It is not imported by the product bundles.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { installIdbShim } from "./idb-shim";
import { EVAL_FIXTURES, type EvalFixture, type PageFixture, type Turn } from "./eval-fixtures";
import { AgentSession, type AgentEvents } from "../runtime/agent";
import {
  DEFAULT_SETTINGS,
  type Message,
  type Run,
  type RunSource,
  type RunStatus,
  type Settings,
  type SnapshotNode,
  type ToolPart
} from "../shared/types";

export { EVAL_FIXTURES };
export type { EvalFixture, PageFixture, Turn };

installIdbShim();

// AgentSession drives its compaction, vision and drift controllers with the
// browser's window.setTimeout/clearTimeout. In the real offscreen host that
// global is always present; when this module is imported by a standalone suite
// it is not. Define a stand-in only when it is missing so the run can reach the
// controller code paths at all. Guarded, so the full gate is unaffected.
if (!(globalThis as { window?: unknown }).window) {
  (globalThis as Record<string, unknown>).window = globalThis;
}

const DEFAULT_PAGE_NODES: SnapshotNode[] = [
  { ref: "e1", role: "button", name: "Go", depth: 0, interactive: true, flags: [] }
];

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
  page?: PageFixture;
  /** Whole-RPC overrides: method -> value or `(params) => value`. */
  rpc?: Record<string, unknown>;
};

type RpcHandler = (params: Record<string, unknown> | undefined) => unknown;
type PageOpHandler = (
  payload: Record<string, unknown> | undefined,
  params: Record<string, unknown>
) => unknown;

async function resolveRpc(value: unknown, params: Record<string, unknown> | undefined): Promise<unknown> {
  return typeof value === "function" ? await (value as RpcHandler)(params) : value;
}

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
  const page = opts.page ?? {};
  const pageTitle = page.title ?? "Example";
  const pageUrl = page.url ?? "https://example.com/";
  const pageNodes = page.snapshot ?? DEFAULT_PAGE_NODES;
  const tab = (id = 1) => ({
    id,
    windowId: 1,
    title: pageTitle,
    url: pageUrl,
    active: true,
    pinned: false,
    status: "complete",
    audible: false,
    discarded: false,
    index: id - 1
  });

  const pageOpBody = async (
    op: string,
    payload: Record<string, unknown> | undefined,
    params: Record<string, unknown>
  ): Promise<unknown> => {
    const override = page.ops?.[op];
    if (override !== undefined) {
      return typeof override === "function"
        ? await (override as PageOpHandler)(payload, params)
        : override;
    }
    switch (op) {
      case "snapshot":
        return {
          nodes: pageNodes,
          total: page.total ?? pageNodes.length,
          truncated: page.truncated ?? false,
          url: pageUrl,
          title: pageTitle
        };
      case "text": {
        const text = page.text ?? "";
        return { title: pageTitle, url: pageUrl, text, characters: text.length, truncated: false };
      }
      case "find": {
        const query = String(payload?.query ?? "");
        return { query, results: page.find?.[query] ?? [] };
      }
      case "wait":
        return { satisfied: true, elapsedMs: 0 };
      case "click":
        return {
          clicked: String(payload?.ref ?? ""),
          recovered: false,
          domChanged: true,
          effect: "clicked",
          note: ""
        };
      case "type": {
        const text = String(payload?.text ?? "");
        return { typed: text, into: String(payload?.ref ?? ""), value: text, truncated: false };
      }
      case "press":
        return {
          pressed: String(payload?.key ?? ""),
          on: String(payload?.ref ?? "document"),
          focusMoved: false,
          note: ""
        };
      case "select": {
        const value = String(payload?.value ?? "");
        return { selected: value, value, verified: true };
      }
      case "scroll":
        return {
          direction: String(payload?.direction ?? "down"),
          moved: true,
          scrollY: 640,
          container: "window",
          atEnd: false
        };
      case "hover":
        return { hovered: String(payload?.ref ?? ""), changed: false };
      case "attrs":
        return { attrs: {} };
      default:
        return {};
    }
  };

  const rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T> = async (method, params) => {
    const override = opts.rpc?.[method];
    if (override !== undefined) return (await resolveRpc(override, params)) as unknown as T;

    if (method === "page.info") {
      return { tabId: 1, windowId: 1, title: pageTitle, url: pageUrl, active: true, status: "complete" } as unknown as T;
    }
    if (method === "page.op") {
      const body = await pageOpBody(
        String(params?.op ?? ""),
        params?.payload as Record<string, unknown> | undefined,
        params ?? {}
      );
      return { result: body } as unknown as T;
    }
    if (method === "tabs.url") {
      return { url: pageUrl, title: pageTitle } as unknown as T;
    }
    if (method === "tabs.list") {
      return { tabs: [tab(1)] } as unknown as T;
    }
    if (method === "tabs.create") {
      return { tab: tab(2) } as unknown as T;
    }
    if (method === "tabs.navigate" || method === "tabs.activate") {
      return { tab: tab(Number(params?.tabId ?? 1)) } as unknown as T;
    }
    if (method === "tabs.close") {
      return { ok: true } as unknown as T;
    }
    if ((opts.screenshot || page.screenshot !== undefined) && method === "page.screenshot") {
      return { dataUrl: page.screenshot ?? "data:image/png;base64,AAAA", tabId: 1 } as unknown as T;
    }
    // Default: an empty object.
    return {} as unknown as T;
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
  /** Tags used for the per-tag scoreboard. */
  tags: string[];
  /** True when the run settled `done` (task-level success). */
  success: boolean;
  status: RunStatus | "missing";
  expectedStatus: RunStatus;
  /** True when status, expected tools and max steps all match. */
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
  /** Fixture expectations, kept in the report so a diff shows what changed. */
  expectedTools: string[];
  missingTools: string[];
  maxSteps?: number;
  error?: string;
  /** Set when the scenario itself threw — a harness error, not a model result. */
  thrown?: string;
};

function countRetries(attempts: Array<{ name: string; args?: Record<string, unknown> }>): number {
  const seen = new Map<string, number>();
  let retries = 0;
  for (const attempt of attempts) {
    const key = `${attempt.name}:${JSON.stringify(attempt.args ?? {})}`;
    const count = seen.get(key) ?? 0;
    if (count > 0) retries += 1;
    seen.set(key, count + 1);
  }
  return retries;
}

export function collectMetrics(
  name: string,
  expectedStatus: RunStatus,
  capture: Captured,
  elapsedMs: number,
  fixture?: EvalFixture
): ScenarioMetrics {
  const final = capture.finalRun;
  const status = (final?.status ?? "missing") as RunStatus | "missing";
  const expectedTools = fixture?.expectedTools ?? [];
  const missingTools = expectedTools.filter((tool) => !capture.attempts.some((attempt) => attempt.name === tool));
  const maxSteps = fixture?.maxSteps;
  const steps = final?.steps ?? 0;
  return {
    name,
    tags: fixture?.tags ?? [],
    success: status === "done",
    status,
    expectedStatus,
    matchesExpectation:
      status === expectedStatus && missingTools.length === 0 && (maxSteps === undefined || steps <= maxSteps),
    steps,
    promptTokens: final?.promptTokens ?? 0,
    completionTokens: final?.completionTokens ?? 0,
    toolCalls: final?.toolCalls ?? 0,
    toolErrors: capture.attempts.filter((attempt) => attempt.status === "error").length,
    retries: countRetries(capture.attempts),
    approvals: capture.approvalRequests,
    elapsedMs,
    expectedTools,
    missingTools,
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(final?.error ? { error: final.error } : {})
  };
}

function failedMetrics(
  name: string,
  expectedStatus: RunStatus,
  elapsedMs: number,
  error: unknown,
  fixture?: EvalFixture
): ScenarioMetrics {
  const expectedTools = fixture?.expectedTools ?? [];
  return {
    name,
    tags: fixture?.tags ?? [],
    success: false,
    status: "missing",
    expectedStatus,
    matchesExpectation: false,
    steps: 0,
    promptTokens: 0,
    completionTokens: 0,
    toolCalls: 0,
    toolErrors: 0,
    retries: 0,
    approvals: 0,
    elapsedMs,
    expectedTools,
    missingTools: expectedTools,
    ...(fixture?.maxSteps !== undefined ? { maxSteps: fixture.maxSteps } : {}),
    thrown: error instanceof Error ? error.message : String(error)
  };
}

export type EvalScenario = {
  name: string;
  expect: RunStatus;
  opts: Omit<RunScenarioOptions, "chatId">;
};

/**
 * Legacy scenario view over the fixtures, kept so existing callers and the
 * loop suite can keep using `runEvalSuite(scenarios)`.
 */
export const EVAL_SCENARIOS: EvalScenario[] = EVAL_FIXTURES.map((fixture) => ({
  name: fixture.name,
  expect: fixture.expectedStatus,
  opts: {
    text: fixture.goal,
    turns: fixture.turns,
    settings: fixture.settings,
    approve: fixture.approve,
    screenshot: fixture.page?.screenshot !== undefined,
    driftVerdicts: fixture.driftVerdicts,
    source: fixture.source,
    page: fixture.page,
    rpc: fixture.rpc

  }
}));

let fixtureSeq = 0;

/**
 * Run one fixture and collect its scoreboard row. A thrown fixture becomes a
 * `missing` row with `thrown` set; it never aborts the suite.
 */
export async function runFixture(fixture: EvalFixture): Promise<ScenarioMetrics> {
  const startedAt = Date.now();
  const chatId = `eval-${fixtureSeq++}-${fixture.name}`;
  try {
    const capture = await runScenario({
      chatId,
      text: fixture.goal,
      turns: fixture.turns,
      settings: fixture.settings,
      approve: fixture.approve,
      screenshot: fixture.page?.screenshot !== undefined,
      driftVerdicts: fixture.driftVerdicts,
      source: fixture.source,
      page: fixture.page,
      rpc: fixture.rpc
    });
    return collectMetrics(fixture.name, fixture.expectedStatus, capture, Date.now() - startedAt, fixture);
  } catch (error) {
    return failedMetrics(fixture.name, fixture.expectedStatus, Date.now() - startedAt, error, fixture);
  }
}

function isEvalFixture(item: EvalFixture | EvalScenario): item is EvalFixture {
  return "expectedStatus" in item;
}

export type MetricTotals = {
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

export type TagTotals = MetricTotals & {
  tag: string;
  fixtures: number;
  mismatches: number;
};

export type EvalReport = {
  harness: "omnibrowse-eval";
  version: 2;
  scenarios: ScenarioMetrics[];
  /** Per-tag aggregates, sorted by tag for stable diffs. */
  tags: Record<string, TagTotals>;
  totals: MetricTotals & {
    scenarios: number;
    mismatches: number;
  };
};

function emptyTotals(): MetricTotals {
  return {
    success: 0,
    steps: 0,
    promptTokens: 0,
    completionTokens: 0,
    toolCalls: 0,
    toolErrors: 0,
    retries: 0,
    approvals: 0,
    elapsedMs: 0
  };
}

function addTotals(target: MetricTotals, row: ScenarioMetrics): void {
  target.success += row.success ? 1 : 0;
  target.steps += row.steps;
  target.promptTokens += row.promptTokens;
  target.completionTokens += row.completionTokens;
  target.toolCalls += row.toolCalls;
  target.toolErrors += row.toolErrors;
  target.retries += row.retries;
  target.approvals += row.approvals;
  target.elapsedMs += row.elapsedMs;
}

export function buildReport(scenarios: ScenarioMetrics[]): EvalReport {
  const totals = { ...emptyTotals(), scenarios: scenarios.length, mismatches: 0 };
  const tagBuckets = new Map<string, TagTotals>();

  for (const row of scenarios) {
    addTotals(totals, row);
    if (!row.matchesExpectation) totals.mismatches += 1;

    for (const tag of row.tags) {
      let bucket = tagBuckets.get(tag);
      if (!bucket) {
        bucket = { tag, fixtures: 0, mismatches: 0, ...emptyTotals() };
        tagBuckets.set(tag, bucket);
      }
      bucket.fixtures += 1;
      if (!row.matchesExpectation) bucket.mismatches += 1;
      addTotals(bucket, row);
    }
  }

  const tags = Object.fromEntries([...tagBuckets.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return { harness: "omnibrowse-eval", version: 2, scenarios, tags, totals };
}

export type EvalRun = {
  report: EvalReport;
  /** True when a scenario threw — the caller must exit non-zero. */
  harnessError: boolean;
  /** True when a scenario did not match its expected status/tools/steps. */
  mismatch: boolean;
};

/**
 * Run fixtures (or legacy scenarios) in order. Each gets a stable, unique chat
 * id so the shared in-memory stores never bleed between runs. A thrown entry is
 * recorded rather than aborting the suite, and flags `harnessError`.
 */
export async function runEvalSuite(items: Array<EvalFixture | EvalScenario> = EVAL_FIXTURES): Promise<EvalRun> {
  const results: ScenarioMetrics[] = [];
  let harnessError = false;

  for (const [index, item] of items.entries()) {
    if (isEvalFixture(item)) {
      const row = await runFixture(item);
      if (row.thrown) harnessError = true;
      results.push(row);
      continue;
    }

    const startedAt = Date.now();
    try {
      const capture = await runScenario({ chatId: `eval-legacy-${index}-${item.name}`, ...item.opts });
      results.push(collectMetrics(item.name, item.expect, capture, Date.now() - startedAt));
    } catch (error) {
      harnessError = true;
      results.push(failedMetrics(item.name, item.expect, Date.now() - startedAt, error));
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
  const stable: EvalReport = {
    harness: report.harness,
    version: report.version,
    scenarios: report.scenarios,
    tags: Object.fromEntries(Object.entries(report.tags).sort(([a], [b]) => a.localeCompare(b))),
    totals: report.totals
  };
  return `${JSON.stringify(stable, null, 2)}\n`;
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

function sameStringList(a: string[] | undefined, b: string[] | undefined): boolean {
  return (a ?? []).join("\u0000") === (b ?? []).join("\u0000");
}

/**
 * Compare two reports field by field, ignoring `elapsedMs` (wall time is not
 * deterministic and must not make a baseline drift). Tool/steps expectations and
 * per-tag aggregates are compared too, so a fixture edit that changes the
 * scoreboard shows up as a diff line.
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
    if (!sameStringList(before.missingTools, row.missingTools)) {
      lines.push(
        `~ ${row.name}.missingTools: ${(before.missingTools ?? []).join(",") || "(none)"} -> ${row.missingTools.join(",") || "(none)"}`
      );
    }
    if (!sameStringList(before.expectedTools, row.expectedTools)) {
      lines.push(
        `~ ${row.name}.expectedTools: ${(before.expectedTools ?? []).join(",") || "(none)"} -> ${row.expectedTools.join(",") || "(none)"}`
      );
    }
    if (before.expectedStatus !== row.expectedStatus) {
      lines.push(`~ ${row.name}.expectedStatus: ${before.expectedStatus} -> ${row.expectedStatus}`);
    }
    if ((before.maxSteps ?? null) !== (row.maxSteps ?? null)) {
      lines.push(`~ ${row.name}.maxSteps: ${String(before.maxSteps ?? "(none)")} -> ${String(row.maxSteps ?? "(none)")}`);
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
  if (baseline.totals.mismatches !== current.totals.mismatches) {
    lines.push(`~ totals.mismatches: ${baseline.totals.mismatches} -> ${current.totals.mismatches}`);
  }

  const tagNames = [...new Set([...Object.keys(baseline.tags ?? {}), ...Object.keys(current.tags ?? {})])].sort();
  for (const tag of tagNames) {
    const before = baseline.tags?.[tag];
    const row = current.tags?.[tag];
    if (!before) {
      lines.push(`+ tag.${tag}: new tag`);
      continue;
    }
    if (!row) {
      lines.push(`- tag.${tag}: removed`);
      continue;
    }
    if (before.fixtures !== row.fixtures) {
      lines.push(`~ tag.${tag}.fixtures: ${before.fixtures} -> ${row.fixtures}`);
    }
    if (before.mismatches !== row.mismatches) {
      lines.push(`~ tag.${tag}.mismatches: ${before.mismatches} -> ${row.mismatches}`);
    }
    for (const field of COMPARED_FIELDS) {
      if (before[field] !== row[field]) {
        lines.push(`~ tag.${tag}.${field}: ${String(before[field])} -> ${String(row[field])}`);
      }
    }
  }

  return { equal: lines.length === 0, lines };
}

/**
 * A recorded run in the replay format. `messages` is the chat journal; when
 * `toolCalls` is absent the attempts are derived from its settled tool parts.
 * `run` is the terminal run row. See docs/EVAL.md for a sample.
 */
export type EvalEventLog = {
  version: 1;
  name?: string;
  goal?: string;
  run: {
    status: RunStatus;
    steps?: number;
    toolCalls?: number;
    promptTokens?: number;
    completionTokens?: number;
    startedAt?: number;
    endedAt?: number;
    error?: string;
  };
  messages?: Message[];
  toolCalls?: Array<{ name: string; args?: Record<string, unknown>; status?: string; approval?: string }>;
  /** Exact approval interruptions; derived from toolCalls/messages when absent. */
  approvals?: number;
  expectedStatus?: RunStatus;
  tags?: string[];
  expectedTools?: string[];
  maxSteps?: number;
};

export type EventLogMeta = {
  name?: string;
  goal?: string;
  expectedStatus?: RunStatus;
  tags?: string[];
  expectedTools?: string[];
  maxSteps?: number;
};

/** Build a replayable event log from a captured run. */
export function buildEventLog(capture: Captured, meta: EventLogMeta = {}): EvalEventLog {
  const final = capture.finalRun;
  if (!final) throw new Error("cannot build an event log: the run produced no final state");
  return {
    version: 1,
    ...(meta.name ? { name: meta.name } : {}),
    goal: meta.goal ?? final.goal,
    run: {
      status: final.status,
      steps: final.steps,
      toolCalls: final.toolCalls,
      promptTokens: final.promptTokens,
      completionTokens: final.completionTokens,
      ...(final.startedAt ? { startedAt: final.startedAt } : {}),
      ...(final.endedAt ? { endedAt: final.endedAt } : {}),
      ...(final.error ? { error: final.error } : {})
    },
    messages: capture.messages,
    toolCalls: capture.attempts.map((attempt) => ({
      name: attempt.name,
      args: attempt.args,
      status: attempt.status,
      ...(attempt.approval ? { approval: attempt.approval } : {})
    })),
    approvals: capture.approvalRequests,
    ...(meta.expectedStatus ? { expectedStatus: meta.expectedStatus } : {}),
    ...(meta.tags ? { tags: meta.tags } : {}),
    ...(meta.expectedTools ? { expectedTools: meta.expectedTools } : {}),
    ...(meta.maxSteps !== undefined ? { maxSteps: meta.maxSteps } : {})
  };
}

type ReplayAttempt = { name: string; args: Record<string, unknown>; status: string; approval?: string };

function attemptsFromMessages(messages: Message[] | undefined): ReplayAttempt[] {
  const attempts: ReplayAttempt[] = [];
  for (const message of messages ?? []) {
    for (const part of message.parts ?? []) {
      if (part.type === "tool" && part.status !== "running") {
        attempts.push({
          name: part.name,
          args: part.args,
          status: part.status,
          ...(part.approval ? { approval: part.approval } : {})
        });
      }
    }
  }
  return attempts;
}

/**
 * Reconstruct a scoreboard row from a recorded event log without a provider.
 * The log is trusted: it must contain the terminal `run` row. `elapsedMs` comes
 * from `run.startedAt`/`run.endedAt` and is ignored by `compareReports`.
 */
export function replayRun(log: EvalEventLog | string): ScenarioMetrics {
  const parsed = (typeof log === "string" ? JSON.parse(log) : log) as EvalEventLog;
  if (!parsed || typeof parsed !== "object" || !parsed.run || typeof parsed.run.status !== "string") {
    throw new Error("invalid event log: missing run.status");
  }

  const attempts: ReplayAttempt[] =
    parsed.toolCalls?.map((attempt) => ({
      name: attempt.name,
      args: attempt.args ?? {},
      status: attempt.status ?? "ok",
      ...(attempt.approval ? { approval: attempt.approval } : {})
    })) ?? attemptsFromMessages(parsed.messages);

  const status = parsed.run.status;
  const expectedStatus = parsed.expectedStatus ?? status;
  const steps = parsed.run.steps ?? 0;
  const expectedTools = parsed.expectedTools ?? [];
  const missingTools = expectedTools.filter((tool) => !attempts.some((attempt) => attempt.name === tool));
  const maxSteps = parsed.maxSteps;
  const startedAt = parsed.run.startedAt;
  const endedAt = parsed.run.endedAt;
  const elapsedMs =
    typeof startedAt === "number" && typeof endedAt === "number" && endedAt >= startedAt ? endedAt - startedAt : 0;
  const approvals =
    parsed.approvals ??
    attempts.filter((attempt) => attempt.approval === "approved" || attempt.approval === "denied").length;

  return {
    name: parsed.name ?? "replay",
    tags: parsed.tags ?? [],
    success: status === "done",
    status,
    expectedStatus,
    matchesExpectation:
      status === expectedStatus && missingTools.length === 0 && (maxSteps === undefined || steps <= maxSteps),
    steps,
    promptTokens: parsed.run.promptTokens ?? 0,
    completionTokens: parsed.run.completionTokens ?? 0,
    toolCalls: parsed.run.toolCalls ?? attempts.length,
    toolErrors: attempts.filter((attempt) => attempt.status === "error").length,
    retries: countRetries(attempts),
    approvals,
    elapsedMs,
    expectedTools,
    missingTools,
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(parsed.run.error ? { error: parsed.run.error } : {})
  };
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
