import { downloadBlob } from "./download";
import type { Message, Run, Settings } from "../shared/types";
import { redactSecrets } from "../lib/redact";
import { estimateCost, formatCost, spendCap } from "../lib/cost";

/**
 * A shareable, offline HTML report of a finished agent run.
 *
 * The builder is pure: give it the run, the chat's messages and (optionally)
 * the pricing settings and it returns a complete standalone HTML document with
 * inline CSS and no external resources, so it opens and prints in any browser
 * and is safe under the extension's content-security policy. All model and user
 * text is HTML-escaped, so a page that tried to inject markup into its own
 * report just shows it as text.
 */

/** The messages that belong to one run, in document order. */
export function runMessagesFor(run: Run, messages: Message[]): Message[] {
  return messages
    .filter((message) => message.runId === run.id)
    .sort((a, b) => a.seq - b.seq);
}

function esc(value: unknown): string {
  return redactSecrets(String(value ?? ""))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Compact, bounded JSON for a tool's arguments. */
function compactArgs(args: Record<string, unknown>): string {
  if (!args || Object.keys(args).length === 0) return "";
  try {
    const json = JSON.stringify(args);
    return json.length > 240 ? `${json.slice(0, 237)}…` : json;
  } catch {
    return "…";
  }
}

function durationLabel(startedAt: number, endedAt?: number): string {
  const end = endedAt ?? Date.now();
  const ms = Math.max(0, end - startedAt);
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} m ${Math.round(s % 60)} s`;
}

function statusClass(status: Run["status"]): string {
  switch (status) {
    case "done":
      return "done";
    case "error":
      return "error";
    case "cancelled":
      return "cancelled";
    case "budget":
    case "over-budget":
      return "budget";
    case "drift":
      return "drift";
    default:
      return "running";
  }
}

const STATUS_LABEL: Record<Run["status"], string> = {
  running: "running",
  done: "complete",
  error: "error",
  cancelled: "cancelled",
  budget: "stopped at budget",
  "over-budget": "stopped over budget",
  drift: "stopped — goal drift"
};

/**
 * Build the full standalone HTML report for a run. `settings` is optional and
 * is used only to price the tokens; when omitted the cost row reads "free".
 */
export function buildRunReport(
  run: Run,
  messages: Message[],
  settings?: Pick<Settings, "costPerMTokIn" | "costPerMTokOut" | "maxSpendPerRun">
): string {
  const rows = runMessagesFor(run, messages);
  const cost = settings ? estimateCost(settings, run.promptTokens, run.completionTokens) : 0;
  const cap = settings ? spendCap(settings) : 0;

  const steps: string[] = [];
  for (const message of rows) {
    const when = message.createdAt ? new Date(message.createdAt).toLocaleString() : "";
    for (const part of message.parts) {
      if (part.type === "text") {
        if (!part.text.trim()) continue;
        const body = part.text.replace(/\r\n/g, "\n");
        steps.push(
          `<div class="msg ${esc(message.role)}"><span class="who">${
            message.role === "user" ? "You" : run.model
          }${when ? ` <span class="when">${esc(when)}</span>` : ""}</span><pre class="text">${esc(body)}</pre></div>`
        );
      } else if (part.type === "tool") {
        const args = compactArgs(part.args);
        steps.push(
          `<div class="msg tool"><span class="who">tool · <span class="tname">${esc(part.name)}</span></span>${
            args ? `<div class="args">${esc(args)}</div>` : ""
          }<div class="tstat ${esc(part.status)}">${esc(part.status)}${
            part.outcome?.summary ? ` · ${esc(part.outcome.summary)}` : ""
          }${part.outcome?.error ? ` · ${esc(part.outcome.error)}` : ""}${
            part.outcome?.ms != null ? ` · ${Math.round(part.outcome.ms)} ms` : ""
          }</div></div>`
        );
      }
    }
  }

  const timeline = steps.length
    ? steps.join("\n")
    : '<div class="msg empty">This run left no message transcript.</div>';

  const capLine = cap > 0 ? `<span class="stat"><span class="k">Spend cap</span><span class="v">${formatCost(cap)}</span></span>` : "";

  const report = run.report;
  const outcome = report
    ? `<section><h2>Outcome</h2><div class="outcome"><p class="summary">${esc(report.summary)}</p><p class="conf conf-${esc(
        report.confidence
      )}">Confidence: ${esc(report.confidence)}</p><ul class="ev">${report.evidence
        .map((item) => `<li>${esc(item)}</li>`)
        .join("")}</ul>${
        report.next_steps?.length
          ? `<p class="lbl">Next steps</p><ul>${report.next_steps.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`
          : ""
      }${
        report.artifacts?.length
          ? `<p class="lbl">Artifacts</p><ul>${report.artifacts.map((item) => `<li><code>${esc(item)}</code></li>`).join("")}</ul>`
          : ""
      }</div></section>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OmniBrowse run report</title>
