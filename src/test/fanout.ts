import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import type { ToolContext, HostBridge } from "../tools/defs";
import { TOOLS } from "../tools/meta/task";

installIdbShim();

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

const fanout = TOOLS.find((tool) => tool.name === "task_fanout")!;

type HostState = {
  host: HostBridge;
  startInputs: Array<{ goal: string; parentTaskId?: string }>;
  statuses: Map<string, { status: string; result?: string; error?: string }>;
};

function makeHost(options: {
  failSecond?: boolean;
  keepRunning?: boolean;
  legacy?: boolean;
  width?: number;
  endStates?: Array<Partial<{ status: string; result?: string; error?: string }>>;
} = {}): HostState {
  let seq = 0;
  const queue: Array<{ id: string; goal: string; parentTaskId?: string }> = [];
  const state: HostState = {
    host: undefined as unknown as HostBridge,
    startInputs: [],
    statuses: new Map()
  };

  const finishRow = (id: string, goal: string) => {
    const seeded = options.endStates?.[state.startInputs.length];
    if (seeded) {
      state.statuses.set(id, { status: seeded.status ?? "done", result: seeded.result, error: seeded.error });
    } else {
      state.statuses.set(id, options.keepRunning ? { status: "running" } : { status: "done", result: `did: ${goal}` });
    }
  };

  // The real host pumps the backlog as slots free; simulate that on each read.
  const pump = () => {
    const width = options.width ?? 8;
    let active = [...state.statuses.values()].filter((row) => row.status === "running").length;
    while (queue.length > 0 && active < width) {
      const entry = queue.shift()!;
      seq += 1;
      finishRow(entry.id, entry.goal);
      state.startInputs.push({ goal: entry.goal, parentTaskId: entry.parentTaskId });
      if (state.statuses.get(entry.id)?.status === "running") active += 1;
    }
  };

  state.host = {
    async startTask(input: { goal: string; parentTaskId?: string }) {
      seq += 1;
      state.startInputs.push(input);
      if (options.failSecond && seq === 2) throw new Error(`Too many detached tasks are already running (limit 2).`);
      const id = `f${seq}`;
      finishRow(id, input.goal);
      return { taskId: id, chatId: `chat-${id}` };
    },
    ...(!options.legacy
      ? {
          async enqueueTasks(input: { goals: string[]; parentTaskId?: string }) {
            const created = input.goals.map((goal) => {
              seq += 1;
              const id = `f${seq}`;
              state.statuses.set(id, { status: "queued" });
              queue.push({ id, goal, parentTaskId: input.parentTaskId });
              return { taskId: id, chatId: `chat-${id}` };
            });
            pump();
            return created;
          }
        }
      : {}),
    async getTask(taskId: string) {
      pump();
      const row = state.statuses.get(taskId);
      return row ? { id: taskId, status: row.status, result: row.result, error: row.error } : undefined;
    },
    async cancelTask() {},
    async runCode() {
      return { ok: false };
    }
  };
  return state;
}

function ctxOf(host: HostBridge | undefined, parentTaskId?: string, settings?: Partial<ToolContext["settings"]>): ToolContext {
  return {
    rpc: (async () => ({})) as ToolContext["rpc"],
    settings: (settings ? ({ maxConcurrentDetached: 2, ...settings } as ToolContext["settings"]) : undefined) as unknown as ToolContext["settings"],
    signal: new AbortController().signal,
    run: { id: "run-x", chatId: "chat-x", taskId: parentTaskId, source: "panel" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] },
    host
  };
}

const ARGS = {
  goal: "compare two sites",
  goals: ["open site A and read its pricing", "open site B and read its pricing"],
  timeoutMs: 2000
};

console.log("task fan-out");

