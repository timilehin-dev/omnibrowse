import assert from "node:assert/strict";
import { bumpDomVersion, currentDomVersion, resetDomVersion } from "../content/dom-version";
import { createRegistry } from "../content/snapshot/core";
import {
  buildSnapshot,
  decideSnapshotShortCircuit,
  resetSnapshotVersions,
  unchangedSnapshot
} from "../content/snapshot/walk";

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

console.log("\ndom version");

await check("the version is monotonic", () => {
  resetDomVersion(5);
  assert.equal(currentDomVersion(), 5);
  assert.equal(bumpDomVersion(), 6);
  assert.equal(bumpDomVersion(), 7);
  assert.equal(currentDomVersion(), 7);
});

console.log("\nshort-circuit decision");

await check("a matching version with a walked view short-circuits", () => {
  const decision = decideSnapshotShortCircuit({
    sinceVersion: 7,
    version: 7,
    mode: "interactive",
    max: 50,
    last: { version: 7, generation: 4 }
  });
  assert.deepEqual(decision, { generation: 4 });
});

await check("a stale version, a force, or no version always walks", () => {
  const base = {
    version: 7,
    mode: "interactive" as const,
    max: 50,
    last: { version: 7, generation: 4 }
  };
  assert.equal(decideSnapshotShortCircuit({ ...base, sinceVersion: 6 }), null);
  assert.equal(decideSnapshotShortCircuit({ ...base, sinceVersion: 7, force: true }), null);
  assert.equal(decideSnapshotShortCircuit({ ...base }), null);
  assert.equal(
    decideSnapshotShortCircuit({ ...base, sinceVersion: 7, last: { version: 6, generation: 4 } }),
    null,
    "a view walked at an older version cannot answer for the current one"
  );
});

await check("the unchanged response keeps the wire shape", () => {
  const response = unchangedSnapshot(7, 4);
  assert.deepEqual(response, {
    unchanged: true,
    version: 7,
    generation: 4,
    nodes: [],
    total: 0,
    truncated: false
  });
  const wire = { ...response, url: "https://example.test/", title: "Example" };
  assert.equal(wire.url, "https://example.test/");
  assert.equal(wire.title, "Example");
  assert.equal(wire.unchanged, true);
});

console.log("\nbuildSnapshot");

const savedDocument = (globalThis as { document?: unknown }).document;
(globalThis as { document?: unknown }).document = {
  body: { children: [] },
  documentElement: { children: [] }
};

try {
  await check("a walk records its version and a repeat request short-circuits", () => {
    resetDomVersion(10);
    resetSnapshotVersions();
    const registry = createRegistry();

    const first = buildSnapshot(registry, { mode: "interactive", max: 50 });
    assert.equal(first.unchanged, undefined);
    assert.equal(first.version, 10);
    assert.equal(first.generation, 1);
    assert.deepEqual(first.nodes, []);

    const second = buildSnapshot(registry, { mode: "interactive", max: 50, sinceVersion: 10 });
    assert.equal(second.unchanged, true);
    assert.equal(second.version, 10);
    assert.equal(second.generation, first.generation, "the ref generation is kept");
    assert.deepEqual(second.nodes, []);
    assert.equal(second.total, 0);
    assert.equal(second.truncated, false);
  });

  await check("a different mode or max walks even at the same version", () => {
    resetDomVersion(10);
    resetSnapshotVersions();
    const registry = createRegistry();
    buildSnapshot(registry, { mode: "interactive", max: 50 });

    const otherMax = buildSnapshot(registry, { mode: "interactive", max: 60, sinceVersion: 10 });
    assert.equal(otherMax.unchanged, undefined, "max is part of the cached view");
    assert.equal(otherMax.generation, 2);

    const otherMode = buildSnapshot(registry, { mode: "full", max: 60, sinceVersion: 10 });
    assert.equal(otherMode.unchanged, undefined, "mode is part of the cached view");
    assert.equal(otherMode.generation, 3);
  });

  await check("force and a bumped version walk", () => {
    resetDomVersion(10);
    resetSnapshotVersions();
    const registry = createRegistry();
    buildSnapshot(registry, { mode: "interactive", max: 50 });

    const forced = buildSnapshot(registry, { mode: "interactive", max: 50, sinceVersion: 10, force: true });
    assert.equal(forced.unchanged, undefined);
    assert.equal(forced.generation, 2);
    assert.equal(currentDomVersion(), 10, "walking does not change the version");

    bumpDomVersion();
    const bumped = buildSnapshot(registry, { mode: "interactive", max: 50, sinceVersion: 10 });
    assert.equal(bumped.unchanged, undefined);
    assert.equal(bumped.version, 11);
    assert.equal(bumped.generation, 3);
  });

  await check("an omitted sinceVersion always walks", () => {
    resetDomVersion(12);
    resetSnapshotVersions();
    const registry = createRegistry();
    buildSnapshot(registry, { mode: "interactive", max: 50 });
    const again = buildSnapshot(registry, { mode: "interactive", max: 50 });
    assert.equal(again.unchanged, undefined);
    assert.equal(again.generation, 2);
  });
} finally {
  if (savedDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = savedDocument;
  resetDomVersion();
  resetSnapshotVersions();
}

console.log(`\n${passed} dom-version checks passed${process.exitCode ? " (with failures)" : ""}\n`);
