// Seed the wire context and the run-level caches for one agent run.

import type { AgentDeps } from "../types";
import type { Run, Settings } from "../../../shared/types";
import { chatStore } from "../../../lib/db";
import { completeText } from "../../complete";
import { catalog, searchTools, toolCatalogPrompt, toolPromptIndex } from "../../../tools/registry";
import type { ToolGroup, ToolboxAccess } from "../../../tools/defs";
import { DecisionCache } from "../../decisions";
import { selectToolGroups } from "../../tool-selector";
import { buildTranscript, trimHistory } from "../../context";
import { summarizeDropped, SUMMARY_SYSTEM_PROMPT, summaryUserPrompt } from "../../compaction";
import { buildStablePrompt } from "../../prompt";
import { documentsBlock } from "../../memory/documents";
import { RunContext } from "../../run-context";
import { loadCheckpoint } from "../../checkpoint";
import { restoreRunState, setPlanRef, setSummary } from "../run-state";
import { loadTextProtocolInstructions } from "../../../providers/text-adapter";
import type { LoopState } from "./state";

const CONTEXT_BUDGET = 40_000;

export async function seedLoop(
  deps: AgentDeps,
  signal: AbortSignal,
  chatId: string,
  run: Run,
  settings: Settings,
  mode: "native" | "text"
): Promise<LoopState> {
  const checkpoint = await loadCheckpoint(run.id).catch(() => null);

  const contextBudget = Number.isFinite(settings.contextBudget) && (settings.contextBudget as number) > 0
    ? (settings.contextBudget as number)
    : CONTEXT_BUDGET;

  const initialHistory = await chatStore.messages(chatId);
  const transcriptOffset = initialHistory.at(-1)?.seq ?? 0;
  const trimmed = trimHistory(initialHistory, contextBudget);
  let context = new RunContext(contextBudget);
  context.seed(buildTranscript(trimmed.messages, mode));

  let summary: string | null = null;
  if (trimmed.dropped.length > 0) {
    const result = await summarizeDropped(trimmed.dropped, async (digest) => {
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
    if (result.ok) summary = result.summary;
  }

  const DRIFT_EVERY = 8;
  const driftEvery =
    Number.isFinite(settings.driftEvery) && (settings.driftEvery as number) > 0
      ? (settings.driftEvery as number)
      : DRIFT_EVERY;

  const documents = await documentsBlock().catch(() => ({ soul: "", memory: "", user: "" }));

  const restored = restoreRunState(checkpoint?.state, { goal: run.goal, chatId });
  let runState = checkpoint?.planItemId
    ? setPlanRef(restored, { chatId, itemId: checkpoint.planItemId })
    : restored;
  if (summary) runState = setSummary(runState, summary);

  const toolSelection = await selectToolGroups(
    settings,
    {
      goal: run.goal,
      planStep: runState.plan.goal || undefined,
      recentTools: checkpoint?.lastOutcome
        ? [{ name: checkpoint.lastOutcome.tool, outcome: checkpoint.lastOutcome.ok ? "ok" : "error" }]
        : []
    },
    { signal, decisionCache: new DecisionCache() }
  );

  // Selected families are mounted up front; core groups are always present and
  // toolbox_load can still add any other family mid-run.
  const mounted = new Set<ToolGroup>(toolSelection.groups);
  const toolbox: ToolboxAccess = {
    load: (group) => {
      mounted.add(group);
    },
    mounted: () => [...mounted],
    catalog: () => catalog(mounted),
    search: (query) => searchTools(query)
  };

  const state: LoopState = {
    deps,
    signal,
    chatId,
    run,
    runState,
    finishReport: null,
    proseNudged: false,
    settings,
    mode,
    textProtocolInstructions: mode === "text" ? await loadTextProtocolInstructions() : null,
    step: checkpoint ? Math.max(0, Math.floor(checkpoint.step)) : 0,
    repeats: new Map(),
    failures: new Map(),
    mounted,
    toolbox,
    toolSelection,
    contextBudget,
    transcriptOffset,
    trimmed,
    context,
    driftEvery,
    documents,
    stableHead: null,
    stableHeadKey: "",
    buildStableHead: () => ""
  };

  state.buildStableHead = (): string => {
    const key = `${state.mode}::${[...state.mounted].sort().join(",")}`;
    if (state.stableHead === null || key !== state.stableHeadKey) {
      state.stableHead = buildStablePrompt({
        toolCatalog: toolCatalogPrompt(state.mounted),
        soul: state.documents.soul,
        userProfile: state.documents.user,
        notes: state.documents.memory,
        textProtocol: state.mode === "text" && state.textProtocolInstructions
          ? state.textProtocolInstructions(toolPromptIndex(state.mounted))
          : ""
      });
      state.stableHeadKey = key;
    }
    return state.stableHead;
  };

  return state;
}
