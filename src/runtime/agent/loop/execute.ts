// Run one step's tool calls under policy, approval and provenance gates.

import type { ToolPart } from "../../../shared/types";
import { chatStore, runStore } from "../../../lib/db";
import { recordAudit } from "../../audit";
import { checkExfiltration, PAGE_READ_TOOLS, provenanceVerdict, tagPageText } from "../../provenance";
import { executeTool, resolveToolTarget } from "../../../tools/registry";
import { capabilityRefusal } from "../../../tools/capabilities";
import { requiresApproval } from "../../policy";
import { getPolicyForHost, resolveTargetHost } from "../../sitePolicy";
import { recordEvidenceText } from "../../evidence";
import { fallbackFinishReport, parseFinishReport, renderChatAnswer } from "../../finish-report";
import { loadPlan, nextPending } from "../../planner";
import { finalizeToolResult } from "../../toolResults";
import { planVisionImage, screenshotCostNote, visionBase64Length } from "../../../lib/vision";
import { describeError } from "../../../shared/protocol";
import type { ToolContext } from "../../../tools/defs";
import { evidenceUrlFor, raceAbort, splitCalls } from "../helpers";
import {
  addArtifactIds,
  addEvidenceIds,
  countersOf,
  incrCounter,
  noteOf,
  setCounter,
  setNote,
  setPendingVision
} from "../run-state";
import type { LoopState, StepData } from "./state";

const NUDGE_EVERY = 8;
const KNOWLEDGE_TOOLS = new Set("memory_document memory_write conversation_search skill_learn skill_save".split(" "));
const VISION_TOOLS = new Set("page_screenshot page_fullshot document_fetch document_read".split(" "));

/**
 * Commit a successful `finish` call: persist the report on the run, end the run
 * and replace the model's draft prose with the rendered report. The loop breaks
 * on the next check, so no nudge or extra turn runs after this.
 */
async function applyFinishReport(state: LoopState, draft: StepData["draft"], part: ToolPart): Promise<void> {
  const parsed = parseFinishReport(part.args);
  if (!parsed.ok) {
    // The tool handler normally rejects this first; keep the failure visible if
    // a future caller reaches the loop with unvalidated args.
    part.status = "error";
    part.outcome = {
      ok: false,
      summary: "invalid finish report",
      error: parsed.error,
      content: `${parsed.error} Re-issue finish with a summary, at least one observed evidence entry, and a confidence of high, medium or low.`
    };
    return;
  }

  const plan = await loadPlan(state.chatId).catch(() => null);
  const open = plan ? nextPending(plan) : null;
  if (open) {
    part.status = "error";
    part.outcome = {
      ok: false,
      summary: "plan has open items",
      content: `Finish refused: the plan still has open item "${open.text}" (${open.id}). Complete it and mark it done with evidence, or mark it skipped with a blocker, then call finish again. If this plan is stale, clear it with task {op:"plan",action:"clear"}.`
    };
    return;
  }

  state.finishReport = parsed.report;
  state.run.report = parsed.report;
  state.run.status = "done";
  state.run.endedAt = Date.now();

  const rendered = renderChatAnswer(parsed.report);
  draft.parts = [{ type: "text", text: rendered }, ...draft.parts.filter((item) => item.type !== "text")];
  draft.final = true;
  state.deps.events.onMessage(draft);
  await chatStore.update(draft);
  await runStore.save(state.run);
  state.deps.events.onRun(state.run);
}