<style>
:root{--ink:#1c1f26;--muted:#68707d;--line:#e4e7ec;--bg:#f7f8fa;--card:#fff;--blue:#2563eb;--green:#15803d;--red:#b91c1c;--grey:#6b7280;--amber:#b45309;}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:28px 18px}
.wrap{max-width:820px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 28px;box-shadow:0 1px 2px rgba(16,24,40,.04)}
h1{font-size:18px;margin:0 0 2px}
.goal{font-size:15px;font-weight:600;margin:6px 0 0;color:var(--ink)}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;color:#fff}
.badge.done{background:var(--green)}.badge.error{background:var(--red)}.badge.cancelled{background:var(--grey)}.badge.budget{background:var(--amber)}.badge.running{background:var(--blue)}
.meta{color:var(--muted);font-size:12.5px;margin:10px 0 0}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px;margin:18px 0 8px}
.stat{border:1px solid var(--line);border-radius:9px;padding:8px 10px;background:var(--bg)}
.stat .k{display:block;font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.stat .v{font-size:15px;font-weight:600}
section{margin-top:20px}
section h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);border-bottom:1px solid var(--line);padding-bottom:6px;margin:0 0 10px}
.msg{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:8px;background:var(--bg)}
.msg.user{border-left:3px solid var(--blue)}
.msg.assistant{border-left:3px solid #94a3b8}
.msg.tool{border-left:3px solid #cbd5e1}
.who{font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;display:flex;gap:8px;align-items:baseline}
.who .when{font-weight:400;text-transform:none;letter-spacing:0;color:#9aa3b2}
pre.text{white-space:pre-wrap;word-break:break-word;margin:8px 0 0;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.tname{font-family:ui-monospace,Menlo,Consolas,monospace}
.args{font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;color:var(--muted);margin:6px 0 0;white-space:pre-wrap;word-break:break-word}
.tstat{font-size:12px;margin-top:6px;font-weight:600}
.tstat.ok{color:var(--green)}.tstat.error{color:var(--red)}.tstat.running{color:var(--blue)}.tstat.denied{color:var(--red)}
.empty{color:var(--muted)}
.outcome .summary{margin:0 0 6px;font-size:15px}
.outcome .conf{margin:0 0 10px;font-size:12px;font-weight:600;color:var(--muted)}
.outcome .conf.conf-high{color:var(--green)}.outcome .conf.conf-medium{color:var(--amber)}.outcome .conf.conf-low{color:var(--red)}
.outcome .lbl{margin:12px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.outcome ul{margin:0;padding-left:20px}
.foot{margin-top:22px;padding-top:12px;border-top:1px solid var(--line);color:var(--muted);font-size:11.5px}
@media print{body{background:#fff;padding:0}.wrap{border:none;box-shadow:none;max-width:none;padding:0}}
</style>
</head>
<body>
<div class="wrap">
  <h1>OmniBrowse run report <span class="badge ${statusClass(run.status)}">${STATUS_LABEL[run.status]}</span></h1>
  <p class="goal">${esc(run.goal)}</p>
  <p class="meta">Model ${esc(run.model)} · started ${new Date(run.startedAt).toLocaleString()} · ${durationLabel(run.startedAt, run.endedAt)}${run.source ? ` · source ${esc(run.source)}` : ""}</p>
  <div class="stats">
    <span class="stat"><span class="k">Steps</span><span class="v">${run.steps}</span></span>
    <span class="stat"><span class="k">Tool calls</span><span class="v">${run.toolCalls}</span></span>
    <span class="stat"><span class="k">Tokens in</span><span class="v">${run.promptTokens}</span></span>
    <span class="stat"><span class="k">Tokens out</span><span class="v">${run.completionTokens}</span></span>
    <span class="stat"><span class="k">Est. cost</span><span class="v">${formatCost(cost)}</span></span>
    ${capLine}
  </div>
  ${run.error ? `<div class="msg tool" style="border-left-color:var(--red)"><div class="tstat error">${esc(run.error)}</div></div>` : ""}
  ${outcome}
  <section><h2>Timeline</h2>${timeline}</section>
  <div class="foot">Run ${esc(run.id)} · generated ${new Date().toLocaleString()} · OmniBrowse</div>
</div>
</body>
</html>
`;
}

/** A sensible default filename for the report. */
export function runReportFilename(run: Run): string {
  const started = new Date(run.startedAt);
  const stamp = `${started.getFullYear()}${String(started.getMonth() + 1).padStart(2, "0")}${String(started.getDate()).padStart(2, "0")}`;
  const slug = run.id.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "run";
  return `omnibrowse-run-${stamp}-${slug}.html`;
}

/**
 * Build the report and trigger a browser download of it. The DOM glue lives
 * here (not in the pure builder) so the builder stays testable headlessly.
 */
export function downloadRunReport(
  run: Run,
  messages: Message[],
  settings?: Pick<Settings, "costPerMTokIn" | "costPerMTokOut" | "maxSpendPerRun">
): { filename: string; bytes: number } {
  const filename = runReportFilename(run);
  const html = buildRunReport(run, messages, settings);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  downloadBlob(blob, filename, true);
  return { filename, bytes: blob.size };
}
