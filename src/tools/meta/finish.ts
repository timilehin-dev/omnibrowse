import type { ToolDefinition } from "../defs";
import { tool, toolFail, toolOk } from "../defs";
import { parseFinishReport, renderFinishReport } from "../../runtime/finish-report";

export const TOOLS: ToolDefinition[] = [
  tool(
    "system",
    "finish",
    "Finish the run with a structured report. Call this only after verifying the intended end state — not because a tool returned ok. Evidence must name the observations, tool results or artifact ids that prove the result; confidence reflects how well you verified it (high only when you directly observed the final state). next_steps and artifacts are optional.",
    "read",
    "never",
    {
      summary: {
        type: "string",
        description: "What was accomplished, in one or two sentences, for the user."
      },
      evidence: {
        type: "array",
        description:
          "At least one observed fact that proves the result, e.g. 'page_snapshot after save showed the order confirmation #1234' or 'artifact 9f2c contains the exported CSV'.",
        items: { type: "string", description: "One observation or artifact reference." }
      },
      confidence: {
        type: "string",
        enum: ["high", "medium", "low"],
        description:
          "high: the final state was directly observed; medium: the result is well-supported but not read back; low: the task is partly done or unverified."
      },
      next_steps: {
        type: "array",
        description: "Optional follow-ups the user may want, in order.",
        items: { type: "string", description: "One follow-up." }
      },
      artifacts: {
        type: "array",
        description: "Optional artifact ids or names the answer relies on.",
        items: { type: "string", description: "Artifact id or filename." }
      }
    },
    ["summary", "evidence", "confidence"],
    async (args) => {
      const parsed = parseFinishReport(args);
      if (!parsed.ok) {
        return toolFail(
          "invalid finish report",
          parsed.error,
          `${parsed.error} Re-issue finish with a summary, at least one observed evidence entry, and a confidence of high, medium or low.`
        );
      }
      return toolOk("finish recorded", renderFinishReport(parsed.report), parsed.report);
    }
  )
];
