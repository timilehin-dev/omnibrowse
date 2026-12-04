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
};

export type WorkflowActionExecutor = (action: PageAction) => Promise<PageActionResult>;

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
    const supportedActions = ["click", "type", "select", "press", "wait", "scroll"];
    if (!step.action || typeof step.action !== "object" || !supportedActions.includes(step.action.kind)) {
      throw new Error(`Workflow step ${step.id} has no valid action.`);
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

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (signal?.aborted) {
      results.push(...steps.slice(index).map((remaining) => ({ stepId: remaining.id, status: "skipped" as const })));
      return { status: "cancelled", steps: results };
    }

    try {
      const result = await executeAction(step.action);
      results.push({ stepId: step.id, status: "succeeded", result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The workflow step failed.";
      results.push({ stepId: step.id, status: "failed", error: message });
      hadFailure = true;
      if (!step.continueOnError) {
        results.push(...steps.slice(index + 1).map((remaining) => ({ stepId: remaining.id, status: "skipped" as const })));
        return { status: "failed", steps: results };
      }
    }
  }

  return { status: hadFailure ? "failed" : "completed", steps: results };
}
