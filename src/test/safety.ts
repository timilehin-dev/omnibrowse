import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type Settings } from "../shared/types";
import { requiresApproval } from "../runtime/policy";
import { resolveTargetHost } from "../runtime/sitePolicy";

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

const attended = { unattended: false };
const unattended = { unattended: true };

const settings = (patch: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, ...patch });

console.log("\nattended approvals");

await check("destructive tools ask in the default mode", () => {
  const gate = requiresApproval("tab_close", settings({ approvalMode: "ask" }), attended);
  assert.equal(gate.required, true);
  assert.match(gate.reason, /irreversible|destroys/);
});

await check("read tools never ask", () => {
  assert.equal(requiresApproval("page_snapshot", settings({ approvalMode: "ask" }), attended).required, false);
});

await check("allow-all disables attended approvals", () => {
  assert.equal(requiresApproval("tab_close", settings({ approvalMode: "allow-all" }), attended).required, false);
});

console.log("\nunattended approvals");

await check("unattended destructive tools require approval under standard autonomy", () => {
  const gate = requiresApproval("tab_close", settings({ autonomy: "standard" }), unattended);
  assert.equal(gate.required, true);
  assert.match(gate.reason, /nothing is watching/);
});

await check("unattended read tools are allowed under standard autonomy", () => {
  assert.equal(requiresApproval("page_snapshot", settings({ autonomy: "standard" }), unattended).required, false);
});

await check("strict autonomy denies destructive tools", () => {
  const gate = requiresApproval("tab_close", settings({ autonomy: "strict" }), unattended);
  assert.equal(gate.required, true);
  assert.match(gate.reason, /strict/);
});

await check("strict autonomy still allows reads", () => {
  assert.equal(requiresApproval("page_text", settings({ autonomy: "strict" }), unattended).required, false);
});

await check("full autonomy removes approvals even for destructive tools", () => {
  assert.equal(requiresApproval("tab_close", settings({ autonomy: "full" }), unattended).required, false);
});

await check("outbound channels are gated unattended even when not destructive", () => {
  for (const tool of ["clipboard_write", "download_start", "cookie_set"]) {
    const gate = requiresApproval(tool, settings({ autonomy: "standard" }), unattended);
    assert.equal(gate.required, true, `${tool} should be gated`);
  }
});

await check("approvalMode allow-all does not weaken unattended autonomy", () => {
  const gate = requiresApproval(
    "tab_close",
    settings({ approvalMode: "allow-all", autonomy: "strict" }),
    unattended
  );
  assert.equal(gate.required, true);
});

console.log("\nfacade op approvals");

const standard = settings({ autonomy: "standard" });

await check("read ops inside gated facades stay ungated", () => {
  const reads: Array<[string, Record<string, unknown>]> = [
    ["memory", { op: "list" }],
    ["memory", { op: "search", query: "editor" }],
    ["data", { op: "artifact_read", id: "a1" }],
    ["data", { op: "download_list" }],
    ["task", { op: "status", taskId: "t1" }],
    ["task", { op: "list" }],
    ["skill", { op: "list" }],
    ["skill", { op: "get", name: "publish" }],
    ["system", { op: "tool_search", query: "cookie" }],
    ["schedule", { op: "list" }]
  ];
  for (const [tool, args] of reads) {
    assert.equal(requiresApproval(tool, standard, attended, args).required, false, `${tool} ${args.op} asks attended`);
    assert.equal(requiresApproval(tool, standard, unattended, args).required, false, `${tool} ${args.op} asks unattended`);
  }
});

