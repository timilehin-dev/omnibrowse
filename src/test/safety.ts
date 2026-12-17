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
