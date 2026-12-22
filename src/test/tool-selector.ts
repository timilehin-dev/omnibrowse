/**
 * Two-stage tool selector suite. The decision call is always injected, so no
 * network is used; the registry is real.
 */

import assert from "node:assert/strict";
import { DEFAULT_SETTINGS, type DecisionSettings, type Settings } from "../shared/types";
import {
  CORE_GROUPS,
  TOOL_SELECTION_TOP_K,
  ToolSelectionCache,
  inferToolGroups,
  selectToolGroups,
  selectableToolGroups,
  type ToolFamilyDecision,
  type ToolFamilyRequest
} from "../runtime/tool-selector";
import {
  DEFAULT_GROUPS,
  GROUP_INFO,
  clearDynamicTools,
  groupOf,
  registerDynamicTools,
  toolsInGroup
} from "../tools/registry";
import type { ToolDefinition } from "../tools/defs";

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${(error as Error).message.split("\n").join("\n  ")}`);
  }
}

function settings(patch: Partial<DecisionSettings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    decision: {
      ...DEFAULT_SETTINGS.decision,
      enabled: true,
      baseUrl: "https://decision.invalid/v1",
      model: "test-model",
      apiKey: "test-key",
      timeoutMs: 2000,
      confidenceThreshold: 0.6,
      ...patch
    }
  };
}

type Recorder = {
  requests: ToolFamilyRequest[];
  decide: (request: ToolFamilyRequest) => Promise<ToolFamilyDecision>;
};

function recorder(
  answer: ToolFamilyDecision | (() => ToolFamilyDecision | Promise<ToolFamilyDecision>)
): Recorder {
  const requests: ToolFamilyRequest[] = [];
  return {
    requests,
    decide: async (request) => {
      requests.push(request);
      return typeof answer === "function" ? answer() : answer;
    }
  };
}

const freshCache = () => new ToolSelectionCache();

async function main(): Promise<void> {
  clearDynamicTools();

  await check("disabled decision routing mounts exactly DEFAULT_GROUPS without a call", async () => {
    const { requests, decide } = recorder({ choice: "cdp", confidence: 0.99 });
    const result = await selectToolGroups(
      settings({ enabled: false }),
      { goal: "open the settings page" },
      { decide, cache: freshCache() }
    );
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
    assert.equal(result.source, "disabled");
    assert.equal(result.primary, null);
    assert.equal(result.confidence, 0);
    assert.deepEqual(result.ranked, []);
    assert.equal(requests.length, 0, "a disabled selector must not call the classifier");
  });

  await check("intent words mount the matching advanced group without a classifier", async () => {
    for (const [goal, group] of [
      ["inspect the network request body for this API call", "network"],
      ["inspect the requests this page makes", "network"],
      ["check the accessibility tree for this dialog", "cdp"],
      ["read the computed style of this box", "cdp"],
      ["clear the cookies and local storage for this site", "storage"],
      ["test this page at a mobile viewport", "emulation"]
    ] as const) {
      const result = await selectToolGroups(settings({ enabled: false }), { goal }, { cache: freshCache() });
      assert.ok(result.groups.includes(group), `${goal} should mount ${group}`);
      assert.equal(result.source, "disabled");
    }
  });

  await check("intent matching stays narrow", () => {
    assert.deepEqual(inferToolGroups({ goal: "open the settings page" }), []);
    assert.deepEqual(inferToolGroups({ goal: "read the pricing table" }), []);
    assert.deepEqual(inferToolGroups({ goal: "inspect this page" }), []);
    assert.deepEqual(inferToolGroups({ planStep: "download the invoice PDF" }), []);
  });

  await check("enabled but unconfigured falls back without a call", async () => {
    const { requests, decide } = recorder({ choice: "cdp", confidence: 0.99 });
    const result = await selectToolGroups(
      settings({ apiKey: "", model: "" }),
      { goal: "open the settings page" },
      { decide, cache: freshCache() }
    );
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
    assert.equal(result.source, "disabled");
    assert.equal(requests.length, 0);
  });

  await check("a confident choice mounts core plus the chosen family", async () => {
    const { requests, decide } = recorder({ choice: "cdp", confidence: 0.92, source: "provider" });
    const result = await selectToolGroups(
      settings(),
      { goal: "upload the invoice PDF to the portal", recentTools: [{ name: "page", outcome: "ok" }] },
      { decide, cache: freshCache() }
    );

    assert.equal(result.source, "decision");
    assert.equal(result.primary, "cdp");
    assert.deepEqual(result.groups, [...CORE_GROUPS, "cdp"]);
    for (const group of CORE_GROUPS) {
      assert.ok(result.groups.includes(group), `${group} must always be mounted`);
    }
    assert.equal(result.confidence, 0.92);
    assert.ok(result.ranked.length > 0, "the selected family must have ranked tools");
    assert.ok(result.ranked.length <= TOOL_SELECTION_TOP_K);
    const mountedTools = new Set(
      result.groups.flatMap((group) => toolsInGroup(group).map((entry) => entry.name))
    );
    for (const name of result.ranked) {
      assert.ok(mountedTools.has(name), `${name} is outside the selected families`);
    }

    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.questionId, "tool-family");
    assert.match(request.instructions, /tool family/i);
    assert.deepEqual(Object.keys(request.criteria).sort(), selectableToolGroups().sort());
    for (const group of CORE_GROUPS) {
      assert.ok(!(group in request.criteria), `core group ${group} must not be offered`);
    }
    assert.equal(request.criteria.cdp, GROUP_INFO.cdp);
    assert.equal(request.confidenceThreshold, 0.6);
  });

  await check("low confidence falls back to DEFAULT_GROUPS", async () => {
    const { decide } = recorder({ choice: "cdp", confidence: 0.2, source: "provider" });
    const result = await selectToolGroups(
      settings(),
      { goal: "upload the invoice PDF to the portal" },
      { decide, cache: freshCache() }
    );
    assert.equal(result.source, "fallback");
    assert.equal(result.reason, "low-confidence");
    assert.equal(result.primary, null);
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
    assert.equal(result.confidence, 0.2);
  });

  await check("a provider timeout reported by the decider falls back", async () => {
    const { decide } = recorder({ choice: null, confidence: 0, source: "fallback", reason: "timeout" });
    const result = await selectToolGroups(
      settings(),
      { goal: "read the pricing table" },
      { decide, cache: freshCache() }
    );
    assert.equal(result.source, "fallback");
    assert.equal(result.reason, "timeout");
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
  });

  await check("a thrown decision call never escapes and falls back", async () => {
    const { decide } = recorder(() => {
      throw new Error("socket hang up");
    });
    const result = await selectToolGroups(
      settings(),
      { goal: "read the pricing table" },
      { decide, cache: freshCache() }
    );
    assert.equal(result.source, "fallback");
    assert.equal(result.reason, "error");
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
  });

  await check("a repeated summary is served from cache with one decision call", async () => {
    const { requests, decide } = recorder({ choice: "storage", confidence: 0.9 });
    const cache = freshCache();
    const input = {
      goal: "clear the cookies for this site",
      planStep: "open the storage panel",
      recentTools: [{ name: "page", outcome: "ok" as const }]
    };

    const first = await selectToolGroups(settings(), input, { decide, cache, now: () => 1_000 });
    const second = await selectToolGroups(settings(), input, { decide, cache, now: () => 2_000 });
    assert.equal(requests.length, 1, "the second selection must hit the cache");
    assert.deepEqual(second.groups, first.groups);
    assert.equal(second.primary, "storage");
    assert.equal(second.source, "decision");

    const different = await selectToolGroups(
      settings(),
      { ...input, goal: "download every image on the page" },
      { decide, cache, now: () => 3_000 }
    );
    assert.equal(requests.length, 2, "a different goal must miss the cache");
    assert.equal(different.primary, "storage");
  });

  await check("an expired cache entry asks again", async () => {
    const { requests, decide } = recorder({ choice: "network", confidence: 0.9 });
    const cache = freshCache();
    const input = { goal: "block the tracker request" };
    await selectToolGroups(settings(), input, { decide, cache, now: () => 1_000, ttlMs: 500 });
    await selectToolGroups(settings(), input, { decide, cache, now: () => 2_000, ttlMs: 500 });
    assert.equal(requests.length, 2);
  });

  await check("an invalid choice falls back", async () => {
    const { decide } = recorder({ choice: "not-a-group", confidence: 0.99 });
    const result = await selectToolGroups(
      settings(),
      { goal: "do the thing" },
      { decide, cache: freshCache() }
    );
    assert.equal(result.source, "fallback");
    assert.equal(result.reason, "invalid-choice");
    assert.deepEqual(result.groups, DEFAULT_GROUPS);
  });

  await check("mcp is only selectable when it has dynamic tools", async () => {
    assert.ok(!selectableToolGroups().includes("mcp"), "mcp must not be offered while empty");

    const { decide } = recorder({ choice: "mcp", confidence: 0.99 });
    const refused = await selectToolGroups(
      settings(),
      { goal: "call the demo lookup tool" },
      { decide, cache: freshCache() }
    );
    assert.equal(refused.reason, "invalid-choice");
    assert.deepEqual(refused.groups, DEFAULT_GROUPS);

    const dynamic: ToolDefinition = {
      name: "mcp_demo_lookup",
      description: "Look up a record in the demo MCP server",
      parameters: { type: "object", properties: {} },
      effects: "read",
      approval: "never",
      group: "mcp",
      handler: async () => ({ ok: true, summary: "ok" })
    };
    registerDynamicTools([dynamic]);
    try {
      assert.ok(selectableToolGroups().includes("mcp"), "mcp becomes selectable with tools");

      const chosen = await selectToolGroups(
        settings(),
        { goal: "call the demo lookup tool" },
        { decide, cache: freshCache() }
      );
      assert.equal(chosen.source, "decision");
      assert.equal(chosen.primary, "mcp");
      assert.deepEqual(chosen.groups, [...CORE_GROUPS, "mcp"]);
      assert.ok(chosen.ranked.includes("mcp_demo_lookup"));
    } finally {
      clearDynamicTools();
    }
    assert.ok(!selectableToolGroups().includes("mcp"), "clearing dynamic tools removes mcp again");
  });

  await check("ranked tools stay inside the mounted groups", async () => {
    const { decide } = recorder({ choice: "documents", confidence: 0.9 });
    const result = await selectToolGroups(
      settings(),
      { goal: "summarise the attached PDF contract" },
      { decide, cache: freshCache() }
    );
    const mounted = new Set(result.groups);
    assert.ok(result.ranked.length > 0);
    for (const name of result.ranked) {
      const tool = [...mounted].flatMap((group) => toolsInGroup(group)).find((entry) => entry.name === name);
      assert.ok(tool, `${name} is not in a mounted group`);
      assert.ok(mounted.has(groupOf(tool)), `${name} belongs to an unmounted group`);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main();
