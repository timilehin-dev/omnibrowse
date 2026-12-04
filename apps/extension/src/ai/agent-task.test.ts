import { describe, expect, it } from "vitest";
import { createAgentTask, recoverAgentTasks, transitionAgentTask, upsertAgentTask } from "./agent-task";

describe("durable agent task state", () => {
  it("enforces valid task transitions", () => {
    const task = createAgentTask("task-1", "Inspect this page", 42);
    const running = transitionAgentTask(task, "running", "Started");
    const waiting = transitionAgentTask(running, "awaiting-approval", "Approval required", { checkpoint: 1 });
    expect(waiting.status).toBe("awaiting-approval");
    expect(() => transitionAgentTask(waiting, "completed", "Invalid direct completion")).toThrow("Invalid agent task transition");
  });

  it("recovers in-flight and approval-waiting tasks without replay", () => {
    const running = transitionAgentTask(createAgentTask("task-1", "Inspect", 42), "running", "Started");
    const waiting = transitionAgentTask(running, "awaiting-approval", "Waiting");
    const recovered = recoverAgentTasks([running, waiting]);
    expect(recovered.map((item) => item.status)).toEqual(["interrupted", "interrupted"]);
    expect(recovered[0]?.warning).toContain("not be replayed");
  });

  it("keeps terminal records and bounds the task list", () => {
    const task = createAgentTask("task-1", "Inspect", 42);
    const running = transitionAgentTask(task, "running", "Started");
    const done = transitionAgentTask(running, "completed", "Done");
    expect(recoverAgentTasks([done])[0]?.status).toBe("completed");
    expect(upsertAgentTask([task], done)).toHaveLength(1);
  });
});
