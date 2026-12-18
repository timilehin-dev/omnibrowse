import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

// Install the shim before any module that opens the database is imported.
installIdbShim();

const { db } = await import("../lib/db");
const { isInternalArtifact, userArtifacts } = await import("../lib/artifacts");
const { collectExportData, importAll, EXPORT_VERSION } = await import("../panel/exportImport");
const { catalog, DEFAULT_GROUPS, executeTool, TOOL_BY_NAME } = await import("../tools/registry");
const { toolFail, toolOk } = await import("../tools/defs/helpers");
const {
  ARTIFACT_CONTENT_THRESHOLD,
  ARTIFACT_DATA_THRESHOLD,
  ARTIFACT_DEFAULT_SLICE,
  ARTIFACT_DIGEST_CHARS,
  artifactIdFor,
  contentDigest,
  finalizeToolResult,
  getArtifact,
  searchArtifact,
  sliceArtifact
} = await import("../runtime/toolResults");
import type { Artifact, ToolOutcome } from "../shared/types";
import type { ToolContext } from "../tools/defs";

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

const ctx = {
  rpc: async () => {
    throw new Error("artifact tests do not talk to the browser");
  },
  settings: {},
  signal: new AbortController().signal,
  run: { id: "run_1", chatId: "chat_1" },
  toolbox: { load() {}, mounted: () => [], catalog: () => [], search: () => [] }
} as unknown as ToolContext;

const meta = { tool: "page_text", runId: "run_1", sourceUrl: "https://example.test/page" };
const bigText = (lines: number, prefix = "line"): string =>
  Array.from({ length: lines }, (_, i) => `${prefix} ${i}`).join("\n");

/** A body of roughly `chars` characters, comfortably over the store threshold. */
const filler = (chars: number): string =>
  "abcdefghij".repeat(Math.ceil(chars / 10)).slice(0, chars);

async function artifactCount(): Promise<number> {
  return (await db.all<Artifact>("artifacts")).length;
}

async function read(id: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  return executeTool("artifact_read", { id, ...args }, ctx);
}

await check("artifact_read is reachable without a toolbox_load", () => {
  assert.ok(DEFAULT_GROUPS.includes("data"), "the data group is mounted by default");
  const data = catalog(DEFAULT_GROUPS).find((entry) => entry.group === "data");
  assert.ok(data?.tools.includes("data"), "so digests always have a reader");
  const facade = TOOL_BY_NAME.get("data");
  assert.ok(facade?.parameters.properties.op.enum?.includes("artifact_read"), "the data facade exposes artifact_read");
});

console.log("\nsize thresholds");

await check("a small result stays inline and is not stored", async () => {
  const before = await artifactCount();
  const outcome = toolOk("short", "x".repeat(ARTIFACT_CONTENT_THRESHOLD), { rows: 2 });
  const next = await finalizeToolResult(outcome, meta);
  assert.equal(next.artifact, undefined, "no artifact ref for a small result");
  assert.equal(next.content, outcome.content, "content is untouched");
  assert.deepEqual(next.data, { rows: 2 }, "data is untouched");
  assert.equal(await artifactCount(), before, "nothing was written");
});

await check("content just over the threshold is moved into an artifact", async () => {
  const text = "y".repeat(ARTIFACT_CONTENT_THRESHOLD + 1);
  const next = await finalizeToolResult(toolOk("long", text), meta);
  assert.ok(next.artifact, "an artifact ref is attached");
  assert.equal(next.artifact?.kind, "text");
  assert.ok(next.content && next.content.length < text.length, "the transcript body is smaller");
  assert.ok(next.content?.includes(next.artifact!.id), "the digest names the artifact");
  assert.ok(next.content?.includes("artifact_read"), "the digest tells the model how to read it");
});

