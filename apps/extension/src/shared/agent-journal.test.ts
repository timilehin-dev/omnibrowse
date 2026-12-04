import { describe, expect, it } from "vitest";
import { appendAgentJournalEvent, appendAgentPlan, createAgentJournal, finishAgentJournal, recoverInterruptedAgentRuns } from "./agent-journal";

describe("durable agent journal", () => {
  it("records a run and appends bounded events without storing action payloads", () => {
    const run = createAgentJournal("run-1", "Inspect this page", 12, "2026-12-04T10:00:00.000Z");
    const next = appendAgentJournalEvent(run, { phase: "page-step", status: "running", label: "Extract page title", tabId: 12, stepId: "step-1" }, "2026-12-04T10:00:01.000Z");
    expect(next.status).toBe("running");
    expect(next.events[1]?.stepId).toBe("step-1");
    expect(JSON.stringify(next)).not.toContain("apiKey");
  });

  it("stores a redacted plan outline without action values", () => {
    const run = createAgentJournal("run-2", "Search a page", 15);
    const planned = appendAgentPlan(run, {
      round: 1,
      steps: [{ id: "search", kind: "type", targetRef: "ob-2" }, { id: "read", kind: "extract", field: "page-title", saveAs: "title" }, { id: "wait", kind: "wait", details: { condition: "text-present", timeoutMs: 5000 } }],
      browserOperations: [{ kind: "navigate-tab", tabId: 15 }]
    });
    expect(planned.plans[0]?.steps[0]).toEqual({ id: "search", kind: "type", targetRef: "ob-2" });
    expect(planned.plans[0]?.steps[2]?.details).toEqual({ condition: "text-present", timeoutMs: 5000 });
    expect(JSON.stringify(planned)).not.toContain("typed secret value");
  });
  it("marks unfinished runs interrupted and never suggests replay", () => {
    const run = createAgentJournal("run-1", "Open a page", 12);
    const recovered = recoverInterruptedAgentRuns([run], "2026-12-04T10:01:00.000Z")[0]!;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.warning).toContain("will not replay");
    expect(recovered.events.at(-1)?.status).toBe("uncertain");
  });

  it("leaves completed records unchanged during recovery", () => {
    const run = finishAgentJournal(createAgentJournal("run-1", "Read a title", 12), "completed", "Finished");
    expect(recoverInterruptedAgentRuns([run])[0]?.status).toBe("completed");
  });
});
