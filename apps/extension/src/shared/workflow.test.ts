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


  it("requires extract steps to save their output to a valid variable", () => {
    expect(() => validateWorkflowSteps([
      { id: "extract", action: { kind: "extract", field: "text", elementRef: "ob-1" } }
    ])).toThrow("must define saveAs");
    expect(() => validateWorkflowSteps([
      { id: "extract", action: { kind: "extract", field: "text", elementRef: "ob-1" }, saveAs: "bad-name" }
    ])).toThrow("invalid saveAs");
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

    expect(summary.status).toBe("failed");
    expect(summary.steps.map((step) => step.status)).toEqual(["failed", "succeeded"]);
  });


  it("stores extracted values and resolves them in later actions", async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ ...result, kind: "extract", extractedValue: "inflation rate" })
      .mockResolvedValueOnce(result);
    const summary = await executeWorkflow([
      { id: "read", action: { kind: "extract", field: "text", elementRef: "ob-2" }, saveAs: "topic" },
      { id: "search", action: { kind: "type", elementRef: "ob-3", value: "{{variables.topic}}" } }
    ], execute);
    expect(execute.mock.calls[1]?.[0]).toMatchObject({ kind: "type", value: "inflation rate" });
    expect(summary.variables).toEqual({ topic: "inflation rate" });
    expect(summary.status).toBe("completed");
  });

  it("runs a complete page extraction and variable reuse sequence", async () => {
    const seenActions: PageAction[] = [];
    const execute = vi.fn(async (action: PageAction): Promise<PageActionResult> => {
      seenActions.push(action);
      if (action.kind === "extract") {
        const extractedValue = action.field === "page-title"
          ? "Example Domain"
          : action.field === "url"
            ? "https://example.com/"
            : action.field === "page-text"
              ? "Example Domain. This domain is for use in illustrative examples."
              : "";
        return { ...result, kind: "extract", extractedValue };
      }
      return { ...result, kind: action.kind };
    });

    const summary = await executeWorkflow([
      { id: "read-title", action: { kind: "extract", field: "page-title" }, saveAs: "pageTitle" },
      { id: "read-url", action: { kind: "extract", field: "url" }, saveAs: "pageUrl" },
      { id: "reuse-url", action: { kind: "wait", condition: "url-contains", value: "{{variables.pageUrl}}" } },
      { id: "read-page", action: { kind: "extract", field: "page-text" }, saveAs: "pageText" }
    ], execute);

    expect(summary.status).toBe("completed");
    expect(summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(seenActions[2]).toMatchObject({
      kind: "wait",
      condition: "url-contains",
      value: "https://example.com/"
    });
    expect(summary.variables).toEqual({
      pageTitle: "Example Domain",
      pageUrl: "https://example.com/",
      pageText: "Example Domain. This domain is for use in illustrative examples."
    });
  });

  it("fails safely when a workflow references an undefined variable", async () => {
    const execute = vi.fn(async () => result);
    const summary = await executeWorkflow([
      { id: "type", action: { kind: "type", elementRef: "ob-3", value: "{{variables.missing}}" } }
    ], execute);
    expect(summary.status).toBe("failed");
    expect(summary.steps[0]?.error).toContain('variable "missing" is not defined');
    expect(execute).not.toHaveBeenCalled();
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
