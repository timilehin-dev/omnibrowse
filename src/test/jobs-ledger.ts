import assert from "node:assert/strict";
import "./dom-shim";
import { DomNode, allByClass, collectButtons, countByClass, findByClass, textsByClass } from "./dom-shim";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { JobsView } = await import("../panel/views/jobs");
const { LedgerView } = await import("../panel/views/ledger");
const { listWatches, saveWatch } = await import("../runtime/watches");
const { db } = await import("../lib/db");
const { recordAudit } = await import("../runtime/audit");
type Job = import("../shared/types").Job;
type Task = import("../shared/types").Task;
type Memory = import("../shared/types").Memory;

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const asDom = (node: HTMLElement) => node as unknown as DomNode;

const now = Date.now();

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    name: "Morning brief",
    prompt: "summarise the inbox",
    schedule: { kind: "interval", everyMs: 3_600_000 },
    timezone: "UTC",
    enabled: true,
    catchUp: "skip",
    chatId: "chat-1",
    createdAt: now - 86_400_000,
    updatedAt: now,
    nextRunAt: now + 3_600_000,
    lastStatus: "done",
    runCount: 2,
    failureCount: 0,
    ...overrides
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    chatId: "chat-1",
    goal: "Audit the competitor pricing page",
    status: "running",
    createdAt: now - 60_000,
    startedAt: now - 60_000,
    depth: 0,
    ...overrides
  };
}

const jobsState = (jobs: Job[], tasks: Task[]) => ({ jobs, tasks }) as never;

console.log("\njobs view on the shared flat list");

await check("jobs render both flat lists with their section titles", () => {
  const view = new JobsView();
  view.update(jobsState([job()], [task()]));
  const root = asDom(view.root);
  assert.deepEqual(textsByClass(root, "section-title"), ["Scheduled jobs", "Detached tasks"]);
  assert.equal(countByClass(root, "list"), 2, "each list keeps its own host");
  assert.equal(countByClass(root, "view-head"), 0, "the jobs view has no shared header");
  assert.equal(countByClass(root, "desk-mono"), 0, "and no count chip");
  assert.equal(countByClass(root, "list-row"), 2);
  assert.equal(findByClass(root, "list-title")?.textContent, "Morning brief");
  assert.match(root.textContent ?? "", /Every 1 hour/);
  assert.match(root.textContent ?? "", /succeeded/);
  assert.match(root.textContent ?? "", /Audit the competitor pricing page/);
  assert.match(root.textContent ?? "", /running/);
});

await check("a job row keeps its toggle, run and delete controls", () => {
  const view = new JobsView();
  view.update(jobsState([job()], []));
  const root = asDom(view.root);
  const buttons = collectButtons(root);
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["On", "Run now", "Delete"]
  );
  assert.equal(buttons[0]?.getAttribute("aria-pressed"), "true");
  assert.equal(buttons[0]?.getAttribute("aria-label"), "Disable the job called Morning brief");
  assert.equal(buttons[1]?.getAttribute("aria-label"), "Run the job called Morning brief now");
  assert.equal(buttons[2]?.getAttribute("aria-label"), "Delete the job called Morning brief");
  assert.match(buttons[2]?.className ?? "", /danger/);
  assert.match(root.textContent ?? "", /next /);
});

await check("a paused job shows Off and a paused next run", () => {
  const view = new JobsView();
  view.update(jobsState([job({ enabled: false, nextRunAt: undefined })], []));
  const root = asDom(view.root);
  const toggle = collectButtons(root)[0];
  assert.equal(toggle?.textContent, "Off");
  assert.equal(toggle?.getAttribute("aria-pressed"), "false");
  assert.equal(toggle?.getAttribute("aria-label"), "Enable the job called Morning brief");
  assert.match(root.textContent ?? "", /next paused/);
});

await check("polling redraws only the list whose rows changed", () => {
  const view = new JobsView();
  view.update(jobsState([job()], [task()]));
  const root = asDom(view.root);
  const before = allByClass(root, "list-row");
  assert.equal(before.length, 2);

  view.update(jobsState([{ ...job() }], [{ ...task() }]));
  const unchanged = allByClass(root, "list-row");
  assert.equal(unchanged[0], before[0], "an identical poll keeps the job row");
  assert.equal(unchanged[1], before[1], "an identical poll keeps the task row");

  view.update(jobsState([job({ updatedAt: now + 1 })], [task()]));
  const jobChanged = allByClass(root, "list-row");
  assert.notEqual(jobChanged[0], before[0], "a job update redraws its row");
  assert.equal(jobChanged[1], before[1], "the task list is untouched");

  view.update(jobsState([job({ updatedAt: now + 1 })], [task({ status: "done", endedAt: now })]));
  const taskChanged = allByClass(root, "list-row");
  assert.equal(taskChanged[0], jobChanged[0], "the job list is untouched");
  assert.notEqual(taskChanged[1], jobChanged[1], "a task update redraws its row");
});

