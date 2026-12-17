import type { AgentStatus, Message, ModelTurn, Part, Run, RunSource, Settings, TabInfo, ToolPart } from "../shared/types";
import { chatStore, runStore } from "../lib/db";
import { estimateTokens } from "../lib/text";
import { parseHeaders } from "../lib/providers-text";
import { recordAudit } from "./audit";
import { checkExfiltration, clearProvenance, PAGE_READ_TOOLS, provenanceVerdict, tagPageText } from "./provenance";
import { describeError } from "../shared/protocol";
import { ProviderError, streamCompletion, type OpenAIMessage } from "../providers/openai";
import { streamWithFallback } from "../providers/fallback";
import { parseTextProtocol, textProtocolInstructions } from "../providers/text-protocol";
import {
  catalog,
  DEFAULT_GROUPS,
  executeTool,
  searchTools,
  toolCatalogPrompt,
  toOpenAITools,
  toolPromptIndex,
  toolEffects
} from "../tools/registry";
import type { ToolGroup, ToolboxAccess } from "../tools/defs";
import { buildTranscript, trimHistory } from "./context";
import { fallbackTitle } from "./title";
import {
  summariseRollingSummary,
  summarizeDropped,
  summarizeWire,
  summaryMessage,
  SUMMARY_SYSTEM_PROMPT,
  summaryUserPrompt
} from "./compaction";
import { planBlock, loadPlan, nextPending } from "./planner";
import {
  recordEvidenceText,
  clearEvidence,
  evidenceBlock,
  auditAnswer
} from "./evidence";
import { driftUserPrompt, DRIFT_SYSTEM_PROMPT, parseDriftReport, recentDigest, type DriftReport } from "./drift";
import { budgetLine } from "./budget";
import { saveCheckpoint, loadCheckpoint, clearCheckpoint, type ToolOutcomeDigest } from "./checkpoint";
import { buildFreshContext, buildStablePrompt, ephemeralNoteLines } from "./prompt";
import { requiresApproval, type ApprovalRequest } from "./policy";
import { memoryContext } from "./memory/store";
import { estimateCost, formatCost, spendCap } from "../lib/cost";
import { planVisionImage, screenshotCostNote, visionBase64Length } from "../lib/vision";
import { documentsBlock } from "./memory/documents";
import { skillIndex } from "./skills/store";
import { getPolicyForHost, resolveTargetHost } from "./sitePolicy";
import { hostOf } from "../lib/url";
import { RunContext } from "./run-context";

export type { AgentStatus } from "../shared/types";

/**
 * A real URL for an evidence record: the active tab's URL when the tool ran on
 * that tab, else a URL-shaped origin for the resolved host. Evidence is keyed
 * and displayed by hostname, so a bare hostname would lose its host label.
 */
function evidenceUrlFor(host: string, activeHost: string, activeUrl: string | undefined): string {
  if (host && host === activeHost && activeUrl) return activeUrl;
  if (host) return `https://${host}/`;
  return "page";
}

export type AgentEvents = {
  onDraft: (message: Message) => void;
  onDelta: (messageId: string, chunk: string) => void;
  onMessage: (message: Message) => void;
  onToolUpdate: (messageId: string, part: ToolPart) => void;
  onStatus: (status: AgentStatus) => void;
  onRun: (run: Run) => void;
  onNotice: (text: string) => void;
};

export type AgentDeps = {
  getSettings: () => Settings;
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  events: AgentEvents;
  requestApproval: (request: ApprovalRequest) => Promise<boolean>;
  host?: import("../tools/defs").HostBridge;
  /** How this run was started. Unattended runs get the stricter safety rules. */
  source?: RunSource;
};

const TOOL_SUPPORT_CACHE = new Map<string, boolean>();

/** Context budget shared by trimHistory (seed) and the rolling compaction. */
const CONTEXT_BUDGET = 40_000;
/** Concurrency cap for a wave of independent read-only calls. */
const PARALLEL_WAVE = 4;
/** How many tool calls the model may go quiet on knowledge before a nudge. */
const NUDGE_EVERY = 8;
/** Every N steps the model restates goal and position — kills long-run drift. */
const PROGRESS_EVERY = 6;
/** Tools that count as the model doing its own consolidation work. */
const KNOWLEDGE_TOOLS = new Set(["memory_document", "memory_write", "conversation_search", "skill_learn", "skill_save"]);

