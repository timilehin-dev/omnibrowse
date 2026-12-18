import assert from "node:assert/strict";
import { describeSchedule, nextCronRun, parseCron } from "../lib/cron";
import { ALL_TOOLS, MODEL_TOOLS, DEFAULT_GROUPS, catalog, searchTools } from "../tools/registry";

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

const UTC = "UTC";
// Monday, 14 December 2026, 10:30 UTC.
const FROM = Date.UTC(2026, 11, 14, 10, 30);

function utc(iso: string): number {
  return new Date(iso).getTime();
}

console.log("\ncron parsing");

check("expands wildcard fields", () => {
  const fields = parseCron("* * * * *");
  assert.equal(fields.minutes.length, 60);
  assert.equal(fields.hours.length, 24);
  assert.equal(fields.months.length, 12);
  assert.equal(fields.weekdays.length, 7);
});

check("supports steps, ranges and lists", () => {
  const fields = parseCron("*/15 9-17 1,15 3-5 1-5");
  assert.deepEqual(fields.minutes, [0, 15, 30, 45]);
  assert.deepEqual(fields.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(fields.days, [1, 15]);
  assert.deepEqual(fields.months, [3, 4, 5]);
  assert.deepEqual(fields.weekdays, [1, 2, 3, 4, 5]);
});

check("maps weekday 7 to Sunday", () => {
  assert.deepEqual(parseCron("0 0 * * 7").weekdays, [0]);
});

check("rejects malformed expressions", () => {
  assert.throws(() => parseCron("* * * *"));
  assert.throws(() => parseCron("99 * * * *"));
  assert.throws(() => parseCron("*/0 * * * *"));
  assert.throws(() => parseCron("a b c d e"));
});

console.log("\ncron next run (UTC)");

check("daily 09:00 rolls to the next day", () => {
  assert.equal(nextCronRun("0 9 * * *", FROM, UTC), utc("2026-12-15T09:00:00Z"));
});

check("a time equal to `from` is not returned", () => {
  assert.equal(nextCronRun("30 10 * * *", FROM, UTC), utc("2026-12-15T10:30:00Z"));
});

check("minute steps land inside the same hour", () => {
  assert.equal(nextCronRun("*/15 * * * *", FROM, UTC), utc("2026-12-14T10:45:00Z"));
});

check("weekday-only schedules skip to the next matching day", () => {
  // 14 Dec 2026 is a Monday; 09:00 Monday has already passed.
  assert.equal(nextCronRun("0 9 * * 1", FROM, UTC), utc("2026-12-21T09:00:00Z"));
});

check("day-of-month and weekday match either when both are set", () => {
  // 14 Dec is a Monday and weekday=1, so 12:00 today matches even though the 13th has passed.
  assert.equal(nextCronRun("0 12 13 * 1", FROM, UTC), utc("2026-12-14T12:00:00Z"));
});

check("monthly schedules roll across a month boundary", () => {
  assert.equal(nextCronRun("0 6 1 * *", FROM, UTC), utc("2027-01-01T06:00:00Z"));
});

check("honours a non-UTC timezone", () => {
  // 09:00 America/New_York in December is 14:00 UTC.
  assert.equal(nextCronRun("0 9 * * *", FROM, "America/New_York"), utc("2026-12-14T14:00:00Z"));
});

check("rejects an unknown timezone", () => {
  assert.throws(() => nextCronRun("0 9 * * *", FROM, "Mars/Olympus"));
});

console.log("\nschedule description");

check("describes all three schedule kinds", () => {
  assert.match(describeSchedule({ kind: "interval", everyMs: 1_800_000 }), /30 minute/i);
  // A human phrase ("Daily at 09:00") is better than echoing the expression.
  const cron = describeSchedule({ kind: "cron", expr: "0 9 * * *" });
  assert.ok(/09:00|9:00/i.test(cron), `expected the daily time in "${cron}"`);
  assert.match(describeSchedule({ kind: "once", at: FROM }), /once at/i);
});

console.log("\ntool surface");

check("the registry has the full breadth", () => {
  assert.ok(ALL_TOOLS.length >= 40, `expected at least 40 tools, found ${ALL_TOOLS.length}`);
  const names = new Set(ALL_TOOLS.map((tool) => tool.name));
  assert.equal(names.size, ALL_TOOLS.length, "duplicate tool names");
  for (const name of ["page_snapshot", "schedule_create", "task_create", "memory_write", "skill_save", "toolbox_load", "cookie_get", "page_eval", "page_trusted_click"]) {
    assert.ok(names.has(name), `missing tool ${name}`);
  }
});

check("default groups mount the core surface only", () => {
  const mounted = catalog(DEFAULT_GROUPS);
  const loaded = mounted.filter((entry) => entry.loaded).map((entry) => entry.group);
  assert.ok(loaded.includes("page"));
  assert.ok(loaded.includes("schedule"));
  assert.ok(!loaded.includes("cdp"), "cdp should be lazy");
  assert.ok(!loaded.includes("history"), "history should be lazy");
  const total = mounted.reduce((sum, entry) => sum + entry.tools.length, 0);
  assert.equal(total, MODEL_TOOLS.length, "catalogue must cover every model-facing tool exactly once");
});

check("tool_search finds and attributes groups", () => {
  const hits = searchTools("cookie");
  assert.ok(hits.length > 0);
  assert.ok(hits.some((hit) => hit.group === "storage"), "cookie search should reach the storage group");
  // Cross-group matches are useful, but every hit must still be a real tool.
  assert.ok(hits.every((hit) => MODEL_TOOLS.some((tool) => tool.name === hit.name)));
  assert.ok(searchTools("pdf").some((hit) => hit.group === "cdp"));
});

console.log(`\n${passed} spine checks passed${process.exitCode ? " (with failures)" : ""}\n`);
