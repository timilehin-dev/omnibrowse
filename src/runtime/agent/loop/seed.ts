// Seed the wire context and the run-level caches for one agent run.

import type { AgentDeps } from "../types";
import type { Run, Settings } from "../../../shared/types";
import { chatStore } from "../../../lib/db";
import { parseHeaders } from "../../../lib/providers-text";
import { streamCompletion } from "../../../providers/openai";
import { catalog, DEFAULT_GROUPS, searchTools, toolCatalogPrompt, toolPromptIndex } from "../../../tools/registry";
import type { ToolGroup, ToolboxAccess } from "../../../tools/defs";
import { buildTranscript, trimHistory } from "../../context";
import { summarizeDropped, SUMMARY_SYSTEM_PROMPT, summaryUserPrompt } from "../../compaction";
import { buildStablePrompt } from "../../prompt";
import { documentsBlock } from "../../memory/documents";
import { RunContext } from "../../run-context";
import { loadCheckpoint } from "../../checkpoint";
import { textProtocolInstructions } from "../../../providers/text-protocol";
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
  const mounted = new Set<ToolGroup>(DEFAULT_GROUPS);
  const toolbox: ToolboxAccess = {
    load: (group) => {
      mounted.add(group);
    },
    mounted: () => [...mounted],
    catalog: () => catalog(mounted),
    search: (query) => searchTools(query)
  };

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
    if (result.ok) summary = result.summary;
  }

  const DRIFT_EVERY = 8;
  const driftEvery =
    Number.isFinite(settings.driftEvery) && (settings.driftEvery as number) > 0
      ? (settings.driftEvery as number)
      : DRIFT_EVERY;

  const documents = await documentsBlock().catch(() => ({ soul: "", memory: "", user: "" }));

  const state: LoopState = {
    deps,
    signal,
    chatId,
    run,
    settings,
    mode,
    step: checkpoint ? Math.max(0, Math.floor(checkpoint.step)) : 0,
    repeats: new Map(),
    failures: new Map(),
    mounted,
    toolbox,
    contextBudget,
    transcriptOffset,
    trimmed,
    context,
    summary,
    callsSinceKnowledge: 0,
    nudge: "",
    stepsSinceProgress: 0,
    progressNote: "",
    driftEvery,
    stepsSinceDrift: 0,
    driftStreak: 0,
    driftNote: "",
    driftTurns: [],
    budgetNote: "",
    planNote: "",
    planNudged: false,
    pendingVision: null,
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
        textProtocol: state.mode === "text" ? textProtocolInstructions(toolPromptIndex(state.mounted)) : ""
      });
      state.stableHeadKey = key;
    }
    return state.stableHead;
  };

  return state;
}
