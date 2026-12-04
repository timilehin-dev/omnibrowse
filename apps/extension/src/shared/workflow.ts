import type { PageAction, PageActionResult, WorkflowStep } from "./messages";

export type WorkflowStepStatus = "succeeded" | "failed" | "skipped";

export type WorkflowStepResult = {
  stepId: string;
  status: WorkflowStepStatus;
  result?: PageActionResult;
  error?: string;
};

export type WorkflowExecutionSummary = {
  status: "completed" | "failed" | "cancelled";
  steps: WorkflowStepResult[];
  variables: Record<string, string | number | boolean | null>;
};

export type WorkflowActionExecutor = (action: PageAction) => Promise<PageActionResult>;

function resolveVariables(action: PageAction, variables: Record<string, string | number | boolean | null>): PageAction {
  const copy = { ...action } as PageAction;
  for (const key of ["value", "key"] as const) {
    if (!(key in copy)) continue;
    const raw = (copy as unknown as Record<string, unknown>)[key];
    if (typeof raw !== "string") continue;
    const resolved = raw.replace(/{{\\s*variables\\.([A-Za-z_][A-Za-z0-9_]*)\\s*}}/g, (_match, name: string) => {
      if (!(name in variables)) throw new Error(`Workflow variable "${name}" is not defined.`);
      const value = variables[name];
      return value === null ? "" : String(value);
    });
    if (/{{\\s*variables\\./.test(resolved)) throw new Error("A workflow variable reference is malformed or unresolved.");
    (copy as unknown as Record<string, unknown>)[key] = resolved;
  }
  return copy;
}

export function validateWorkflowSteps(steps: unknown): asserts steps is WorkflowStep[] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("A workflow must contain at least one step.");
  }
  if (steps.length > 25) {
    throw new Error("A workflow cannot contain more than 25 steps.");
  }

  const ids = new Set<string>();
  for (const step of steps) {
    if (!step || typeof step !== "object" || typeof step.id !== "string" || !step.id.trim()) {
      throw new Error("Every workflow step must have a non-empty id.");
    }
    if (ids.has(step.id)) throw new Error(`Duplicate workflow step id: ${step.id}`);
    ids.add(step.id);
    const supportedActions = ["click", "type", "select", "press", "wait", "scroll", "extract"];
    if (!step.action || typeof step.action !== "object" || !supportedActions.includes(step.action.kind)) {
      throw new Error(`Workflow step ${step.id} has no valid action.`);
    }
    if (step.saveAs !== undefined && (typeof step.saveAs !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(step.saveAs))) {
      throw new Error(`Workflow step ${step.id} has an invalid saveAs variable name.`);
    }
    if (step.action.kind === "extract" && step.saveAs === undefined) {
      throw new Error(`Extract step ${step.id} must define saveAs.`);
    }
    if (step.action.kind !== "extract" && step.saveAs !== undefined) {
      throw new Error(`Only extract steps can define saveAs (step ${step.id}).`);
    }
    if (step.continueOnError !== undefined && typeof step.continueOnError !== "boolean") {
      throw new Error(`Workflow step ${step.id} has an invalid continueOnError setting.`);
    }
  }
}

export async function executeWorkflow(
  steps: WorkflowStep[],
  executeAction: WorkflowActionExecutor,
  signal?: AbortSignal
): Promise<WorkflowExecutionSummary> {
  validateWorkflowSteps(steps);
  const results: WorkflowStepResult[] = [];
  let hadFailure = false;
  const variables: Record<string, string | number | boolean | null> = {};

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (signal?.aborted) {
      results.push(...steps.slice(index).map((remaining) => ({ stepId: remaining.id, status: "skipped" as const })));
      return { status: "cancelled", steps: results, variables: { ...variables } };
    }

    try {
      const action = resolveVariables(step.action, variables);
      const result = await executeAction(action);
      if (step.saveAs) variables[step.saveAs] = result.extractedValue ?? null;
      results.push({ stepId: step.id, status: "succeeded", result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The workflow step failed.";
      results.push({ stepId: step.id, status: "failed", error: message });
      hadFailure = true;
      if (!step.continueOnError) {
        results.push(...steps.slice(index + 1).map((remaining) => ({ stepId: remaining.id, status: "skipped" as const })));
        return { status: "failed", steps: results, variables: { ...variables } };
      }
    }
  }

  return { status: hadFailure ? "failed" : "completed", steps: results, variables: { ...variables } };
}