await check("destructive and external ops inside those facades still ask", () => {
  const gated: Array<[string, Record<string, unknown>, RegExp]> = [
    ["memory", { op: "write", text: "the user prefers tabs" }, /irreversible/],
    ["memory", { op: "delete", id: "m1" }, /destroys state/],
    ["data", { op: "site_forget", host: "example.com" }, /irreversible/],
    ["task", { op: "fanout", goals: ["a", "b"] }, /outside the browser/],
    ["skill", { op: "execute_code", code: "return 1" }, /destroys state/],
    ["system", { op: "site_policy", action: "list" }, /irreversible/],
    ["system", { op: "toolbox_load", group: "cdp" }, /irreversible/],
    ["schedule", { op: "create", when: "every 2h", prompt: "check prices" }, /irreversible/]
  ];
  for (const [tool, args, reason] of gated) {
    const gate = requiresApproval(tool, standard, attended, args);
    assert.equal(gate.required, true, `${tool} ${args.op} is not gated`);
    assert.match(gate.reason, reason, `${tool} ${args.op} reason was "${gate.reason}"`);
    assert.match(gate.reason, new RegExp(`^${tool} ${args.op}\\b`), `${tool} ${args.op} reason hides the op`);
    assert.equal(requiresApproval(tool, standard, unattended, args).required, true, `${tool} ${args.op} is not gated unattended`);
  }
});

await check("outbound write ops stay gated unattended through their own name", () => {
  const gate = requiresApproval("data", standard, unattended, { op: "download_start", url: "https://example.com/f" });
  assert.equal(gate.required, true);
  assert.match(gate.reason, /^data download_start needs approval/);
  assert.equal(requiresApproval("data", standard, attended, { op: "download_start", url: "https://example.com/f" }).required, false);
});

await check("a missing or unknown op falls back to the facade maximum", () => {
  for (const args of [undefined, {}, { op: "nope" }, { op: 7 }]) {
    const gate = requiresApproval("memory", standard, attended, args);
    assert.equal(gate.required, true, `memory with ${JSON.stringify(args)} slipped through`);
    assert.equal(gate.reason, "memory is irreversible", "the fallback should name the facade only");
  }
  assert.equal(requiresApproval("memory", standard, unattended, undefined).required, true);
  assert.equal(requiresApproval("skill", standard, attended, { op: "nope" }).required, true);
});

await check("old aliases keep their own effects and reason text", () => {
  const read = requiresApproval("memory_list", standard, unattended);
  assert.equal(read.required, false);
  const write = requiresApproval("memory_write", standard, attended);
  assert.equal(write.required, true);
  assert.match(write.reason, /^memory_write is irreversible$/);
  const fanout = requiresApproval("task_fanout", standard, unattended);
  assert.equal(fanout.required, true);
  assert.match(fanout.reason, /^task_fanout needs approval/);
});

await check("an outbound op is gated by its own name, not its facade's", () => {
  // `data` is itself an outbound entry, so only the resolved name proves the
  // check follows the op: download_start is outbound, artifact_read is not.
  assert.equal(requiresApproval("data", standard, unattended, { op: "download_start", url: "https://example.com/f" }).required, true);
  assert.equal(requiresApproval("data", standard, unattended, { op: "artifact_read", id: "a1" }).required, false);
  assert.equal(requiresApproval("network", standard, unattended, { op: "inspect", durationMs: 1000 }).required, false);
  assert.equal(requiresApproval("network", standard, unattended, { op: "block", urlPattern: "*" }).required, true);
});

console.log("\ntarget resolution");

await check("an explicit url determines the host", async () => {
  const host = await resolveTargetHost("navigate", { url: "https://sub.example.com/a?b=1" }, { rpc: async () => ({}) }, "");
  assert.equal(host, "sub.example.com");
});

await check("a tabId resolves through the broker", async () => {
  const host = await resolveTargetHost(
    "page_click",
    { tabId: 42 },
    { rpc: async (method, params) => {
      assert.equal(method, "tabs.url");
      assert.deepEqual(params, { tabId: 42 });
      return { url: "https://github.com/tim/repo" };
    } },
    ""
  );
  assert.equal(host, "github.com");
});

await check("active-tab tools fall back to the supplied host", async () => {
  const host = await resolveTargetHost("page_snapshot", {}, { rpc: async () => ({}) }, "mail.example.org");
  assert.equal(host, "mail.example.org");
});

await check("an unusable tab response falls back to no host rather than throwing", async () => {
  const host = await resolveTargetHost(
    "page_click",
    { tabId: 99 },
    { rpc: async () => {
      throw new Error("that tab is gone");
    } },
    ""
  );
  assert.equal(host, "");
});

console.log(`\n${passed} safety checks passed${process.exitCode ? " (with failures)" : ""}\n`);
