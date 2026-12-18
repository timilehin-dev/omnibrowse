import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ALL_TOOLS, MODEL_TOOLS, OPS_MAP, groupOf } from "../tools/registry";
import { TOOLS_DOC_PATH, renderToolsDoc, toolsDocStatus } from "../tools/docs";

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

console.log("\ngenerated tool docs");

await check("every model-facing tool has a section", () => {
  const doc = renderToolsDoc();
  for (const tool of MODEL_TOOLS) {
    assert.ok(doc.includes(`## \`${tool.name}\``), `missing section for ${tool.name}`);
    assert.ok(doc.includes(`\`${groupOf(tool)}\``), `missing group for ${tool.name}`);
    assert.ok(doc.includes(`\`${tool.effects}\``), `missing effect for ${tool.name}`);
    assert.ok(doc.includes(`\`${tool.approval}\``), `missing approval for ${tool.name}`);
  }
});

await check("facade sections list every op from OPS_MAP", () => {
  const doc = renderToolsDoc();
  for (const tool of MODEL_TOOLS) {
    const ops = (OPS_MAP as Record<string, Record<string, string>>)[tool.name];
    if (!ops) continue;
    for (const op of Object.keys(ops)) {
      assert.ok(doc.includes(`| \`${op}\` |`), `missing op ${op} for ${tool.name}`);
    }
  }
});

await check("old tool names never get their own section", () => {
  const doc = renderToolsDoc();
  const modelNames = new Set(MODEL_TOOLS.map((tool) => tool.name));
  for (const tool of ALL_TOOLS) {
    if (modelNames.has(tool.name)) continue;
    assert.ok(!doc.includes(`## \`${tool.name}\``), `old tool ${tool.name} is still documented as model-facing`);
  }
});

await check("the checked-in docs are current", () => {
  const current = readFileSync(TOOLS_DOC_PATH, "utf8");
  assert.deepEqual(toolsDocStatus(current), { ok: true });
});

await check("--check rejects missing and stale files", () => {
  assert.deepEqual(toolsDocStatus(null), { ok: false, reason: "missing" });
  assert.deepEqual(toolsDocStatus(`${renderToolsDoc()}\nstale line`), { ok: false, reason: "stale" });
});

console.log(`\n${passed} tool-doc checks passed${process.exitCode ? " (with failures)" : ""}\n`);