export async function executeCalls(state: LoopState, step: StepData): Promise<void> {
  const { run, settings, signal, chatId } = state;
  const { draft, tab, partsToRun, targetHost } = step;

  const toolCtx: ToolContext = {
    rpc: state.deps.rpc,
    settings,
    signal,
    run: { id: run.id, chatId, taskId: run.taskId, source: run.source },
    toolbox: state.toolbox,
    host: state.deps.host,
    requestHandoff: state.deps.requestHandoff
  };

  const sitePolicies = new Map<string, "allow" | "ask" | "block">();
  const siteHosts = new Map<string, string>();
  for (const part of partsToRun) {
    const host = await resolveTargetHost(part.name, part.args, toolCtx, targetHost);
    const policy = host ? await getPolicyForHost(host) : "allow";
    siteHosts.set(part.callId, host ?? "");
    sitePolicies.set(part.callId, policy);
  }

  const segments = splitCalls(partsToRun, settings, run.source !== "panel", sitePolicies);

  const runPart = async (part: ToolPart): Promise<void> => {
    if (signal.aborted) throw new Error("Cancelled by the user.");

    const refusal = capabilityRefusal(resolveToolTarget(part.name, part.args).target, settings);
    if (refusal) {
      part.status = "error";
      part.finishedAt = Date.now();
      part.outcome = {
        ok: false,
        summary: "capability disabled",
        content: `${refusal} Nothing ran. Ask the user to change it in Settings → Capabilities.`,
        error: refusal
      };
      state.deps.events.onToolUpdate(draft.id, part);
      await chatStore.update(draft);
      return;
    }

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
      state.deps.events.onToolUpdate(draft.id, part);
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
      state.deps.events.onToolUpdate(draft.id, part);
      await chatStore.update(draft);
      return;
    }
    if (verdict === "notify" && provenance) {
      state.deps.events.onNotice(`Provenance guard: ${part.name} sends page text from ${provenance.sourceHost} to ${provenance.targetHost}; allowed by Full autonomy.`);
    }

    const gate = requiresApproval(part.name, settings, { unattended }, part.args);
    const provenanceApproval = verdict === "ask";
    const needsApproval = gate.required || sitePolicy === "ask" || provenanceApproval;
    const reason = provenanceApproval && provenance
      ? `Page text from ${provenance.sourceHost} would be sent to ${provenance.targetHost}`
      : sitePolicy === "ask" && !gate.required
        ? `Site policy asks before automation on ${host}`
        : gate.reason;

    if (needsApproval) {
      part.approval = "pending";
      state.deps.events.onToolUpdate(draft.id, part);
      state.deps.events.onStatus("waiting-approval");
      const approved = await raceAbort(
        state.deps.requestApproval({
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
        state.deps.events.onToolUpdate(draft.id, part);
        await chatStore.update(draft);
        return;
      }
    }

    const key = `${part.name}:${JSON.stringify(part.args)}`;
    const seen = (state.repeats.get(key) ?? 0) + 1;
    state.repeats.set(key, seen);
    if (seen >= 3) {
      part.status = "error";
      part.finishedAt = Date.now();
      part.outcome = {
        ok: false,
        summary: "repeated call",
        content:
          "You have issued this exact call three times. It is not producing progress. Change approach, or report what is blocking you instead of retrying."
      };
      state.deps.events.onToolUpdate(draft.id, part);
      await chatStore.update(draft);
      return;
    }

    state.deps.events.onStatus("acting");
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
      const evidence = recordEvidenceText(run.id, {
        sourceUrl: evidenceUrlFor(host, targetHost, tab?.url),
        tool: part.name,
        text: outcome.content ?? ""
      });
      if (evidence.length > 0) {
        state.runState = addEvidenceIds(state.runState, evidence.map((record) => record.id));
      }
    }

    const streak = outcome.ok ? 0 : (state.failures.get(part.name) ?? 0) + 1;
    state.failures.set(part.name, streak);
    if (!outcome.ok && streak >= 3) {
      outcome.content = `${outcome.content ?? outcome.summary}\n\n${part.name} has failed ${streak} times in a row. Stop retrying it. Re-observe with page_snapshot, try a different approach, or tell the user what is blocking you.`;
    }
    if (!outcome.ok && outcome.retryable === false) {
      outcome.content = `${outcome.content ?? outcome.summary}\n\nThis failure is not retryable (${part.name}). Do not issue this call again; follow the "Next" guidance above or ask the user how to proceed.`;
    }

    part.status = outcome.ok ? "ok" : "error";
    part.outcome = outcome;
    part.finishedAt = Date.now();
    run.toolCalls += 1;

    void recordAudit({
      kind: "tool",
      name: part.name,
      detail: outcome.ok ? outcome.summary || "ok" : outcome.error || outcome.summary || "failed",
      ok: outcome.ok,
      runId: run.id,
      chatId
    }).catch(() => {});

    if (KNOWLEDGE_TOOLS.has(part.name)) {
      state.runState = setCounter(state.runState, "callsSinceKnowledge", 0);
    } else {
      state.runState = incrCounter(state.runState, "callsSinceKnowledge");
      if (
        settings.knowledgeNudge !== false &&
        countersOf(state.runState).callsSinceKnowledge >= NUDGE_EVERY &&
        !noteOf(state.runState, "nudge")
      ) {
        state.runState = setNote(
          state.runState,
          "nudge",
          "Consolidation reminder: you have made several tool calls without persisting anything. If this run taught you something durable, record it now with memory_document or a site-scoped memory_write; if it was a reusable procedure, learn it with skill_learn."
        );
      }
    }

    if (settings.vision && VISION_TOOLS.has(part.name)) {
      const data = outcome.data;
      if (data && typeof data === "object" && typeof (data as { dataUrl?: unknown }).dataUrl === "string") {
        const dataUrl = (data as { dataUrl: string }).dataUrl;
        const plan = planVisionImage(dataUrl);
        if (plan.kind === "send") {
          state.runState = setPendingVision(state.runState, {
            kind: "send",
            url: plan.url,
            detail: plan.detail,
            costNote: screenshotCostNote(plan, visionBase64Length(dataUrl))
          });
        } else {
          outcome.content = `${outcome.content ?? outcome.summary}\n\n${screenshotCostNote(plan, visionBase64Length(dataUrl))}`;
        }
      }
    }

    // Policy, provenance, evidence and vision have seen the full text; only
    // now move an oversized body into the artifact store and keep a digest.
    part.outcome = await finalizeToolResult(outcome, {
      tool: part.name,
      runId: run.id,
      sourceUrl: host ? `https://${host}` : tab?.url
    });
    if (part.outcome.artifact?.id) {
      state.runState = addArtifactIds(state.runState, [part.outcome.artifact.id]);
    }

    if (part.status === "ok" && part.name === "finish") {
      await applyFinishReport(state, draft, part);
    }

    state.deps.events.onToolUpdate(draft.id, part);
    await chatStore.update(draft);
    await runStore.save(run);
  };

  for (const segment of segments) {
    if (signal.aborted) throw new Error("Cancelled by the user.");
    if (state.finishReport) break;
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

  // A finish call in a batch ends the step; any calls the model queued after it
  // must not run and must not look pending forever.
  if (state.finishReport) {
    let skipped = false;
    for (const part of partsToRun) {
      if (part.status !== "running") continue;
      part.status = "error";
      part.finishedAt = Date.now();
      part.outcome = {
        ok: false,
        summary: "not run",
        content: "The run finished before this call ran. It was not executed."
      };
      state.deps.events.onToolUpdate(draft.id, part);
      skipped = true;
    }
    if (skipped) await chatStore.update(draft);
  }

  let lastOutcome: StepData["lastOutcome"] = null;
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
  step.lastOutcome = lastOutcome;
}
