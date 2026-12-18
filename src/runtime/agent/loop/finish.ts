// Commit a finished step and arm the next step's nudges.

import { parseHeaders } from "../../../lib/providers-text";
import { streamCompletion } from "../../../providers/openai";
import { completeText } from "../../complete";
import { runStore } from "../../../lib/db";
import { saveCheckpoint, CHECKPOINT_VERSION } from "../../checkpoint";
import { nextPending } from "../../planner";
import { summariseRollingSummary, summarizeWire, SUMMARY_SYSTEM_PROMPT, summaryUserPrompt } from "../../compaction";
import { driftUserPrompt, DRIFT_SYSTEM_PROMPT, parseDriftReport, recentDigest } from "../../drift";
import { budgetLine } from "../../budget";
import { estimateCost } from "../../../lib/cost";
import { formatCost } from "../../../lib/cost";
import {
  countersOf,
  incrCounter,
  recentActionsOf,
  recordAction,
  serializeRunState,
  setCounter,
  setNote,
  setPlanNudged,
  setPlanRef,
  setSummary,
  summaryOf
} from "../run-state";
import type { LoopState, StepData } from "./state";

const PROGRESS_EVERY = 6;
const DRIFT_STOP_AFTER = 2;

export async function finishStep(state: LoopState, step: StepData): Promise<boolean> {
  const { run, settings, signal, chatId } = state;
  const { storedText, calls, partsToRun, planBlockText, chatPlan } = step;

  const wire = state.mode === "text"
    ? [
        { role: "assistant" as const, content: storedText || null },
        ...calls.map((call) => {
          const part = partsToRun.find((p) => p.callId === call.id);
          const content = part?.outcome ? part.outcome.content ?? part.outcome.summary : "No result recorded.";
          return { role: "user" as const, content: `TOOL RESULT ${call.name} (${part?.status ?? "ok"}):\n${content}` };
        })
      ]
    : [
        {
          role: "assistant" as const,
          content: storedText || null,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: "function" as const,
            function: { name: call.name, arguments: JSON.stringify(call.args) }
          }))
        },
        ...calls.map((call) => {
          const part = partsToRun.find((p) => p.callId === call.id);
          const content = part?.outcome ? part.outcome.content ?? part.outcome.summary : "No result recorded.";
          return { role: "tool" as const, tool_call_id: call.id, content };
        })
      ];
  state.context.commit(wire);

  state.runState = recordAction(state.runState, {
    step: state.step,
    at: Date.now(),
    text: storedText,
    tools: calls.map((call) => call.name),
    outcome: calls[0] ? (partsToRun.find((p) => p.callId === calls[0].id)?.outcome?.summary ?? "") : ""
  });

  const planItemId = chatPlan ? nextPending(chatPlan)?.id ?? null : null;
  state.runState = setPlanRef(state.runState, { chatId, itemId: planItemId });

  await saveCheckpoint({
    version: CHECKPOINT_VERSION,
    runId: run.id,
    chatId,
    goal: run.goal,
    step: state.step,
    planItemId,
    lastOutcome: step.lastOutcome,
    promptTokens: run.promptTokens,
    completionTokens: run.completionTokens,
    toolCalls: run.toolCalls,
    transcriptOffset: state.transcriptOffset,
    state: serializeRunState(state.runState),
    updatedAt: 0
  }).catch(() => {});

  if (state.context.overBudget()) {
    state.context.pruneResults();
  }
  if (state.context.overBudget()) {
    const plan = state.context.planEviction();
    if (plan) {
      const result = await summarizeWire(plan.messages, async (digest) => {
        return completeText(
          settings,
          [
            { role: "system", content: SUMMARY_SYSTEM_PROMPT },
            { role: "user", content: summaryUserPrompt(digest) }
          ],
          settings.routing?.compaction || settings.model,
          400,
          30_000
        );
      }).catch(() => ({ ok: false as const, reason: "provider-error" as const }));

      if (result.ok) {
        const previous = summaryOf(state.runState);
        const merged: string = previous ? `${previous}\n\n${result.summary}` : result.summary;
        if (merged.length > 3_600) {
          const condensed = await summariseRollingSummary(merged, async (digest) => {
            return completeText(
              settings,
              [
                { role: "system", content: SUMMARY_SYSTEM_PROMPT },
                { role: "user", content: digest }
              ],
              settings.routing?.compaction || settings.model,
              400,
              30_000
            );
          });
          state.runState = setSummary(state.runState, condensed ?? merged);
        } else {
          state.runState = setSummary(state.runState, merged);
        }
        state.context.evict(plan.evict);
      }
    }
  }

  state.runState = incrCounter(state.runState, "stepsSinceProgress");
  if (
    countersOf(state.runState).stepsSinceProgress >= PROGRESS_EVERY &&
    settings.progressNudge !== false &&
    state.step < settings.maxSteps - 1
  ) {
    state.runState = setCounter(state.runState, "stepsSinceProgress", 0);
    state.runState = setNote(
      state.runState,
      "progress",
      "Progress check: in one or two lines, restate the user's goal, what you have done so far, and what remains. If you are off track, re-plan now; otherwise continue."
    );
  }

  if (
    settings.planNudge !== false &&
    !countersOf(state.runState).planNudged &&
    !step.hasPlan &&
    run.toolCalls >= 3 &&
    state.step < settings.maxSteps - 1
  ) {
    state.runState = setNote(
      state.runState,
      "plan",
      "This run has taken several steps but has no sub-goal plan. If the task has more than a few distinct steps, write one now with the plan tool: a one-line goal and 3-7 concrete sub-goals in order, then tick each as you finish it. It keeps you on track and is where a resumed run picks up."
    );
  }

  state.runState = incrCounter(state.runState, "stepsSinceDrift");
  {
    const remainingSteps = settings.maxSteps - state.step;
    const spentNow = estimateCost(settings, run.promptTokens, run.completionTokens);
    const remainingTokens = Math.max(0, state.contextBudget - state.context.totalTokens());
    state.runState = setNote(
      state.runState,
      "budget",
      budgetLine({ settings, remainingSteps, spent: spentNow, maxSteps: settings.maxSteps, remainingTokens }).line
    );
  }

  if (
    countersOf(state.runState).stepsSinceDrift >= state.driftEvery &&
    state.step < settings.maxSteps - 1 &&
    recentActionsOf(state.runState).length > 0
  ) {
    state.runState = setCounter(state.runState, "stepsSinceDrift", 0);
    const driftModel = settings.routing?.drift || settings.routing?.extraction || settings.model;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    let report = null;
    try {
      const verdict = await streamCompletion({
        config: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: driftModel,
          temperature: 0,
          maxTokens: 160,
          headers: parseHeaders(settings.extraHeaders)
        },
        messages: [
          { role: "system", content: DRIFT_SYSTEM_PROMPT },
          {
            role: "user",
            content: driftUserPrompt({
              goal: run.goal,
              plan: planBlockText,
              recent: recentDigest(recentActionsOf(state.runState)),
              stepsSoFar: state.step
            })
          }
        ],
        signal: controller.signal
      });
      report = parseDriftReport(verdict.text);
    } catch {
      report = null;
    } finally {
      window.clearTimeout(timer);
    }

    if (report === null) return true;

    if (report.status === "drifting") {
      state.runState = incrCounter(state.runState, "driftStreak");
      if (countersOf(state.runState).driftStreak >= DRIFT_STOP_AFTER) {
        run.status = "drift";
        run.endedAt = Date.now();
        run.error = `Stopped after repeated goal drift (${report.reason}).`;
        await runStore.save(run);
        state.deps.events.onRun(run);
        state.deps.events.onNotice(
          `Stopped: the run has drifted from its goal twice in a row (${report.reason}). Tell me how to proceed, or re-send it against the original goal.`
        );
        return false;
      }
      state.runState = setNote(
        state.runState,
        "drift",
        `Drift check: ${report.reason}. Re-plan against the original goal now - tick or obsolete the sub-goal plan and continue from the next pending item.`
      );
      state.runState = setPlanNudged(state.runState, false);
    } else {
      state.runState = setCounter(state.runState, "driftStreak", 0);
      state.runState = setNote(
        state.runState,
        "drift",
        `Drift check: ${report.status === "on-track" ? "still on the goal." : "goal unclear - restate it before continuing."} ${report.reason}`
      );
    }
  }
  return true;
}
