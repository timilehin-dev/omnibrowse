import * as esbuild from "esbuild";
import { rm } from "node:fs/promises";

await rm(".tmp", { recursive: true, force: true });

const suites = ["src/test/smoke.ts", "src/test/capabilities.ts", "src/test/resilience.ts", "src/test/provenance.ts", "src/test/diagnostics.ts", "src/test/documents.ts", "src/test/attachments.ts", "src/test/title.ts", "src/test/navigation.ts", "src/test/multitab.ts", "src/test/document-tools.ts", "src/test/triggers.ts", "src/test/markdown.ts", "src/test/dom.ts", "src/test/spine.ts", "src/test/safety.ts", "src/test/hermes.ts", "src/test/skills.ts", "src/test/skills-seed.ts", "src/test/compaction.ts", "src/test/context-engine.ts", "src/test/providers.ts", "src/test/decision.ts", "src/test/mcp.ts", "src/test/sandbox.ts", "src/test/sandbox-runner.ts", "src/test/memory.ts", "src/test/pipeline.ts", "src/test/memory-db.ts", "src/test/store-db.ts", "src/test/forget.ts", "src/test/broker.ts", "src/test/loop.ts", "src/test/run-state.ts", "src/test/planner.ts", "src/test/checkpoint.ts", "src/test/csv.ts", "src/test/fanout.ts", "src/test/report.ts", "src/test/cdp.ts", "src/test/manifest.ts", "src/test/panel.ts", "src/test/list-detail.ts", "src/test/multichat.ts", "src/test/execution.ts", "src/test/evidence.ts", "src/test/drift.ts", "src/test/budget.ts", "src/test/structured.ts", "src/test/watch.ts", "src/test/tool-results.ts", "src/test/snapshot-diff.ts", "src/test/dom-version.ts", "src/test/screenshot-escalation.ts", "src/test/learning.ts", "src/test/injection.ts", "src/test/ops.ts", "src/test/tool-selector.ts", "src/test/handoff.ts", "src/test/record-store.ts", "src/test/finish.ts", "src/test/eval.ts", "src/test/tools-doc.ts", "src/test/text-adapter.ts", "src/test/jobs-ledger.ts"];

for (const suite of suites) {
  const outfile = `.tmp/${suite.split("/").pop()?.replace(".ts", ".mjs")}`;
  await esbuild.build({
    entryPoints: [suite],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    logLevel: "warning"
  });
  await import(`../${outfile}`);
}