await check("JSON data over its own threshold is moved, content stays inline", async () => {
  const data = { rows: Array.from({ length: 800 }, (_, i) => ({ i, label: `row-${i}` })) };
  assert.ok(JSON.stringify(data).length > ARTIFACT_DATA_THRESHOLD, "fixture is large enough");
  const content = "ok";
  const next = await finalizeToolResult(toolOk("rows", content, data), meta);
  assert.ok(next.artifact, "an artifact ref is attached");
  assert.equal(next.artifact?.kind, "json");
  assert.ok(next.content?.startsWith(content), "short content is kept");
  assert.ok(next.content?.includes("artifact_read"), "and gains a pointer to the artifact");
  const pointer = next.data as { artifact?: { id: string }; note?: string };
  assert.equal(pointer.artifact?.id, next.artifact?.id, "data points at the same artifact");
  assert.ok(pointer.note?.includes("artifact_read"));
});

await check("small JSON data is not stored", async () => {
  const before = await artifactCount();
  const next = await finalizeToolResult(toolOk("rows", "ok", { rows: [1, 2, 3] }), meta);
  assert.equal(next.artifact, undefined);
  assert.deepEqual(next.data, { rows: [1, 2, 3] });
  assert.equal(await artifactCount(), before);
});

console.log("\nround-trip and content addressing");

await check("the stored body round-trips exactly", async () => {
  const text = bigText(900);
  const next = await finalizeToolResult(toolOk("page text", text), meta);
  const stored = await getArtifact(next.artifact!.id);
  assert.ok(stored, "artifact is readable by id");
  assert.equal(stored!.text, text, "the full body is byte-identical");
  assert.equal(stored!.internal, true, "tool results are internal artifacts");
  assert.equal(stored!.runId, "run_1");
  assert.equal(stored!.sourceUrl, "https://example.test/page");
  assert.equal(stored!.size, text.length);
  assert.equal(stored!.kind, "text");
  assert.equal(stored!.mime, "text/plain");
  assert.ok(next.artifact!.bytes >= text.length, "bytes counts the UTF-8 body");
});

await check("content and data are both preserved in one artifact", async () => {
  const text = bigText(700);
  const data = { rows: Array.from({ length: 900 }, (_, i) => ({ i })) };
  const next = await finalizeToolResult(toolOk("both", text, data), meta);
  const stored = await getArtifact(next.artifact!.id);
  assert.ok(stored?.text?.startsWith(text), "the content body is kept");
  assert.ok(stored?.text?.includes('"rows"'), "the structured data is appended");
  assert.ok(stored?.text?.includes("--- structured data (JSON) ---"));
});

await check("the id is content-addressed: the same body is stored once", async () => {
  const text = bigText(600, "same");
  const before = await artifactCount();
  const first = await finalizeToolResult(toolOk("a", text), meta);
  const second = await finalizeToolResult(toolOk("b", text), { ...meta, tool: "page_snapshot" });
  assert.equal(first.artifact?.id, second.artifact?.id, "identical content shares one id");
  assert.equal(await artifactCount(), before + 1, "only one row was added");
  assert.equal(await artifactIdFor(text), first.artifact?.id, "the id derives from the digest");
});

await check("the digest is stable and names its algorithm", async () => {
  const text = bigText(50);
  const digest = await contentDigest(text);
  assert.match(digest, /^(sha256|fnv1a):[0-9a-f]+$/, `unexpected digest ${digest}`);
  assert.equal(await contentDigest(text), digest, "same body, same digest");
  assert.notEqual(await contentDigest(`${text}!`), digest, "different body, different digest");
});

await check("the digest keeps a bounded preview of the body", async () => {
  const text = bigText(2000);
  const next = await finalizeToolResult(toolOk("preview", text), meta);
  const content = next.content ?? "";
  assert.ok(content.length < ARTIFACT_DIGEST_CHARS + 400, `digest too long: ${content.length}`);
  assert.ok(content.startsWith(text.slice(0, 200)), "the preview starts at the top of the body");
  assert.ok(content.includes("chars shown"));
});

console.log("\nfailures are never stored");

await check("a failed outcome is left untouched even when it is large", async () => {
  const before = await artifactCount();
  const failure = toolFail("page read failed", "timeout", bigText(1200), { rows: Array.from({ length: 900 }, (_, i) => i) });
  const next = await finalizeToolResult(failure, meta);
  assert.equal(next.artifact, undefined, "no artifact ref on a failure");
  assert.equal(next.content, failure.content, "the error text is unchanged");
  assert.equal(await artifactCount(), before, "nothing was written");
});