await check("each empty list keeps its own guidance", () => {
  const view = new JobsView();
  view.update(jobsState([], []));
  const root = asDom(view.root);
  assert.equal(countByClass(root, "list-row"), 0);
  assert.equal(countByClass(root, "empty"), 2, "one empty state per list");
  assert.match(root.textContent ?? "", /No scheduled jobs/);
  assert.match(root.textContent ?? "", /A job runs a saved prompt on a schedule/);
  assert.match(root.textContent ?? "", /No detached tasks/);
  assert.match(root.textContent ?? "", /A task is longer work/);
});

await check("only queued and running tasks offer Cancel", () => {
  const view = new JobsView();
  view.update(jobsState([], [task({ status: "queued" })]));
  const root = asDom(view.root);
  const cancel = collectButtons(root).find((button) => button.textContent === "Cancel");
  assert.ok(cancel, "a queued task can be cancelled");
  assert.equal(cancel.getAttribute("aria-label"), "Cancel the task Audit the competitor pricing page");

  view.update(jobsState([], [task({ status: "error", error: "selector not found", endedAt: now })]));
  assert.equal(
    collectButtons(root).some((button) => button.textContent === "Cancel"),
    false,
    "a finished task drops the control"
  );
  assert.match(root.textContent ?? "", /selector not found/);
  assert.match(root.textContent ?? "", /failed/);
});

await check("a task stopped at its step budget offers Continue and names the stop", () => {
  const view = new JobsView();
  view.update(
    jobsState(
      [],
      [task({ status: "error", runStatus: "budget", runId: "run-1", error: "Stopped after 30 steps", endedAt: now })]
    )
  );
  const root = asDom(view.root);
  const button = collectButtons(root).find((entry) => entry.textContent === "Continue");
  assert.ok(button, "a budget-stopped task can be continued");
  assert.equal(button.getAttribute("aria-label"), "Continue the task Audit the competitor pricing page");
  assert.match(root.textContent ?? "", /stopped at budget/);
  assert.equal(
    collectButtons(root).some((entry) => entry.textContent === "Cancel"),
    false,
    "a settled task has no Cancel control"
  );
});

console.log("\nledger view on the shared section list");

async function ledgerView(): Promise<{ view: InstanceType<typeof LedgerView>; root: DomNode }> {
  const view = new LedgerView();
  await view.refresh();
  return { view, root: asDom(view.root) };
}

await check("an empty ledger shows the notebook guidance", async () => {
  const { root } = await ledgerView();
  assert.equal(countByClass(root, "ledger-section"), 0);
  assert.match(findByClass(root, "empty")?.textContent ?? "", /Nothing saved yet/);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "0 entries");
});

await check("ledger sections, counts and chips come from the shared list", async () => {
  await db.put<Memory>("memories", {
    id: "m1",
    kind: "fact",
    text: "Prefers dark mode",
    tags: [],
    scope: "site:example.com",
    strength: 0.8,
    createdAt: now,
    lastUsedAt: now
  });
  await db.put<Job>("jobs", job({ enabled: false }));
  await recordAudit({ kind: "tool", name: "browser.navigate", detail: "opened", ok: true });
  await recordAudit({ kind: "tool", name: "browser.click", detail: "missed", ok: false });

  const { view, root } = await ledgerView();
  assert.deepEqual(textsByClass(root, "ledger-section-title"), ["Memories", "Schedules", "Recent actions"]);
  assert.deepEqual(textsByClass(root, "ledger-count"), ["1", "1", "2"]);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "4 entries");
  assert.equal(countByClass(root, "ledger-item"), 4);
  assert.equal(findByClass(root, "ledger-chip")?.textContent, "example.com");
  assert.deepEqual(
    allByClass(root, "ledger-dot")
      .map((dot) => dot.className)
      .sort(),
    ["ledger-dot fail", "ledger-dot off", "ledger-dot ok"]
  );
  assert.match(view.root.textContent ?? "", /Prefers dark mode/);
});

await check("a watch row pauses through the runtime store and redraws", async () => {
  const watch = await saveWatch({ name: "Price watch", target: "#price", prompt: "tell me the price" });
  const view = new LedgerView();
  await view.refresh();
  const root = asDom(view.root);
  const toggle = collectButtons(root).find((button) => button.className.includes("ledger-toggle"));
  assert.ok(toggle, "the watch has a pause control");
  assert.equal(toggle.textContent, "Pause");
  assert.equal(toggle.getAttribute("aria-label"), "Pause watch Price watch");

  toggle.dispatch("click", { stopPropagation() {} });
  await sleep(20);
  const stored = (await listWatches()).find((row) => row.id === watch.id);
  assert.equal(stored?.enabled, false, "the store row is paused");
  const after = collectButtons(root).find((button) => button.className.includes("ledger-toggle"));
  assert.equal(after?.textContent, "Resume", "the row redraws as paused");
});

console.log(`\n${passed} jobs/ledger checks passed${process.exitCode ? " (with failures)" : ""}\n`);
