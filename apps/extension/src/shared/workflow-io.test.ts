import { describe, expect, it } from "vitest";
import { createWorkflowExport, parseWorkflowExport, type PortableWorkflow } from "./workflow-io";

const workflow: PortableWorkflow = {
  id: "workflow-1",
  name: "Read a page",
  updatedAt: "2026-12-04T10:00:00.000Z",
  steps: [
    { id: "title", action: { kind: "extract", field: "page-title" }, saveAs: "title" },
    { id: "page", action: { kind: "extract", field: "page-text" }, saveAs: "pageText" }
  ]
};

describe("workflow import/export", () => {
  it("creates and parses a versioned export", () => {
    const exported = createWorkflowExport([workflow]);
    expect(exported.format).toBe("omnibrowse-workflows");
    expect(parseWorkflowExport(exported)).toEqual([workflow]);
  });

  it("rejects unknown formats and versions", () => {
    expect(() => parseWorkflowExport({ format: "other", version: 1, workflows: [workflow] })).toThrow("not a supported");
    expect(() => parseWorkflowExport({ format: "omnibrowse-workflows", version: 2, workflows: [workflow] })).toThrow("not a supported");
  });

  it("rejects duplicate workflow IDs", () => {
    expect(() => parseWorkflowExport(createWorkflowExport([workflow, workflow]))).toThrow("Duplicate workflow ID");
  });

  it("rejects malformed or unsafe actions", () => {
    const malformed = { ...workflow, steps: [{ id: "bad", action: { kind: "click" } }] };
    expect(() => parseWorkflowExport(createWorkflowExport([malformed as unknown as PortableWorkflow]))).toThrow("element target");
  });

  it("accepts valid indexed element targets", () => {
    const indexed = { ...workflow, steps: [{ id: "click-index", action: { kind: "click", elementIndex: 2 } }] };
    expect(parseWorkflowExport(createWorkflowExport([indexed as unknown as PortableWorkflow]))[0]?.steps[0]?.action).toEqual({ kind: "click", elementIndex: 2 });
  });

  it("rejects unsupported attribute extraction names", () => {
    const malformed = { ...workflow, steps: [{ id: "bad", action: { kind: "extract", field: "attribute", elementRef: "ob-1", attributeName: "onclick" }, saveAs: "value" }] };
    expect(() => parseWorkflowExport(createWorkflowExport([malformed as unknown as PortableWorkflow]))).toThrow("unsupported attribute name");
  });

  it("rejects empty or oversized imports", () => {
    expect(() => parseWorkflowExport(createWorkflowExport([]))).toThrow("between 1 and 100");
    expect(() => parseWorkflowExport({ format: "omnibrowse-workflows", version: 1, exportedAt: "2026-12-04T10:00:00.000Z", workflows: Array(101).fill(workflow) })).toThrow("between 1 and 100");
  });
});