await check("a failed tool call through the registry is not stored", async () => {
  const before = await artifactCount();
  const outcome = await executeTool("artifact_read", { id: "art_missing" }, ctx);
  assert.equal(outcome.ok, false);
  const next = await finalizeToolResult(outcome, { tool: "artifact_read", runId: "run_1" });
  assert.equal(next.artifact, undefined);
  assert.equal(await artifactCount(), before);
});

await check("artifact_read never re-stores its own output", async () => {
  const stored = await finalizeToolResult(toolOk("big", bigText(1500)), meta);
  const before = await artifactCount();
  const outcome = await read(stored.artifact!.id, { limit: 20_000 });
  const next = await finalizeToolResult(outcome, { tool: "artifact_read", runId: "run_1" });
  assert.equal(next.artifact, undefined, "artifact_read output stays inline");
  assert.equal(await artifactCount(), before);
});

console.log("\nartifact_read: slices");

await check("a slice returns the requested range and says when more remains", async () => {
  const body = filler(ARTIFACT_CONTENT_THRESHOLD + 1000);
  const stored = await finalizeToolResult(toolOk("slice", body), meta);
  const artifact = await getArtifact(stored.artifact!.id);
  const slice = sliceArtifact(artifact!, 100, 250);
  assert.equal(slice.text, body.slice(100, 350));
  assert.equal(slice.total, body.length);
  assert.equal(slice.hasMore, true);
  assert.equal(slice.nextOffset, 350);

  const outcome = await read(stored.artifact!.id, { offset: 100, limit: 250 });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.content?.includes(body.slice(100, 350)), "the slice body is returned");
  assert.ok(outcome.content?.includes("for more"), "the result says how to continue");
  const data = outcome.data as { offset: number; end: number; total: number; hasMore: boolean; nextOffset: number };
  assert.deepEqual(
    { offset: data.offset, end: data.end, total: data.total, hasMore: data.hasMore, nextOffset: data.nextOffset },
    { offset: 100, end: 350, total: body.length, hasMore: true, nextOffset: 350 }
  );
});

await check("the last slice reports the end of the artifact", async () => {
  const body = filler(ARTIFACT_CONTENT_THRESHOLD + 500);
  const stored = await finalizeToolResult(toolOk("tail", body), meta);
  const outcome = await read(stored.artifact!.id, { offset: body.length - 10, limit: ARTIFACT_DEFAULT_SLICE });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.content?.includes("End of artifact"), "no dangling 'for more' hint");
  assert.equal((outcome.data as { hasMore: boolean }).hasMore, false);
});

await check("offsets are clamped instead of throwing", async () => {
  const stored = await finalizeToolResult(toolOk("clamp", filler(ARTIFACT_CONTENT_THRESHOLD + 500)), meta);
  const artifact = await getArtifact(stored.artifact!.id);
  assert.equal(sliceArtifact(artifact!, -50, 10).offset, 0);
  assert.equal(sliceArtifact(artifact!, 10_000, 10).text, "");
});

console.log("\nartifact_read: query");

await check("query returns matching lines and pages through them", async () => {
  const noise = Array.from({ length: 300 }, (_, i) => `noise ${i}`);
  const body = [...noise, "alpha one", "beta two", "alpha three", "gamma four", "alpha five", ...noise].join("\n");
  assert.ok(body.length > ARTIFACT_CONTENT_THRESHOLD, "fixture is large enough");
  const stored = await finalizeToolResult(toolOk("query", body), meta);
  const artifact = await getArtifact(stored.artifact!.id);
  const found = searchArtifact(artifact!, "alpha", 0, 2);
  assert.equal(found.total, 3);
  assert.deepEqual(found.matches, [
    { line: 301, text: "alpha one" },
    { line: 303, text: "alpha three" }
  ]);
  assert.equal(found.hasMore, true);
  assert.equal(found.nextOffset, 2);

  const first = await read(stored.artifact!.id, { query: "alpha", limit: 2 });
  assert.equal(first.ok, true);
  assert.ok(first.content?.includes("alpha one"), "matching lines are shown");
  assert.ok(!first.content?.includes("gamma four"), "non-matching lines are not");
  assert.ok(first.content?.includes("offset=2"), "the paging hint names the next offset");
  assert.equal((first.data as { total: number }).total, 3);

  const second = await read(stored.artifact!.id, { query: "alpha", limit: 2, offset: 2 });
  assert.ok(second.content?.includes("alpha five"));
  assert.ok(!second.content?.includes("more match"), "the last page says it is the end");
});