function newId(): string {
  return crypto.randomUUID();
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Cancelled by the user."));
      return;
    }
    const onAbort = () => reject(new Error("Cancelled by the user."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

function toolParts(parts: Part[]): ToolPart[] {
  return parts.filter((part): part is ToolPart => part.type === "tool");
}

type ToolCtx = import("../tools/defs").ToolContext;

/**
 * Split a step's tool parts into execution segments, preserving the model's
 * call order at segment granularity.
 *
 * Consecutive parts that are independent read-only calls (read effect, no
 * approval needed, allow-policy site) group into a parallel wave. Any other
 * part runs alone and in order, because its result can change the world the
 * next call observes, so it must not race. A pending read wave always runs
 * *before* the ordered part that follows it in the model's sequence — never
 * after, which would reorder the model's intentions.
 */
export type CallSegment =
  | { kind: "wave"; parts: ToolPart[] }
  | { kind: "ordered"; part: ToolPart };

function splitCalls(
  parts: ToolPart[],
  settings: Settings,
  unattended: boolean,
  sitePolicies: Map<string, "allow" | "ask" | "block">
): CallSegment[] {
  const segments: CallSegment[] = [];
  let wave: ToolPart[] = [];

  const flushWave = () => {
    if (wave.length === 0) return;
    if (wave.length > 1) segments.push({ kind: "wave", parts: wave });
    else for (const pending of wave) segments.push({ kind: "ordered", part: pending });
    wave = [];
  };

  for (const part of parts) {
    const { effects } = toolEffects(part.name);
    const gate = requiresApproval(part.name, settings, { unattended });
    const policy = sitePolicies.get(part.callId) ?? "allow";
    const parallelizable =
      settings.parallelToolCalls !== false &&
      effects === "read" &&
      gate.required === false &&
      policy === "allow";

    if (parallelizable) {
      wave.push(part);
      if (wave.length >= PARALLEL_WAVE) flushWave();
      continue;
    }

    // The pending reads run first — as a parallel wave — then this ordered call.
    flushWave();
    segments.push({ kind: "ordered", part });
  }
  flushWave();
  return segments;
}

export class AgentSession {
  private controller: AbortController | null = null;
  private running = false;

  constructor(private readonly deps: AgentDeps) {}

  get isRunning(): boolean {
    return this.running;
  }

  cancel(): void {
    this.controller?.abort(new Error("Cancelled by the user."));
  }

  private modeFor(settings: Settings): "native" | "text" {
    if (settings.toolMode === "native") return "native";
    if (settings.toolMode === "text") return "text";
    const key = `${settings.baseUrl}::${settings.model}`;
    return TOOL_SUPPORT_CACHE.get(key) === false ? "text" : "native";
  }

  private async activeTab(): Promise<TabInfo | null> {
    try {
      const info = await this.deps.rpc<Record<string, unknown>>("page.info", {});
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

  async send(chatId: string, text: string): Promise<void> {
    if (this.running) throw new Error("A run is already in progress. Stop it first.");
    const settings = this.deps.getSettings();
    if (!settings.apiKey.trim()) throw new Error("Add an API key in Settings before sending a message.");

    this.running = true;
    this.controller = new AbortController();

    const run: Run = {
      id: newId(),
      chatId,
      goal: text.slice(0, 200),
      status: "running",
      model: settings.model,
      startedAt: Date.now(),
      steps: 0,
      toolCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      source: this.deps.source ?? "panel"
    };

    try {
      const seq = await chatStore.nextSeq(chatId);
      const userMessage: Message = {
        id: newId(),
        chatId,
        seq,
        role: "user",
        parts: [{ type: "text", text }],
        createdAt: Date.now(),
        runId: run.id
      };
      await chatStore.append(userMessage);
      this.deps.events.onMessage(userMessage);

      const chat = await chatStore.get(chatId);
      if (chat && !chat.titleLocked && chat.messageCount <= 1) {
        // Provisional title until the host asks the model for a concise one
        // after the first reply; never overwrite a title the user chose.
        chat.title = fallbackTitle(text);
        await chatStore.save(chat);
      }

      await runStore.save(run);
      this.deps.events.onRun(run);
      await this.loop(chatId, run, settings);
    } catch (error) {
      const message = describeError(error);
      const aborted = this.controller?.signal.aborted ?? false;
      run.status = aborted ? "cancelled" : "error";
      run.error = message;
      run.endedAt = Date.now();
      await runStore.save(run);
      this.deps.events.onRun(run);
      if (!aborted) this.deps.events.onNotice(`Run failed: ${message}`);
      else this.deps.events.onNotice("Run cancelled.");
    } finally {
      this.running = false;
      this.controller = null;
      clearProvenance(run.id);
      clearEvidence(run.id);
      void clearCheckpoint(run.id).catch(() => {});
      this.deps.events.onStatus("idle");
    }
  }

  /**
   * Resume a run that was left `running` when the host died (a browser or
   * offscreen restart). Re-enters the loop from the persisted transcript —
   * every committed step and tool result is already in the messages store —
   * so the last successful tool is not re-executed and the goal is not
   * re-sent. The checkpoint (if any) is the redacted marker that the run was
   * in flight; its absence degrades to "resume from the transcript", which is
   * the same thing.
   */
  async resume(run: Run): Promise<void> {
    if (this.running) throw new Error("A run is already in progress. Stop it first.");
    const settings = this.deps.getSettings();

    this.running = true;
    this.controller = new AbortController();
    run.status = "running";
    run.endedAt = undefined;
    run.error = undefined;
    await runStore.save(run);
    this.deps.events.onRun(run);

    try {
      await this.loop(run.chatId, run, settings);
    } catch (error) {
      const message = describeError(error);
      const aborted = this.controller?.signal.aborted ?? false;
      run.status = aborted ? "cancelled" : "error";
      run.error = message;
      run.endedAt = Date.now();
      await runStore.save(run);
      this.deps.events.onRun(run);
      if (!aborted) this.deps.events.onNotice(`Run failed: ${message}`);
      else this.deps.events.onNotice("Run cancelled.");
    } finally {
      this.running = false;
      this.controller = null;
      clearProvenance(run.id);
      clearEvidence(run.id);
      void clearCheckpoint(run.id).catch(() => {});
      this.deps.events.onStatus("idle");
    }
  }

  private async loop(chatId: string, run: Run, settings: Settings): Promise<void> {
    const signal = this.controller!.signal;
    let mode = this.modeFor(settings);
    // A resumed run continues from its checkpoint's committed step instead of
    // restarting at zero: the step budget, `run.steps` and the drift meter pick
    // up where the dead host left off. A fresh run has no checkpoint.
    const checkpoint = await loadCheckpoint(run.id).catch(() => null);
    let step = checkpoint ? Math.max(0, Math.floor(checkpoint.step)) : 0;
    const repeats = new Map<string, number>();
    const failures = new Map<string, number>();
    const mounted = new Set<ToolGroup>(DEFAULT_GROUPS);
    const toolbox: ToolboxAccess = {
      load: (group) => {
        mounted.add(group);
      },
      mounted: () => [...mounted],
      catalog: () => catalog(mounted),
      search: (query) => searchTools(query)
    };

    // Context budget: user-tunable via Settings, defaulting to the 40k constant.
    const contextBudget = Number.isFinite(settings.contextBudget) && (settings.contextBudget as number) > 0
      ? (settings.contextBudget as number)
      : CONTEXT_BUDGET;

    // --- Context engine -------------------------------------------------
    // The wire transcript is seeded once from the persisted history and grows
    // by one atomic batch per step. When it overgrows the budget, whole old
    // batches are evicted and rolled into a single bounded summary.
    const initialHistory = await chatStore.messages(chatId);
    const transcriptOffset = initialHistory.at(-1)?.seq ?? 0;
    const trimmed = trimHistory(initialHistory, contextBudget);
    let context = new RunContext(contextBudget);
    context.seed(buildTranscript(trimmed.messages, mode));

    // Seed-time trims: summarise the initial drops so a long chat does not
    // start dumber than it could. The rolling summary carries them forward
    // through the run and is re-condensed rather than stacked.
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

    // --- Knowledge nudge ------------------------------------------------
    let callsSinceKnowledge = 0;
    let nudge = "";

    // --- Progress reflection --------------------------------------------
    // Long runs fail mostly by drift, not by bad steps: the model quietly
    // solves a different problem than the one it started. Every PROGRESS_EVERY
    // steps it is asked to restate the goal and its position and re-plan.
    let stepsSinceProgress = 0;
    let progressNote = "";

    // --- Drift detection (Phase 4) ----------------------------------------
    // A cheap model re-checks, every DRIFT_EVERY steps, that the recent work
    // still advances the original goal. The verdict rides on the next model
    // call; a single "drifting" result re-arms the plan nudge so the model
    // re-plans, but a second consecutive drift stops the run with status
    // "drift" - repeated wandering is no longer worth the spend.
    const DRIFT_EVERY = 8;
    const DRIFT_STOP_AFTER = 2;
    /** Re-check interval: the user's setting when positive, else the default. */
    const driftEvery =
      Number.isFinite(settings.driftEvery) && (settings.driftEvery as number) > 0
        ? (settings.driftEvery as number)
        : DRIFT_EVERY;
    let stepsSinceDrift = 0;
    let driftStreak = 0;
    let driftNote = "";
    const driftTurns: Array<{ text?: string; tools?: string[]; outcome?: string }> = [];

    // --- Budget awareness (Phase 4) ---------------------------------------
    // One compact line, shown when little is left, so the model can finish or
    // checkpoint deliberately instead of running out mid-task.
    let budgetNote = "";

    // --- Plan nudge (one-time) ------------------------------------------
    // A multi-step run with no sub-goal checklist has no recovery anchor: if
    // the host dies, there is no plan to resume from. When the run is clearly
    // multi-step (>=3 tool calls) and still has no plan, one reminder asks
    // the model to write the checklist. Fires once, then stays quiet.
    let planNote = "";
    let planNudged = false;

    // --- Vision ------------------------------------------------------------
    // When Settings.vision is on, a screenshot tool's image is attached to the
    // *next* model call (transiently, as a user content-array message) so a
    // vision-capable endpoint can actually see it. It is sent exactly once and
    // never committed to the persistent context, so it costs tokens for one
    // step only. Off (the default) and no pending image mean the wire is text-only.
    // A screenshot's image, size-checked, that rides on the next model call. Only
    // "send" plans are carried (at full or reduced detail); an image too large to
    // ship is simply not attached, which degrades to the text-only path safely.
    let pendingVision: { kind: "send"; url: string; detail: "auto" | "low"; costNote: string } | null = null;

    // --- Cache-friendly head inputs ---
    // Standing documents are fetched once per run, not per step: they only
    // change when the agent writes them (memory_document), and a slightly
    // stale head for the rest of the run is cheaper than three IndexedDB
    // reads on every step. The stable head is then built lazily and cached,
    // rebuilt only when the mode or the mounted groups change.
    const documents = await documentsBlock().catch(() => ({ soul: "", memory: "", user: "" }));
    let stableHead: string | null = null;
    let stableHeadKey = "";
    const buildStableHead = (): string => {
      const key = `${mode}::${[...mounted].sort().join(",")}`;
      if (stableHead === null || key !== stableHeadKey) {
        stableHead = buildStablePrompt({
          toolCatalog: toolCatalogPrompt(mounted),
          soul: documents.soul,
          userProfile: documents.user,
          notes: documents.memory,
          textProtocol: mode === "text" ? textProtocolInstructions(toolPromptIndex(mounted)) : ""
        });
        stableHeadKey = key;
      }
      return stableHead;
    };

    while (step < settings.maxSteps) {
      if (signal.aborted) throw new Error("Cancelled by the user.");
      step += 1;
      run.steps = step;
      this.deps.events.onStatus("thinking");

      // Hard stop on estimated spend, checked at the top of every step so an
      // over-cap run never fires another model call. Only active when the user
      // has set both a spend cap and per-million prices (a zero cap is a no-op).
      const cap = spendCap(settings);
      if (cap > 0) {
        const spent = estimateCost(settings, run.promptTokens, run.completionTokens);
        if (spent >= cap) {
          run.status = "over-budget";
          run.endedAt = Date.now();
          run.error = `Stopped at the spend cap (${formatCost(spent)} of ${formatCost(cap)}).`;
          await runStore.save(run);
          this.deps.events.onRun(run);
          this.deps.events.onNotice(
            `Stopped: the run reached its ${formatCost(cap)} spend cap (${formatCost(spent)} so far). Raise maxSpendPerRun in Settings to let it continue.`
          );
          break;
        }
      }

      const tab = await this.activeTab();

      // Fresh observations per step: goal-relevant memory recall, the skill
      // index, and the resumable plan (the recovery anchor). Standing documents
      // come from the run-level cache above. The plan object is loaded (not just
      // rendered) so the step end can tell whether a plan exists yet.
      const [memoryBlock, skillBlock, chatPlan] = await Promise.all([
        memoryContext(run.goal, tab ? hostOf(tab.url) : "", 4000).catch(() => ""),
        skillIndex(run.goal, 6, [...mounted]).catch(() => ""),
        loadPlan(chatId).catch(() => null)
      ]);
      const planBlockText = planBlock(chatPlan);
      const hasPlan = chatPlan !== null && chatPlan.items.length > 0;

      // Build the request. Called once per attempt so a native→text fallback
      // rebuilds the wire shape after the mode switch.
      const makeMessages = (): OpenAIMessage[] => {
        // --- Cache-friendly prompt: a byte-stable cached head, a fresh short tail --
        const stable = buildStableHead();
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
        if (summary) {
          out.push({ role: "system", content: summaryMessage(summary) });
        } else if (trimmed.trimmed) {
          out.push({
            role: "system",
            content: "Earlier turns were trimmed to fit the context window. Rely on the page itself for current state."
          });
        }
        out.push(...context.messages());
        if (nudge) {
          out.push({ role: "system", content: nudge });
          // The nudge fires once, on the next model call; the meter restarts
          // so it can re-arm after another quiet stretch.
          nudge = "";
          callsSinceKnowledge = 0;
        }
        if (progressNote) {
          out.push({ role: "system", content: progressNote });
          progressNote = "";
          stepsSinceProgress = 0;
        }
        if (planNote) {
          out.push({ role: "system", content: planNote });
          planNote = "";
          planNudged = true;
        }
        // Phase 4: evidence, drift and budget ride as system lines on the next
        // model call, like the progress and plan notes. prompt.ts assembles the
        // lines (its home for every system-prompt section); the loop owns the
        // clear-once state - drift and budget fire once then reset, and the
        // drift meter restarts after the check.
        out.push(...ephemeralNoteLines({ evidence: evidenceBlock(run.id), drift: driftNote, budget: budgetNote }));
        if (driftNote) {
          driftNote = "";
          stepsSinceDrift = 0;
        }
        if (budgetNote) {
          budgetNote = "";
        }
        if (pendingVision) {
          // Sent as a user content-array so it reaches the provider without
          // touching the persisted context or the prefix-cache head. One step
          // only, then the carrier clears so the next call is text-only again.
          // `detail` is "low" for large images to bound the token cost, and
          // the cost note tells the model exactly what this image costs.
          out.push({
            role: "user",
            content: [
              { type: "text", text: `Screenshot of the current tab — you can see it. Use it to reason about visuals the text snapshot cannot capture (charts, layout, images, captchas). ${pendingVision.costNote}` },
              { type: "image_url", image_url: { url: pendingVision.url, detail: pendingVision.detail } }
            ]
          });
          pendingVision = null;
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
      this.deps.events.onDraft(draft);

      let buffer = "";
      let turn: ModelTurn | null = null;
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
            tools: mode === "native" ? toOpenAITools(mounted) : undefined,
            signal,
            onText: (chunk) => {
              buffer += chunk;
              this.deps.events.onDelta(draft.id, chunk);
            },
            onNotice: (text) => this.deps.events.onNotice(text)
          });
          break;
        } catch (error) {
          lastError = error;
          const canFallback =
            attempt === 0 &&
            mode === "native" &&
            settings.toolMode === "auto" &&
            error instanceof ProviderError &&
            error.looksLikeToolRejection;
          if (!canFallback) throw error;

          mode = "text";
          TOOL_SUPPORT_CACHE.set(`${settings.baseUrl}::${settings.model}`, false);
          buffer = "";
          draft.parts = [{ type: "text", text: "" }];
          this.deps.events.onDraft(draft);
          this.deps.events.onNotice("This endpoint rejected native tool calls. Switched to the text protocol for this model.");
          // The wire shape changes between modes: rebuild from the journal. The
          // rolling summary survives as plain text; unsummarised evictions are
          // dropped — the rebuilt seed either re-includes them or re-trims them.
          const rebuilt = trimHistory(await chatStore.messages(chatId), contextBudget);
          context = new RunContext(contextBudget);
          context.seed(buildTranscript(rebuilt.messages, mode));
          nudge = "";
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

      const parsed = mode === "text" ? parseTextProtocol(turn.text) : { text: turn.text, calls: turn.toolCalls };
      const storedText = mode === "text" ? turn.text : parsed.text;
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

      // Phase 4: evidence audit on the final answer. When this step is the
      // run's last (no tool calls), check the specific factual claims against
      // the page facts gathered this run. A claim with no backing excerpt is
      // labelled unverified in the committed answer, so the user sees the
      // grounding rather than a confident-but-unsourced figure.
      if (calls.length === 0) {
        const audit = auditAnswer(storedText, run.id);
        if (audit.unverified.length > 0) {
          parts.push({
            type: "text",
            text: `Unverified (no matching page evidence this run):\n- ${audit.unverified.join("\n- ")}`
          });
        }
      }

      draft.parts = parts;
      await chatStore.append(draft);
      this.deps.events.onMessage(draft);
      await runStore.save(run);
      this.deps.events.onRun(run);

      if (calls.length === 0) {
        run.status = "done";
        run.endedAt = Date.now();
        await runStore.save(run);
        this.deps.events.onRun(run);
        return;
      }

      // --- Execute the step's calls --------------------------------------
      const toolCtx: ToolCtx = {
        rpc: this.deps.rpc,
        settings,
        signal,
        run: { id: run.id, chatId, taskId: run.taskId, source: run.source },
        toolbox,
        host: this.deps.host
      };

      const targetHost = tab ? hostOf(tab.url) : "";
      const sitePolicies = new Map<string, "allow" | "ask" | "block">();
      const siteHosts = new Map<string, string>();
      const partsToRun = toolParts(draft.parts);
      for (const part of partsToRun) {
        const host = await resolveTargetHost(part.name, part.args, toolCtx, targetHost);
        const policy = host ? await getPolicyForHost(host) : "allow";
        siteHosts.set(part.callId, host ?? "");
        sitePolicies.set(part.callId, policy);
      }

      const segments = splitCalls(partsToRun, settings, run.source !== "panel", sitePolicies);

      const runPart = async (part: ToolPart): Promise<void> => {
        if (signal.aborted) throw new Error("Cancelled by the user.");

        const host = siteHosts.get(part.callId) ?? "";
        const sitePolicy = sitePolicies.get(part.callId) ?? "allow";

        if (sitePolicy === "block") {
          part.status = "error";
          part.finishedAt = Date.now();
          part.outcome = {
            ok: false,
            summary: "blocked by site policy",
            content: `Site policy blocks automation on ${host}. Nothing ran. Change it with the site_policy tool, or tell the user why you need access.`
          };
          this.deps.events.onToolUpdate(draft.id, part);
          await chatStore.update(draft);
          return;
        }

        const unattended = run.source !== "panel";
        const provenance = settings.exfiltrationGuard !== false
          ? checkExfiltration(run.id, part.name, part.args, host)
          : null;
        const verdict = provenanceVerdict(provenance, settings, unattended);

        if (verdict === "deny" && provenance) {
          part.status = "denied";
          part.finishedAt = Date.now();
          part.outcome = {
            ok: false,
            summary: "blocked by provenance guard",
            content: `Blocked: page text from ${provenance.sourceHost} would be sent to ${provenance.targetHost} through ${part.name}. Unattended runs may not move page-derived text off its origin. Ask the user to run this in the panel, or change the plan.`,
            error: "provenance guard"
          };
          this.deps.events.onToolUpdate(draft.id, part);
          await chatStore.update(draft);
          return;
        }
        if (verdict === "notify" && provenance) {
          this.deps.events.onNotice(`Provenance guard: ${part.name} sends page text from ${provenance.sourceHost} to ${provenance.targetHost}; allowed by Full autonomy.`);
        }

        const gate = requiresApproval(part.name, settings, { unattended });
        const provenanceApproval = verdict === "ask";
        const needsApproval = gate.required || sitePolicy === "ask" || provenanceApproval;
        const reason = provenanceApproval && provenance
          ? `Page text from ${provenance.sourceHost} would be sent to ${provenance.targetHost}`
          : sitePolicy === "ask" && !gate.required
            ? `Site policy asks before automation on ${host}`
            : gate.reason;

        if (needsApproval) {
          part.approval = "pending";
          this.deps.events.onToolUpdate(draft.id, part);
          this.deps.events.onStatus("waiting-approval");
          const approved = await raceAbort(
            this.deps.requestApproval({
              id: part.callId,
              tool: part.name,
              args: part.args,
              reason
            }),
            signal
          );
          part.approval = approved ? "approved" : "denied";
          if (!approved) {
            part.status = "denied";
            part.finishedAt = Date.now();
            part.outcome = {
              ok: false,
              summary: "denied by user",
              content: "The user denied this action. Do not retry it. Ask what they would prefer, or continue with a different approach."
            };
            this.deps.events.onToolUpdate(draft.id, part);
            await chatStore.update(draft);
            return;
          }
        }

        const key = `${part.name}:${JSON.stringify(part.args)}`;
        const seen = (repeats.get(key) ?? 0) + 1;
        repeats.set(key, seen);
        if (seen >= 3) {
          part.status = "error";
          part.finishedAt = Date.now();
          part.outcome = {
            ok: false,
            summary: "repeated call",
            content:
              "You have issued this exact call three times. It is not producing progress. Change approach, or report what is blocking you instead of retrying."
          };
          this.deps.events.onToolUpdate(draft.id, part);
          await chatStore.update(draft);
          return;
        }

        this.deps.events.onStatus("acting");
        const outcome = await executeTool(part.name, part.args, toolCtx);
        if (signal.aborted) throw new Error("Cancelled by the user.");

        if (outcome.ok && PAGE_READ_TOOLS.has(part.name)) {
          tagPageText(run.id, outcome.content ?? "", host);
          if (outcome.data) {
            try {
              tagPageText(run.id, JSON.stringify(outcome.data), host);
            } catch {
              /* non-serialisable data is not page text we can tag */
            }
          }
          recordEvidenceText(run.id, {
            sourceUrl: evidenceUrlFor(host, targetHost, tab?.url),
            tool: part.name,
            text: outcome.content ?? ""
          });
        }

        const streak = outcome.ok ? 0 : (failures.get(part.name) ?? 0) + 1;
        failures.set(part.name, streak);
        if (!outcome.ok && streak >= 3) {
          outcome.content = `${outcome.content ?? outcome.summary}\n\n${part.name} has failed ${streak} times in a row. Stop retrying it. Re-observe with page_snapshot, try a different approach, or tell the user what is blocking you.`;
        }
        if (!outcome.ok && outcome.retryable === false) {
          outcome.content = `${outcome.content ?? outcome.summary}\n\nThis failure is not retryable (${part.name}). Do not issue this call again; follow the \"Next\" guidance above or ask the user how to proceed.`;
        }

        part.status = outcome.ok ? "ok" : "error";
        part.outcome = outcome;
        part.finishedAt = Date.now();
        run.toolCalls += 1;

        // Best-effort durable audit record; values are redacted before storage.
        void recordAudit({
          kind: "tool",
          name: part.name,
          detail: outcome.ok ? outcome.summary || "ok" : outcome.error || outcome.summary || "failed",
          ok: outcome.ok,
          runId: run.id,
          chatId
        }).catch(() => {});

        // Knowledge nudge bookkeeping: consolidation calls reset the meter;
        // quiet stretches eventually trigger one reminder line.
        if (KNOWLEDGE_TOOLS.has(part.name)) callsSinceKnowledge = 0;
        else {
          callsSinceKnowledge += 1;
          if (settings.knowledgeNudge !== false && callsSinceKnowledge >= NUDGE_EVERY && !nudge) {
            nudge =
              "Consolidation reminder: you have made several tool calls without persisting anything. If this run taught you something durable, record it now with memory_document or a site-scoped memory_write; if it was a reusable procedure, learn it with skill_learn.";
          }
        }

        // Vision carrier: when enabled, a screenshot's bytes ride on the next
        // model call so a vision endpoint can actually see them. Only the two
        // screenshot tools surface a dataUrl; the others leave the carrier set.
        // The image is size-checked first: large shots send at reduced detail,
        // and oversize shots are dropped so the request and token bill stay bounded.
        if (settings.vision && (part.name === "page_screenshot" || part.name === "page_fullshot")) {
          const data = outcome.data;
          if (data && typeof data === "object" && typeof (data as { dataUrl?: unknown }).dataUrl === "string") {
            const dataUrl = (data as { dataUrl: string }).dataUrl;
            const plan = planVisionImage(dataUrl);
            if (plan.kind === "send") {
              pendingVision = {
                kind: "send",
                url: plan.url,
                detail: plan.detail,
                costNote: screenshotCostNote(plan, visionBase64Length(dataUrl))
              };
            } else {
              outcome.content = `${outcome.content ?? outcome.summary}\n\n${screenshotCostNote(plan, visionBase64Length(dataUrl))}`;
            }
          }
        }

        this.deps.events.onToolUpdate(draft.id, part);
        await chatStore.update(draft);
        await runStore.save(run);
      };

      // Execution: each segment runs in the model's order. A parallel read wave
      // fires its members at once (capped at PARALLEL_WAVE by splitCalls);
      // a failing member degrades to a per-part error and the wave continues.
      // An ordered part runs alone, never racing anything.
      for (const segment of segments) {
        if (signal.aborted) throw new Error("Cancelled by the user.");
        if (segment.kind === "wave") {
          const results = await Promise.allSettled(
            segment.parts.map((part) =>
              runPart(part).catch((error) => {
                part.status = "error";
                part.finishedAt = Date.now();
                part.outcome = {
                  ok: false,
                  summary: "failed",
                  content: `${part.name} failed: ${describeError(error)}`
                };
                return part;
              })
            )
          );
          void results;
        } else {
          await runPart(segment.part);
        }
      }

      if (signal.aborted) throw new Error("Cancelled by the user.");

      // The last successfully-completed tool of this step, for the checkpoint.
      // Only a completed call is "the last outcome" — a step whose calls all
      // failed or were denied records no lastOutcome, so a resume re-runs it.
      let lastOutcome: ToolOutcomeDigest | null = null;
      for (let index = partsToRun.length - 1; index >= 0; index -= 1) {
        const part = partsToRun[index];
        if (part.status === "ok") {
          lastOutcome = {
            tool: part.name,
            ok: true,
            summary: part.outcome?.summary ?? "ok",
            callKey: `${part.name}:${JSON.stringify(part.args)}`
          };
          break;
        }
      }

      // --- Roll the finished step into the wire context ------------------
      const wire: OpenAIMessage[] =
        mode === "text"
          ? [
              { role: "assistant", content: storedText || null },
              ...calls.map((call) => {
                const part = partsToRun.find((p) => p.callId === call.id);
                const content = part?.outcome ? part.outcome.content ?? part.outcome.summary : "No result recorded.";
                return { role: "user" as const, content: `TOOL RESULT ${call.name} (${part?.status ?? "ok"}):\n${content}` };
              })
            ]
          : [
              {
                role: "assistant",
                content: storedText || null,
                tool_calls: calls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.args) }
                }))
              },
              ...calls.map((call) => {
                const part = partsToRun.find((p) => p.callId === call.id);
                const content = part?.outcome ? part.outcome.content ?? part.outcome.summary : "No result recorded.";
                return { role: "tool" as const, tool_call_id: call.id, content };
              })
            ];
      context.commit(wire);

      // Phase 4: remember this step (what was said, which tools ran, a short
      // outcome) so the periodic drift check can build a bounded digest of the
      // recent turns without re-reading the whole transcript.
      driftTurns.push({
        text: storedText,
        tools: calls.map((call) => call.name),
        outcome: calls[0] ? (partsToRun.find((p) => p.callId === calls[0].id)?.outcome?.summary ?? "") : ""
      });
      if (driftTurns.length > 12) driftTurns.splice(0, driftTurns.length - 12);

      // Checkpoint after the step is fully committed (transcript + context are
      // persisted in the messages store). Awaited so the position is durable
      // before the next model call; best-effort and redacted, so a failed write
      // never breaks the loop - it just means this step is not checkpointed.
      await saveCheckpoint({
        runId: run.id,
        chatId,
        goal: run.goal,
        step,
        planItemId: chatPlan ? nextPending(chatPlan)?.id ?? null : null,
        lastOutcome,
        promptTokens: run.promptTokens,
        completionTokens: run.completionTokens,
        toolCalls: run.toolCalls,
        transcriptOffset,
        updatedAt: 0
      }).catch(() => {});

      // Compaction ladder, in order of cost:
      //  1. prune large tool results in old batches (free, no model call,
      //     keeps more context for the live work);
      //  2. only if still over budget, evict whole old batches and roll them
      //     into the rolling summary. If the summary fails the old batches
      //     stay — nothing is lost, and the pass retries on the next step.
      if (context.overBudget()) {
        context.pruneResults();
      }
      if (context.overBudget()) {
        const plan = context.planEviction();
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
            const merged: string = summary ? `${summary}\n\n${result.summary}` : result.summary;
            // Keep the rolling summary bounded: condense it rather than stack.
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
              summary = condensed ?? merged;
            } else {
              summary = merged;
            }
            context.evict(plan.evict);
          }
        }
      }

      // Progress reflection: every PROGRESS_EVERY steps, ask the model to
      // restate the goal and its position. Long runs fail by drift, not by
      // bad steps — this is the countermeasure. Armed here so the *next*
      // step's model call carries it; the final step is skipped because the
      // loop would end before the note was ever read.
      stepsSinceProgress += 1;
      if (stepsSinceProgress >= PROGRESS_EVERY && settings.progressNudge !== false && step < settings.maxSteps - 1) {
        stepsSinceProgress = 0;
        progressNote =
          "Progress check: in one or two lines, restate the user's goal, what you have done so far, and what remains. If you are off track, re-plan now; otherwise continue.";
      }

      // Plan nudge: one reminder, only while the run has no recovery anchor.
      // The run is clearly multi-step (>=3 tool calls) yet still has no
      // sub-goal plan, so ask the model to write the checklist now - it is
      // both the working aid and the place a resumed run picks up. Skipped
      // once a plan exists, and on the final step where the note would be
      // unread. Gated by settings.planNudge like its sibling nudges.
      if (
        settings.planNudge !== false &&
        !planNudged &&
        !hasPlan &&
        run.toolCalls >= 3 &&
        step < settings.maxSteps - 1
      ) {
        planNote =
          "This run has taken several steps but has no sub-goal plan. If the task has more than a few distinct steps, write one now with the plan tool: a one-line goal and 3-7 concrete sub-goals in order, then tick each as you finish it. It keeps you on track and is where a resumed run picks up.";
      }

      // Budget awareness: when little is left, tell the model so it can finish
      // or checkpoint deliberately. Re-armed every step; only non-empty when
      // the remaining budget is tight enough to matter.
      stepsSinceDrift += 1;
      {
        const remainingSteps = settings.maxSteps - step;
        const spentNow = estimateCost(settings, run.promptTokens, run.completionTokens);
        const remainingTokens = Math.max(0, contextBudget - context.totalTokens());
        budgetNote = budgetLine({ settings, remainingSteps, spent: spentNow, maxSteps: settings.maxSteps, remainingTokens }).line;
      }

      // Drift detection: every `driftEvery` steps a cheap model re-checks that
      // the recent work still advances the goal. The check is awaited so it can
      // stop the run: a single drifting verdict re-arms the plan nudge so the
      // model re-plans; a second *consecutive* drifting verdict stops the run
      // with status "drift" (repeated wandering is not worth the spend). A
      // check that times out or errors is dropped, never fatal. Uses the
      // extraction routing model.
      if (stepsSinceDrift >= driftEvery && step < settings.maxSteps - 1 && driftTurns.length > 0) {
        stepsSinceDrift = 0;
        const driftModel = settings.routing?.drift || settings.routing?.extraction || settings.model;
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 20_000);
        let report: DriftReport | null = null;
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
                  recent: recentDigest(driftTurns),
                  stepsSoFar: step
                })
              }
            ],
            signal: controller.signal
          });
          report = parseDriftReport(verdict.text);
        } catch {
          // A drift check that times out or fails is dropped, not an error.
          report = null;
        } finally {
          window.clearTimeout(timer);
        }

        if (report === null) continue; // check was inconclusive; re-timed next interval.

        if (report.status === "drifting") {
          driftStreak += 1;
          if (driftStreak >= DRIFT_STOP_AFTER) {
            run.status = "drift";
            run.endedAt = Date.now();
            run.error = `Stopped after repeated goal drift (${report.reason}).`;
            await runStore.save(run);
            this.deps.events.onRun(run);
            this.deps.events.onNotice(
              `Stopped: the run has drifted from its goal twice in a row (${report.reason}). Tell me how to proceed, or re-send it against the original goal.`
            );
            break;
          }
          driftNote =
            `Drift check: ${report.reason}. Re-plan against the original goal now - tick or obsolete the sub-goal plan and continue from the next pending item.`;
          planNudged = false;
        } else {
          driftStreak = 0;
          driftNote = `Drift check: ${report.status === "on-track" ? "still on the goal." : "goal unclear - restate it before continuing."} ${report.reason}`;
        }
      }
    }

    // Natural exit: the step budget was reached and no earlier stop applied.
    if (run.status === "running") {
      run.status = "budget";
      run.endedAt = Date.now();
      run.error = `Stopped after ${settings.maxSteps} steps.`;
      await runStore.save(run);
      this.deps.events.onRun(run);
      this.deps.events.onNotice(
        `Stopped after ${settings.maxSteps} steps. Raise the step limit in Settings, or ask for a narrower task.`
      );
    }
  }
}
