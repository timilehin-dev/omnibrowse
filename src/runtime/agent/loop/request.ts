// One model turn: build the wire, stream it, parse the reply and commit it.

import type { Message, Part, TabInfo, ToolPart } from "../../../shared/types";
import { chatStore, runStore } from "../../../lib/db";
import { estimateTokens } from "../../../lib/text";
import { parseHeaders } from "../../../lib/providers-text";
import { describeError } from "../../../shared/protocol";
import { ProviderError, streamCompletion, type OpenAIMessage } from "../../../providers/openai";
import { streamWithFallback } from "../../../providers/fallback";
import { decideTextFallback, loadTextProtocolInstructions, parseTextTurn } from "../../../providers/text-adapter";
import { toOpenAITools } from "../../../tools/registry";
import { buildFreshContext, ephemeralNoteLines } from "../../prompt";
import { planBlock, loadPlan, nextPending } from "../../planner";
import { memoryContext } from "../../memory/store";
import { skillIndex } from "../../skills/store";
import { hostOf } from "../../../lib/url";
import { estimateCost, formatCost, spendCap } from "../../../lib/cost";
import { auditAnswer, evidenceBlock } from "../../evidence";
import { summaryMessage } from "../../compaction";
import { clearNote, consumeNote, consumeVision, artifactIdsOf, noteOf, pendingVisionOf, setNote, setPlanRef, summaryOf } from "../run-state";
import { fallbackFinishReport } from "../../finish-report";
import { looksUnfinishedProse } from "./prose";
import { TOOL_SUPPORT_CACHE, newId, toolParts } from "../helpers";
import type { LoopState, StepData } from "./state";

async function activeTab(state: LoopState): Promise<TabInfo | null> {
  try {
    const info = await state.deps.rpc<Record<string, unknown>>("page.info", {});
    return {
      id: Number(info.tabId ?? -1),
      windowId: Number(info.windowId ?? -1),
      title: String(info.title ?? ""),
      url: String(info.url ?? ""),
      active: Boolean(info.active),
      pinned: false,
      status: String(info.status ?? ""),
      audible: false,
      discarded: false,
      index: 0
    };
  } catch {
    return null;
  }
}

