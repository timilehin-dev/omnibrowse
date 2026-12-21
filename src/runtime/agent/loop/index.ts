// The agent step loop: request a turn, run its calls, commit the step.

import type { AgentDeps } from "../types";
import type { Run, Settings } from "../../../shared/types";
import { runStore } from "../../../lib/db";
import { executeCalls } from "./execute";
import { finishStep } from "./finish";
import { requestTurn } from "./request";
import { seedLoop } from "./seed";

export async function runLoop(
  deps: AgentDeps,
  signal: AbortSignal,
  chatId: string,
  run: Run,
  settings: Settings,
  mode: "native" | "text"
): Promise<void> {
  const state = await seedLoop(deps, signal, chatId, run, settings, mode);

  while (state.step < settings.maxSteps) {
    if (signal.aborted) throw new Error("Cancelled by the user.");
    const step = await requestTurn(state);
    if (!step) return;
    await executeCalls(state, step);
    // A finish call commits the run itself; no nudge, drift check or extra turn.
    if (state.finishReport) break;
    const keepGoing = await finishStep(state, step);
    if (!keepGoing) break;
  }

  if (run.status === "running") {
    run.status = "budget";
    run.endedAt = Date.now();
    run.error = `Stopped after ${settings.maxSteps} steps.`;
    run.report = {
      summary: `Stopped at the ${settings.maxSteps}-step budget before the task finished.`,
      evidence: ["The run reached its step budget; no final finish report was recorded."],
      confidence: "low",
      next_steps: ["Continue from the checkpoint, or raise Max steps in Settings and retry."]
    };
    await runStore.save(run);
    deps.events.onRun(run);
    deps.events.onNotice(
      `Stopped after ${settings.maxSteps} steps. Continue from the checkpoint, or raise Max steps in Settings.`
    );
  }
}