await check("a query with no matches says so", async () => {
  const stored = await finalizeToolResult(toolOk("query", bigText(600)), meta);
  const outcome = await read(stored.artifact!.id, { query: "nothing-matches-this" });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.content?.includes("No lines"));
  assert.equal((outcome.data as { total: number }).total, 0);
});

await check("an unknown id fails with guidance", async () => {
  const outcome = await read("art_does_not_exist");
  assert.equal(outcome.ok, false);
  assert.ok(outcome.content?.includes("No artifact"), outcome.content ?? "");
});

await check("a binary artifact is refused by the text reader", async () => {
  const artifact: Artifact = {
    id: "art_binary",
    name: "scan.pdf",
    mime: "application/pdf",
    kind: "file",
    size: 12,
    base64: "JVBERi0=",
    createdAt: Date.now()
  };
  await db.put("artifacts", artifact);
  const outcome = await read("art_binary");
  assert.equal(outcome.ok, false);
  assert.ok(outcome.content?.includes("binary"));
});

console.log("\ninternal artifacts stay out of the panel and exports");

await check("user artifacts are visible, internal ones are not", async () => {
  const internal = await finalizeToolResult(toolOk("internal", bigText(700, "internal")), meta);
  const user: Artifact = {
    id: "art_user_file",
    name: "report.csv",
    mime: "text/csv",
    kind: "text",
    size: 8,
    text: "a,b\n1,2",
    createdAt: Date.now()
  };
  await db.put("artifacts", user);

  const all = await db.all<Artifact>("artifacts");
  const visible = userArtifacts(all);
  assert.ok(all.some((artifact) => artifact.id === internal.artifact!.id), "the internal row exists");
  assert.ok(!visible.some((artifact) => artifact.id === internal.artifact!.id), "it is hidden from Clippings");
  assert.ok(visible.some((artifact) => artifact.id === user.id), "a user artifact stays visible");
  assert.equal(isInternalArtifact(all.find((artifact) => artifact.id === internal.artifact!.id)!), true);
  assert.equal(isInternalArtifact(user), false);
});

await check("exports omit internal artifacts", async () => {
  const internal = await finalizeToolResult(toolOk("internal", bigText(700, "export")), meta);
  const exported = await collectExportData();
  const ids = exported.artifacts.map((artifact) => artifact.id);
  assert.ok(!ids.includes(internal.artifact!.id), "internal artifact is not exported");
  assert.ok(ids.includes("art_user_file"), "user artifacts are still exported");
});

await check("an imported artifact never carries the internal flag", async () => {
  const payload = {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    data: {
      artifacts: [
        {
          id: "art_imported",
          name: "imported.csv",
          mime: "text/csv",
          kind: "text",
          size: 4,
          text: "a,b\n",
          createdAt: Date.now(),
          internal: true
        }
      ]
    }
  };
  const file = new File([JSON.stringify(payload)], "omnibrowse-export.json", { type: "application/json" });
  await importAll(file);
  const stored = await getArtifact("art_imported");
  assert.ok(stored, "the artifact was imported");
  assert.equal(isInternalArtifact(stored!), false, "a hand-edited flag cannot hide it");
});

await check("artifact_get refuses to hand back an internal artifact", async () => {
  const internal = await finalizeToolResult(toolOk("internal", bigText(700, "get")), meta);
  const outcome = await executeTool("artifact_get", { id: internal.artifact!.id }, ctx);
  assert.equal(outcome.ok, false);
  assert.ok(outcome.content?.includes("artifact_read"), "it points at the reader instead");
});

console.log(`\n${passed} tool-result checks passed${process.exitCode ? " (with failures)" : ""}\n`);
