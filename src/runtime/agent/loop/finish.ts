// Commit a finished step and arm the next step's nudges.

import { parseHeaders } from "../../../lib/providers-text";
import { streamCompletion } from "../../../providers/openai";
import { runStore } from "../../../lib/db";
import { saveCheckpoint } from "../../checkpoint";
import { nextPending } from "../../planner";
import { summariseRollingSummary, summarizeWire, SUMMARY_SYSTEM_PROMPT, summaryUserPrompt } from "../../compaction";
import { driftUserPrompt, DRIFT_SYSTEM_PROMPT, parseDriftReport, recentDigest } from "../../drift";
import { budgetLine } from "../../budget";
import { estimateCost } from "../../../lib/cost";
import { formatCost } from "../../../lib/cost";
import type { LoopState, StepData } from "./state";

const PROGRESS_EVERY = 6;
const DRIFT_STOP_AFTER = 2;

export async function finishStep(state: LoopState, step: StepData): Promise<boolean> {
  const { run, settings, signal, chatId } = state;
  const { draft, storedText, calls, partsToRun, planBlockText, chatPlan } = step;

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

  state.driftTurns.push({
    text: storedText,
    tools: calls.map((call) => call.name),
    outcome: calls[0] ? (partsToRun.find((p) => p.callId === calls[0].id)?.outcome?.summary ?? "") : ""
  });
  if (state.driftTurns.length > 12) state.driftTurns.splice(0, state.driftTurns.length - 12);

  await saveCheckpoint({
    runId: run.id,
    chatId,
    goal: run.goal,
    step: state.step,
    planItemId: chatPlan ? nextPending(chatPlan)?.id ?? null : null,
    lastOutcome: step.lastOutcome,
    promptTokens: run.promptTokens,
    completionTokens: run.completionTokens,
    toolCalls: run.toolCalls,
    transcriptOffset: state.transcriptOffset,
    updatedAt: 0
  }).catch(() => {});

  if (state.context.overBudget()) {
    state.context.pruneResults();
  }
  if (state.context.overBudget()) {
    const plan = state.context.planEviction();
    if (plan) {
      const result = await summarizeWire(plan.messages, async (digest) => {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 30_000);
        try {
          const turn = await streamCompletion({
            config: {
              baseUrl: settings.baseUrl,
              apiKey: settings.apiKey,
              model: settings.routing?.compaction || settings.model,
              temperature: 0,
              maxTokens: 400,
              headers: parseHeaders(settings.extraHeaders)
            },
            messages: [
              { role: "system", content: SUMMARY_SYSTEM_PROMPT },
              { role: "user", content: summaryUserPrompt(digest) }
            ],
            signal: controller.signal
          });
          return turn.text;
        } finally {
          window.clearTimeout(timer);
        }
      }).catch(() => ({ ok: false as const, reason: "provider-error" as const }));

      if (result.ok) {
        const merged: string = state.summary ? `${state.summary}\n\n${result.summary}` : result.summary;
        if (merged.length > 3_600) {
          const condensed = await summariseRollingSummary(merged, async (digest) => {
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 30_000);
            try {
              const turn = await streamCompletion({
                config: {
                  baseUrl: settings.baseUrl,
                  apiKey: settings.apiKey,
                  model: settings.routing?.compaction || settings.model,
                  temperature: 0,
                  maxTokens: 400,
                  headers: parseHeaders(settings.extraHeaders)
                },
                messages: [
                  { role: "system", content: SUMMARY_SYSTEM_PROMPT },
                  { role: "user", content: digest }
                ],
                signal: controller.signal
              });
              return turn.text;
            } finally {
              window.clearTimeout(timer);
            }
          });
          state.summary = condensed ?? merged;
        } else {
          state.summary = merged;
        }
        state.context.evict(plan.evict);
      }
    }
  }

  state.stepsSinceProgress += 1;
  if (state.stepsSinceProgress >= PROGRESS_EVERY && settings.progressNudge !== false && state.step < settings.maxSteps - 1) {
    state.stepsSinceProgress = 0;
    state.progressNote =
      "Progress check: in one or two lines, restate the user's goal, what you have done so far, and what remains. If you are off track, re-plan now; otherwise continue.";
  }

  if (
    settings.planNudge !== false &&
    !state.planNudged &&
    !step.hasPlan &&
    run.toolCalls >= 3 &&
    state.step < settings.maxSteps - 1
  ) {
    state.planNote =
      "This run has taken several steps but has no sub-goal plan. If the task has more than a few distinct steps, write one now with the plan tool: a one-line goal and 3-7 concrete sub-goals in order, then tick each as you finish it. It keeps you on track and is where a resumed run picks up.";
  }

  state.stepsSinceDrift += 1;
  {
    const remainingSteps = settings.maxSteps - state.step;
    const spentNow = estimateCost(settings, run.promptTokens, run.completionTokens);
    const remainingTokens = Math.max(0, state.contextBudget - state.context.totalTokens());
    state.budgetNote = budgetLine({ settings, remainingSteps, spent: spentNow, maxSteps: settings.maxSteps, remainingTokens }).line;
  }

  if (state.stepsSinceDrift >= state.driftEvery && state.step < settings.maxSteps - 1 && state.driftTurns.length > 0) {
    state.stepsSinceDrift = 0;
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
              recent: recentDigest(state.driftTurns),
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
      state.driftStreak += 1;
      if (state.driftStreak >= DRIFT_STOP_AFTER) {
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
      state.driftNote =
        `Drift check: ${report.reason}. Re-plan against the original goal now - tick or obsolete the sub-goal plan and continue from the next pending item.`;
      state.planNudged = false;
    } else {
      state.driftStreak = 0;
      state.driftNote = `Drift check: ${report.status === "on-track" ? "still on the goal." : "goal unclear - restate it before continuing."} ${report.reason}`;
    }
  }
  return true;
}