export async function requestTurn(state: LoopState): Promise<StepData | null> {
  const { run, settings, signal, chatId } = state;
  state.step += 1;
  run.steps = state.step;
  state.deps.events.onStatus("thinking");

  const cap = spendCap(settings);
  if (cap > 0) {
    const spent = estimateCost(settings, run.promptTokens, run.completionTokens);
    if (spent >= cap) {
      run.status = "over-budget";
      run.endedAt = Date.now();
      run.error = `Stopped at the spend cap (${formatCost(spent)} of ${formatCost(cap)}).`;
      await runStore.save(run);
      state.deps.events.onRun(run);
      state.deps.events.onNotice(
        `Stopped: the run reached its ${formatCost(cap)} spend cap (${formatCost(spent)} so far). Raise maxSpendPerRun in Settings to let it continue.`
      );
      return null;
    }
  }

  const tab = await activeTab(state);
  const [memoryBlock, skillBlock, chatPlan] = await Promise.all([
    memoryContext(run.goal, tab ? hostOf(tab.url) : "", 4000).catch(() => ""),
    skillIndex(run.goal, 6, [...state.mounted]).catch(() => ""),
    loadPlan(chatId).catch(() => null)
  ]);
  const planBlockText = planBlock(chatPlan);
  const hasPlan = chatPlan !== null && chatPlan.items.length > 0;
  state.runState = setPlanRef(state.runState, {
    chatId,
    itemId: chatPlan ? nextPending(chatPlan)?.id ?? null : null,
    goal: chatPlan?.goal ?? ""
  });

  const makeMessages = (): OpenAIMessage[] => {
    const stable = state.buildStableHead();
    const fresh = buildFreshContext({
      activeTab: tab,
      memory: memoryBlock,
      skills: skillBlock,
      plan: planBlockText
    });

    const out: OpenAIMessage[] = [
      { role: "system", content: stable },
      { role: "system", content: fresh }
    ];
    const summary = summaryOf(state.runState);
    if (summary) {
      out.push({ role: "system", content: summaryMessage(summary) });
    } else if (state.trimmed.trimmed) {
      out.push({
        role: "system",
        content: "Earlier turns were trimmed to fit the context window. Rely on the page itself for current state."
      });
    }
    out.push(...state.context.messages());
    const nudge = noteOf(state.runState, "nudge");
    if (nudge) {
      out.push({ role: "system", content: nudge });
      state.runState = consumeNote(state.runState, "nudge");
    }
    const progress = noteOf(state.runState, "progress");
    if (progress) {
      out.push({ role: "system", content: progress });
      state.runState = consumeNote(state.runState, "progress");
    }
    const planNote = noteOf(state.runState, "plan");
    if (planNote) {
      out.push({ role: "system", content: planNote });
      state.runState = consumeNote(state.runState, "plan");
    }
    const driftNote = noteOf(state.runState, "drift");
    const budgetNote = noteOf(state.runState, "budget");
    out.push(...ephemeralNoteLines({ evidence: evidenceBlock(run.id), drift: driftNote, budget: budgetNote }));
    if (driftNote) {
      state.runState = consumeNote(state.runState, "drift");
    }
    if (budgetNote) {
      state.runState = consumeNote(state.runState, "budget");
    }
    const vision = pendingVisionOf(state.runState);
    if (vision) {
      out.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `Image attached from the tool result — you can see it. Use it to reason about visuals the text snapshot cannot capture (charts, layout, images, captchas, scanned PDF pages). ${vision.costNote}`
          },
          { type: "image_url", image_url: { url: vision.url, detail: vision.detail } }
        ]
      });
      state.runState = consumeVision(state.runState);
    }
    return out;
  };

  const draft: Message = {
    id: newId(),
    chatId,
    seq: await chatStore.nextSeq(chatId),
    role: "assistant",
    parts: [{ type: "text", text: "" }],
    createdAt: Date.now(),
    runId: run.id,
    model: settings.model
  };
  state.deps.events.onDraft(draft);

  let buffer = "";
  let turn: Awaited<ReturnType<typeof streamWithFallback>> | null = null;
  let lastError: unknown = null;
  let messages = makeMessages();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      turn = await streamWithFallback({
        configs: [
          {
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.model,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            headers: parseHeaders(settings.extraHeaders)
          },
          ...settings.fallbacks.map((fallback) => ({
            baseUrl: fallback.baseUrl,
            apiKey: fallback.apiKey || settings.apiKey,
            model: fallback.model,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            headers: parseHeaders(settings.extraHeaders)
          }))
        ],
        messages,
        tools: state.mode === "native" ? toOpenAITools(state.mounted) : undefined,
        signal,
        onText: (chunk) => {
          buffer += chunk;
          state.deps.events.onDelta(draft.id, chunk);
        },
        onNotice: (text) => state.deps.events.onNotice(text)
      });
      break;
    } catch (error) {
      lastError = error;
      const decision = decideTextFallback({
        attempt,
        mode: state.mode,
        toolMode: settings.toolMode,
        textProtocolFallback: settings.textProtocolFallback,
        rejectedNative: error instanceof ProviderError && error.looksLikeToolRejection,
        error
      });
      if (decision.action !== "fallback") throw decision.error;

      state.mode = "text";
      state.textProtocolInstructions = await loadTextProtocolInstructions();
      TOOL_SUPPORT_CACHE.set(`${settings.baseUrl}::${settings.model}`, false);
      buffer = "";
      draft.parts = [{ type: "text", text: "" }];
      state.deps.events.onDraft(draft);
      state.deps.events.onNotice("This endpoint rejected native tool calls. Switched to the text protocol for this model.");
      const rebuilt = (await import("../../context")).trimHistory(await chatStore.messages(chatId), state.contextBudget);
      const { RunContext } = await import("../../run-context");
      const { buildTranscript } = await import("../../context");
      state.context = new RunContext(state.contextBudget);
      state.context.seed(buildTranscript(rebuilt.messages, state.mode));
      state.runState = clearNote(state.runState, "nudge");
      messages = makeMessages();
    }
  }

  if (!turn) throw lastError instanceof Error ? lastError : new Error("The model returned nothing.");

  if (turn.usage) {
    run.promptTokens += turn.usage.prompt;
    run.completionTokens += turn.usage.completion;
  } else {
    run.promptTokens += messages.reduce((sum, m) => sum + estimateTokens(String(m.content ?? "")) + 10, 0);
    run.completionTokens += estimateTokens(turn.text);
  }

  const parsed = state.mode === "text" ? await parseTextTurn(turn.text) : { text: turn.text, calls: turn.toolCalls };
  const storedText = state.mode === "text" ? turn.text : parsed.text;
  const calls = parsed.calls;

  const parts: Part[] = [];
  if (storedText.trim()) parts.push({ type: "text", text: storedText });
  for (const call of calls) {
    parts.push({
      type: "tool",
      callId: call.id,
      name: call.name,
      args: call.args,
      status: "running",
      approval: "not-required",
      startedAt: Date.now()
    });
  }
  if (parts.length === 0) parts.push({ type: "text", text: "(the model returned an empty reply)" });

  if (calls.length === 0) {
    const audit = auditAnswer(storedText, run.id);
    if (audit.unverified.length > 0) {
      parts.push({
        type: "text",
        text: `Unverified (no matching page evidence this run):\n- ${audit.unverified.join("\n- ")}`
      });
    }
    if (
      !state.proseNudged &&
      run.toolCalls > 0 &&
      state.step < settings.maxSteps - 1 &&
      looksUnfinishedProse(storedText)
    ) {
      state.proseNudged = true;
      state.runState = setNote(
        state.runState,
        "nudge",
        "You replied without a tool call. If the task is not finished, continue with the next tool call now. If it is finished, call finish with a summary, at least one observed evidence item and a confidence."
      );
      draft.parts = parts;
      await chatStore.append(draft);
      state.deps.events.onMessage(draft);
      await runStore.save(run);
      state.deps.events.onRun(run);
      return {
        tab,
        planBlockText,
        hasPlan,
        chatPlan,
        draft,
        storedText,
        calls: [],
        partsToRun: [],
        targetHost: tab ? hostOf(tab.url) : "",
        lastOutcome: null
      };
    }
    // Compatibility path: a model that answers in prose instead of calling
    // finish still gets a report, but only a low-confidence one. It is set on
    // the run, not on `finishReport`, so the loop's "a finish call ended this
    // run" signal stays truthful.
    run.report = fallbackFinishReport({
      text: storedText,
      audit,
      runId: run.id,
      artifactIds: artifactIdsOf(state.runState)
    });
  }

  draft.parts = parts;
  draft.final = calls.length === 0;
  await chatStore.append(draft);
  state.deps.events.onMessage(draft);
  await runStore.save(run);
  state.deps.events.onRun(run);

  if (calls.length === 0) {
    run.status = "done";
    run.endedAt = Date.now();
    await runStore.save(run);
    state.deps.events.onRun(run);
    return null;
  }

  const partsToRun = toolParts(draft.parts);
  return {
    tab,
    planBlockText,
    hasPlan,
    chatPlan,
    draft,
    storedText,
    calls,
    partsToRun,
    targetHost: tab ? hostOf(tab.url) : "",
    lastOutcome: null
  };
}

export { describeError };
export type { ToolPart };
