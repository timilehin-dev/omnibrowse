import type { WorkflowStep } from "./messages";
import { validateWorkflowSteps } from "./workflow";

export type PortableWorkflow = {
  id: string;
  name: string;
  steps: WorkflowStep[];
  updatedAt: string;
};

export type WorkflowExport = {
  format: "omnibrowse-workflows";
  version: 1;
  exportedAt: string;
  workflows: PortableWorkflow[];
};

const MAX_WORKFLOWS = 100;
const MAX_NAME_LENGTH = 120;
const MAX_ID_LENGTH = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateAction(step: WorkflowStep): void {
  const action = step.action as unknown as Record<string, unknown>;
  const validateTarget = (required: boolean) => {
    const hasRef = action.elementRef !== undefined;
    const hasIndex = action.elementIndex !== undefined;
    if (hasRef && (typeof action.elementRef !== "string" || !action.elementRef.trim())) throw new Error(`Step ${step.id}: elementRef must be a non-empty string.`);
    if (hasIndex && (typeof action.elementIndex !== "number" || !Number.isInteger(action.elementIndex) || action.elementIndex < 0)) throw new Error(`Step ${step.id}: elementIndex must be a non-negative integer.`);
    if ((hasRef && hasIndex) || (required && !hasRef && !hasIndex)) throw new Error(`Step ${step.id}: provide exactly one valid element target.`);
  };
  validateTarget(false);
  const stringField = (key: string, required = false) => {
    const value = action[key];
    if (required && (typeof value !== "string" || !value.trim())) throw new Error(`Step ${step.id}: ${key} must be a non-empty string.`);
    if (value !== undefined && typeof value !== "string") throw new Error(`Step ${step.id}: ${key} must be a string.`);
  };
  if ("value" in action) stringField("value", action.kind === "type" || action.kind === "select");
  if (action.kind === "extract") {
    if (!["page-text", "page-title", "url", "text", "value", "href", "attribute"].includes(String(action.field))) throw new Error(`Step ${step.id}: unsupported extraction field.`);
    if (["text", "value", "href", "attribute"].includes(String(action.field))) validateTarget(true);
    if (action.field === "attribute") {
      stringField("attributeName", true);
      if (!/^(aria-[a-z-]+|data-[a-z0-9-]+|title|alt|name|placeholder|role|value)$/.test(String(action.attributeName))) throw new Error(`Step ${step.id}: unsupported attribute name.`);
    }
  } else if (action.kind === "wait") {
    if (!["element-visible", "element-hidden", "text-present", "url-contains"].includes(String(action.condition))) throw new Error(`Step ${step.id}: unsupported wait condition.`);
    if (["element-visible", "element-hidden"].includes(String(action.condition))) stringField("elementRef", true);
    if (["text-present", "url-contains"].includes(String(action.condition))) stringField("value", true);
    if (action.timeoutMs !== undefined && (typeof action.timeoutMs !== "number" || !Number.isFinite(action.timeoutMs) || action.timeoutMs < 100 || action.timeoutMs > 10000)) throw new Error(`Step ${step.id}: invalid wait timeout.`);
  } else if (action.kind === "scroll") {
    if (!["up", "down"].includes(String(action.direction))) throw new Error(`Step ${step.id}: invalid scroll direction.`);
    if (action.amount !== undefined && (typeof action.amount !== "number" || !Number.isFinite(action.amount) || action.amount < 0 || action.amount > 10000)) throw new Error(`Step ${step.id}: invalid scroll amount.`);
  } else if (action.kind === "press") {
    stringField("key", true);
    for (const key of ["ctrlKey", "altKey", "shiftKey", "metaKey"]) if (action[key] !== undefined && typeof action[key] !== "boolean") throw new Error(`Step ${step.id}: invalid ${key} modifier.`);
  } else if (action.kind === "click") {
    validateTarget(true);
  } else if (action.kind === "type" || action.kind === "select") {
    validateTarget(true);
    stringField("value", true);
    if (action.kind === "type" && action.clearFirst !== undefined && typeof action.clearFirst !== "boolean") throw new Error(`Step ${step.id}: invalid clearFirst setting.`);
  }
}

export function createWorkflowExport(workflows: PortableWorkflow[]): WorkflowExport {
  return {
    format: "omnibrowse-workflows",
    version: 1,
    exportedAt: new Date().toISOString(),
    workflows
  };
}

export function parseWorkflowExport(input: unknown): PortableWorkflow[] {
  if (!isRecord(input) || input.format !== "omnibrowse-workflows" || input.version !== 1 || !Array.isArray(input.workflows) || typeof input.exportedAt !== "string" || Number.isNaN(Date.parse(input.exportedAt))) {
    throw new Error("This is not a supported OmniBrowse workflow export (expected format version 1).");
  }
  if (input.workflows.length === 0 || input.workflows.length > MAX_WORKFLOWS) throw new Error(`An import must contain between 1 and ${MAX_WORKFLOWS} workflows.`);
  const ids = new Set<string>();
  return input.workflows.map((item, index) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim() || item.id.length > MAX_ID_LENGTH) throw new Error(`Workflow ${index + 1} has an invalid ID.`);
    if (ids.has(item.id)) throw new Error(`Duplicate workflow ID: ${item.id}`);
    ids.add(item.id);
    if (typeof item.name !== "string" || !item.name.trim() || item.name.length > MAX_NAME_LENGTH) throw new Error(`Workflow ${index + 1} has an invalid name.`);
    if (typeof item.updatedAt !== "string" || Number.isNaN(Date.parse(item.updatedAt))) throw new Error(`Workflow "${item.name}" has an invalid updatedAt date.`);
    validateWorkflowSteps(item.steps);
    for (const step of item.steps) {
      if (step.label !== undefined && (typeof step.label !== "string" || step.label.length > 200)) throw new Error(`Workflow "${item.name}" contains an invalid step label.`);
      validateAction(step);
    }
    return { id: item.id, name: item.name.trim(), steps: item.steps, updatedAt: item.updatedAt };
  });
}
