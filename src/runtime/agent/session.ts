// The agent session: owns one run at a time and resumes interrupted runs.

import type { Message, Run, Settings } from "../../shared/types";
import { chatStore, runStore } from "../../lib/db";
import { describeError } from "../../shared/protocol";
import { clearProvenance } from "../provenance";
import { clearEvidence } from "../evidence";
import { clearCheckpoint } from "../checkpoint";
import { fallbackTitle } from "../title";
import type { ApprovalRequest } from "../policy";
import type { AgentDeps } from "./types";
import { TOOL_SUPPORT_CACHE, newId } from "./helpers";
import { runLoop } from "./loop";

export function modeForSettings(settings: Settings): "native" | "text" {
  if (settings.toolMode === "native") return "native";
  if (settings.toolMode === "text") return "text";
  if (settings.textProtocolFallback === false) return "native";
  const key = `${settings.baseUrl}::${settings.model}`;
  return TOOL_SUPPORT_CACHE.get(key) === false ? "text" : "native";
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
    return modeForSettings(settings);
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
        chat.title = fallbackTitle(text);
        await chatStore.save(chat);
      }

      await runStore.save(run);
      this.deps.events.onRun(run);
      await runLoop(this.deps, this.controller.signal, chatId, run, settings, this.modeFor(settings));
    } catch (error) {
      await this.fail(run, error);
    } finally {
      this.finish(run);
    }
  }

  async resume(run: Run): Promise<void> {
    if (this.running) throw new Error("A run is already in progress. Stop it first.");
    const base = this.deps.getSettings();
    const settings: Settings = run.extraSteps
      ? { ...base, maxSteps: base.maxSteps + run.extraSteps }
      : base;

    this.running = true;
    this.controller = new AbortController();
    run.status = "running";
    run.endedAt = undefined;
    run.error = undefined;
    run.report = undefined;
    await runStore.save(run);
    this.deps.events.onRun(run);

    try {
      await runLoop(this.deps, this.controller.signal, run.chatId, run, settings, this.modeFor(settings));
    } catch (error) {
      await this.fail(run, error);
    } finally {
      this.finish(run);
    }
  }

  private async fail(run: Run, error: unknown): Promise<void> {
    const message = describeError(error);
    const aborted = this.controller?.signal.aborted ?? false;
    run.status = aborted ? "cancelled" : "error";
    run.error = message;
    run.endedAt = Date.now();
    await runStore.save(run);
    this.deps.events.onRun(run);
    if (!aborted) this.deps.events.onNotice(`Run failed: ${message}`);
    else this.deps.events.onNotice("Run cancelled.");
  }

  private finish(run: Run): void {
    this.running = false;
    this.controller = null;
    // Keep the run's checkpoint, evidence and provenance only for the two
    // stops Continue can resume (step budget and spend cap). Continue loads
    // them to resume at the committed step with the plan, summary, counters and
    // citable facts intact. A finished, cancelled, failed or drifted run has
    // nothing left to resume, so its in-memory rings and checkpoint are freed.
    const resumable = run.status === "budget" || run.status === "over-budget";
    if (!resumable) {
      clearProvenance(run.id);
      clearEvidence(run.id);
      void clearCheckpoint(run.id).catch(() => {});
    }
    this.deps.events.onStatus("idle");
  }
}

export type { AgentEvents, AgentDeps } from "./types";