await check("two sub-goals run as parallel detached tasks under the parent", async () => {
  const state = makeHost();
  const result = await fanout.handler({ ...ARGS }, ctxOf(state.host, "parent-1"));
  assert.equal(result.ok, true);
  assert.equal(result.summary, "all done");
  assert.equal(state.startInputs.length, 2, "both children were spawned");
  assert.equal(state.startInputs[0].parentTaskId, "parent-1", "the parent task is linked for the journal");
  assert.match(String(result.content), /queued/);
  assert.match(String(result.content), /did: open site A and read its pricing/);
  assert.match(String(result.content), /did: open site B and read its pricing/);
  const data = result.data as { started: string[] };
  assert.equal(data.started.length, 2);
});

// The spec's own example: "check these 5 stores" -> five detached runs in
// parallel, merged by the parent. The width comes from the user's setting,
// so this only fans out fully when 'Max background runs' allows it.
await check("five sub-goals fan out to five detached runs when the width allows", async () => {
  const state = makeHost();
  const goals = ["store 1", "store 2", "store 3", "store 4", "store 5"];
  const result = await fanout.handler(
    { goal: "check these 5 stores", goals, timeoutMs: 2000 },
    ctxOf(state.host, undefined, { maxConcurrentDetached: 5 })
  );
  assert.equal(result.ok, true);
  assert.equal(result.summary, "all done");
  assert.equal(state.startInputs.length, 5, "all five children spawned in parallel");
  const body = String(result.content);
  for (const g of goals) assert.match(body, new RegExp(`did: ${g}`), `result for ${g} is in the merged report`);
  assert.match(body, /5 sub-goals queued/);
});

await check("a narrower width queues the rest instead of dropping sub-goals", async () => {
  const state = makeHost({ width: 2 });
  const goals = ["a", "b", "c", "d", "e"];
  const result = await fanout.handler(
    { goal: "check these 5 stores", goals, timeoutMs: 2000 },
    ctxOf(state.host, undefined, { maxConcurrentDetached: 2 })
  );
  assert.equal(result.ok, true, "all five eventually complete");
  assert.equal(state.startInputs.length, 5, "all five children were created, none truncated");
  const body = String(result.content);
  assert.match(body, /5 sub-goals queued/);
  assert.match(body, /2 run at a time/);
  for (const goal of goals) assert.match(body, new RegExp(`did: ${goal}`), `result for ${goal} is merged`);
});

await check("a child that errors is reported, not swallowed", async () => {
  const state = makeHost({ endStates: [{ status: "error", error: "provider 401" }] });
  const result = await fanout.handler({ ...ARGS }, ctxOf(state.host));
  assert.equal(result.ok, false, "not all done -> ok false");
  assert.match(result.summary, /finished with errors/);
  assert.match(String(result.content), /Error: provider 401/);
  // The healthy sibling is still reported with its result.
  assert.match(String(result.content), /did: open site B/);
});

await check("a host cap failure reports which children started, without hiding them", async () => {
  const state = makeHost({ failSecond: true, legacy: true });
  const result = await fanout.handler({ ...ARGS }, ctxOf(state.host));
  assert.equal(result.ok, false);
  assert.match(result.summary, /started 1 of 2/);
  assert.match(String(result.content), /Not started: open site B/);
  assert.equal(state.startInputs.length, 2, "the second spawn was attempted and rejected by the host");
});

await check("a child still running is reported with a poll hint, not waited on forever", async () => {
  const state = makeHost({ keepRunning: true });
  const startedAt = Date.now();
  const result = await fanout.handler({ ...ARGS, timeoutMs: 1000 }, ctxOf(state.host));
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.equal(result.summary, "still running");
  assert.match(String(result.content), /task_wait/);
  assert.ok(elapsed < 5_000, `the wait is bounded by the budget (took ${elapsed}ms)`);
});

await check("without a background host it fails with the standard guidance", async () => {
  const result = await fanout.handler({ ...ARGS }, ctxOf(undefined));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /host unavailable/);
});

await check("fewer than two sub-goals is rejected before anything starts", async () => {
  const state = makeHost();
  const result = await fanout.handler({ goal: "g", goals: ["only one"] }, ctxOf(state.host));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /two/);
  assert.equal(state.startInputs.length, 0, "nothing was spawned");
});

console.log(`\n${passed} fan-out checks passed${process.exitCode ? " (with failures)" : ""}\n`);
