import { describe, expect, it, vi } from "vitest";
import { executeWorkflow, validateWorkflowSteps } from "./workflow";
import type { PageAction, PageActionResult, WorkflowStep } from "./messages";

const click: PageAction = { kind: "click", elementRef: "ob-1" };
const result: PageActionResult = {
  kind: "click",
  targetRef: "ob-1",
  dispatched: true,
  verified: false,
  verification: "Click dispatched.",
  urlAfter: "https://example.com"
};

describe("validateWorkflowSteps", () => {
  it("rejects empty workflows", () => {
    expect(() => validateWorkflowSteps([])).toThrow("at least one step");
  });

  it("rejects workflows above the step limit", () => {
    const steps = Array.from({ length: 26 }, (_, index) => ({ id: String(index), action: click }));
    expect(() => validateWorkflowSteps(steps)).toThrow("25 steps");
  });

  it("rejects duplicate step ids", () => {
    expect(() => validateWorkflowSteps([
      { id: "same", action: click },
      { id: "same", action: click }
    ])).toThrow("Duplicate workflow step id");
  });
});

describe("executeWorkflow", () => {
  it("executes steps sequentially and records results", async () => {
    const order: string[] = [];
    const execute = vi.fn(async (action: PageAction) => {
      order.push(action.kind);
      return result;
    });
    const steps: WorkflowStep[] = [
      { id: "first", action: click },
      { id: "second", action: click }
    ];

    const summary = await executeWorkflow(steps, execute);
    expect(order).toEqual(["click", "click"]);
    expect(summary.status).toBe("completed");
    expect(summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("stops after a failed step and marks remaining steps skipped", async () => {
    const execute = vi.fn()
      .mockRejectedValueOnce(new Error("Element disappeared"))
      .mockResolvedValue(result);
    const summary = await executeWorkflow([
      { id: "first", action: click },
      { id: "second", action: click }
    ], execute);

    expect(summary.status).toBe("failed");
    expect(summary.steps.map((step) => step.status)).toEqual(["failed", "skipped"]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("continues only when continueOnError is enabled", async () => {
    const execute = vi.fn()
      .mockRejectedValueOnce(new Error("Temporary failure"))
      .mockResolvedValue(result);
    const summary = await executeWorkflow([
      { id: "first", action: click, continueOnError: true },
      { id: "second", action: click }
    ], execute);

    expect(summary.status).toBe("completed");
    expect(summary.steps.map((step) => step.status)).toEqual(["failed", "succeeded"]);
  });

  it("honours cancellation between steps", async () => {
    const controller = new AbortController();
    const execute = vi.fn(async () => {
      controller.abort();
      return result;
    });
    const summary = await executeWorkflow([
      { id: "first", action: click },
      { id: "second", action: click }
    ], execute, controller.signal);

    expect(summary.status).toBe("cancelled");
    expect(summary.steps.map((step) => step.status)).toEqual(["succeeded", "skipped"]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
