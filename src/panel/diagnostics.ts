import { db } from "../lib/db";
import { redactClip, redactSecrets } from "../lib/redact";
import { searchAudit } from "../runtime/audit";
import type { Run, Settings } from "../shared/types";
import type { State as PanelState } from "./store";

/**
 * Sanitised bug-report bundle. It is deliberately a whitelist: provider keys,
 * MCP headers, URLs with query secrets and full transcripts never enter it.
 */

type DiagnosticsInput = {
  state?: PanelState;
  manifest?: { version?: string; permissions?: string[]; host_permissions?: string[] };
  now?: number;
};

function safeSettings(settings: Settings): Record<string, unknown> {
  return {
    baseUrl: redactClip(settings.baseUrl ?? "", 120),
    model: redactClip(settings.model ?? "", 80),
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    toolMode: settings.toolMode,
    maxSteps: settings.maxSteps,
    approvalMode: settings.approvalMode,
    autonomy: settings.autonomy,
    textProtocolDisabled: settings.textProtocolDisabled,
    embeddingsConfigured: Boolean(settings.embeddingsModel?.trim()),
    memoryExtraction: settings.memoryExtraction,
    skillProposal: settings.skillProposal,
    parallelToolCalls: settings.parallelToolCalls,
    knowledgeNudge: settings.knowledgeNudge,
    progressNudge: settings.progressNudge,
    planNudge: settings.planNudge,
    vision: settings.vision,
    exfiltrationGuard: settings.exfiltrationGuard !== false,
    fallbackCount: settings.fallbacks?.length ?? 0,
    routingExtractionConfigured: Boolean(settings.routing?.extraction?.trim()),
    routingCompactionConfigured: Boolean(settings.routing?.compaction?.trim()),
    extraHeadersConfigured: Boolean(settings.extraHeaders?.trim()),
    mcpServerCount: settings.mcpServers?.length ?? 0,
    costPerMTokIn: settings.costPerMTokIn,
    costPerMTokOut: settings.costPerMTokOut,
    maxSpendPerRun: settings.maxSpendPerRun,
    maxConcurrentDetached: settings.maxConcurrentDetached,
    contextBudget: settings.contextBudget ?? null
  };
}

export async function buildDiagnostics(input: DiagnosticsInput = {}): Promise<string> {
  const manifest = input.manifest ??
    (typeof chrome !== "undefined" && chrome.runtime?.getManifest
      ? (chrome.runtime.getManifest() as DiagnosticsInput["manifest"])
      : undefined);

  const [chats, messages, runs, jobs, tasks, memories, skills, sites, artifacts, audit] = await Promise.all([
    db.all("chats").catch(() => []),
    db.all("messages").catch(() => []),
    db.all<Run>("runs").catch(() => []),
    db.all("jobs").catch(() => []),
    db.all("tasks").catch(() => []),
    db.all("memories").catch(() => []),
    db.all("skills").catch(() => []),
    db.all("sites").catch(() => []),
    db.all("artifacts").catch(() => []),
    searchAudit("", 40).catch(() => [])
  ]);

  const state = input.state;
  const failures = audit.filter((entry) => !entry.ok).slice(0, 12);
  const report = {
    app: "OmniBrowse",
    kind: "diagnostics",
    generatedAt: new Date(input.now ?? Date.now()).toISOString(),
    extension: {
      version: redactClip(manifest?.version ?? "unknown", 40),
      permissions: (manifest?.permissions ?? []).map((value) => redactClip(value, 60)),
      hostPermissions: (manifest?.host_permissions ?? []).map((value) => redactClip(value, 60))
    },
    runtime: {
      ready: state?.ready ?? null,
      status: state?.status ?? "unknown",
      sending: state?.sending ?? null,
      hostError: state?.hostError ? redactClip(state.hostError, 160) : null,
      activeChatId: state?.activeChatId ? redactClip(state.activeChatId, 80) : null
    },
    settings: safeSettings(state?.settings ?? ({} as Settings)),
    counts: {
      chats: chats.length,
      messages: messages.length,
      runs: runs.length,
      jobs: jobs.length,
      tasks: tasks.length,
      memories: memories.length,
      skills: skills.length,
      sites: sites.length,
      artifacts: artifacts.length
    },
    runs: {
      running: runs.filter((run) => run.status === "running").length,
      failed: runs.filter((run) => run.status === "error").length,
      lastStatus: runs[0] ? redactClip(runs[0].status, 40) : null,
      lastError: runs[0]?.error ? redactClip(runs[0].error, 160) : null
    },
    failedTools: failures.map((entry) => ({
      at: new Date(entry.at).toISOString(),
      kind: entry.kind,
      name: redactClip(entry.name, 80),
      detail: redactClip(entry.detail, 160)
    })),
    auditEntries: audit.length,
    note: "Secrets, MCP headers, full transcripts and page text are intentionally omitted."
  };

  const json = JSON.stringify(report, null, 2);
  return redactSecrets(json.length > 64_000 ? `${json.slice(0, 63_900)}\n…[truncated]` : json);
}

/** Download the sanitised bundle as a JSON file. */
export async function downloadDiagnostics(input: DiagnosticsInput = {}): Promise<{ filename: string; bytes: number }> {
  const json = await buildDiagnostics(input);
  const blob = new Blob([json], { type: "application/json" });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const filename = `omnibrowse-diagnostics-${stamp}.json`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { filename, bytes: blob.size };
}
