import type { ToolPart } from "../../shared/types";
import { h } from "../dom";

function argSummary(part: ToolPart): string {
  for (const key of ["ref", "url", "query", "key", "condition", "direction", "tabId", "text"]) {
    const value = part.args[key];
    if (typeof value === "string" && value) return `${key}=${value.length > 34 ? `${value.slice(0, 34)}…` : value}`;
    if (typeof value === "number") return `${key}=${value}`;
  }
  return "";
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function resultText(part: ToolPart): string {
  if (part.outcome) return part.outcome.content ?? part.outcome.summary;
  if (part.status === "denied") return "Denied by the user.";
  if (part.status === "running") return "running…";
  return "No result recorded.";
}

function screenshotOf(part: ToolPart): string {
  const data = part.outcome?.data;
  if (data && typeof data === "object" && "dataUrl" in data) {
    return String((data as { dataUrl?: string }).dataUrl ?? "");
  }
  return "";
}

function statusOf(parts: ToolPart[]): "running" | "ok" | "error" | "denied" {
  if (parts.some((part) => part.status === "running")) return "running";
  if (parts.some((part) => part.status === "error")) return "error";
  if (parts.some((part) => part.status === "denied")) return "denied";
  return "ok";
}

class StepEntry {
  readonly root: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly nameEl: HTMLElement;
  private readonly argsEl: HTMLElement;
  private readonly timeEl: HTMLElement;
  private readonly resultEl: HTMLElement;
  private readonly shot: HTMLImageElement;
  private signature = "";

  constructor() {
    this.dot = h("span", { class: "dot" });
    this.nameEl = h("span", { class: "step-tool" });
    this.argsEl = h("span", { class: "step-args" });
    this.timeEl = h("span", { class: "step-time" });
    this.resultEl = h("div", { class: "step-result" });
    this.shot = h("img", { class: "tool-shot", alt: "Captured tab" });
    this.shot.hidden = true;

    this.root = h(
      "div",
      { class: "step-entry" },
      h("div", { class: "step-entry-head" }, this.dot, this.nameEl, this.argsEl, this.timeEl),
      this.resultEl,
      this.shot
    );
  }

  update(part: ToolPart): void {
    const status = part.status === "running" ? "running" : part.status;
    const ms = part.finishedAt ? part.finishedAt - part.startedAt : null;
    const image = screenshotOf(part);
    const signature = `${status}|${part.finishedAt ?? 0}|${part.outcome?.content?.length ?? 0}|${image ? "s" : ""}|${part.name}|${argSummary(part)}`;
    if (signature === this.signature) return;
    this.signature = signature;

    this.dot.className = `dot ${status}`;
    this.nameEl.textContent = part.name;
    this.argsEl.textContent = argSummary(part);
    this.timeEl.textContent = part.approval === "denied" ? "denied" : ms === null ? "" : formatMs(ms);

    const text = resultText(part);
    this.resultEl.textContent = text.length > 2000 ? `${text.slice(0, 2000)}\n…[truncated]` : text;

    if (image) {
      if (this.shot.getAttribute("src") !== image) this.shot.src = image;
      this.shot.hidden = false;
    } else {
      this.shot.hidden = true;
    }
  }
}

/**
 * One model turn's tool calls, as a single collapsible unit. Expanded while the
 * step is running, folded away once it finishes so the transcript stays readable.
 */
export class StepGroupView {
  readonly root: HTMLElement;
  private readonly head: HTMLButtonElement;
  private readonly labelEl: HTMLElement;
  private readonly summaryEl: HTMLElement;
  private readonly metaEl: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly body: HTMLElement;
  private readonly entries = new Map<string, StepEntry>();
  private open: boolean | null = null;
  private running = false;
  private order = "";
  private parts: ToolPart[] = [];
  private stepIndex = 0;

  constructor() {
    const chevron = h("span", { class: "chevron" });
    this.labelEl = h("span", { class: "step-label" });
    this.summaryEl = h("span", { class: "step-summary" });
    this.metaEl = h("span", { class: "step-meta" });
    this.dot = h("span", { class: "dot" });

    this.head = h(
      "button",
      { class: "step-head", type: "button" },
      chevron,
      this.labelEl,
      this.summaryEl,
      this.metaEl,
      this.dot
    );

    this.head.addEventListener("click", () => {
      this.open = !this.isOpen();
      this.render();
    });

    this.body = h("div", { class: "step-body" });
    this.root = h("div", { class: "step" }, this.head, this.body);
  }

  private isOpen(): boolean {
    return this.open ?? this.running;
  }

  update(parts: ToolPart[], stepIndex: number): void {
    this.parts = parts;
    this.stepIndex = stepIndex;
    this.running = parts.some((part) => part.status === "running");

    const seen = new Set<string>();
    for (const part of parts) {
      seen.add(part.callId);
      let entry = this.entries.get(part.callId);
      if (!entry) {
        entry = new StepEntry();
        this.entries.set(part.callId, entry);
      }
      entry.update(part);
    }

    for (const [id, entry] of [...this.entries]) {
      if (seen.has(id)) continue;
      entry.root.remove();
      this.entries.delete(id);
    }

    const order = parts.map((part) => part.callId).join("|");
    if (order !== this.order) {
      this.order = order;
      const nodes: HTMLElement[] = [];
      for (const part of parts) {
        const entry = this.entries.get(part.callId);
        if (entry) nodes.push(entry.root);
      }
      this.body.replaceChildren(...nodes);
    }

    this.render();
  }

  private render(): void {
    const parts = this.parts;
    if (parts.length === 0) return;

    const open = this.isOpen();
    const failures = parts.filter((part) => part.status === "error").length;
    const denials = parts.filter((part) => part.status === "denied").length;

    const finished = parts.filter((part) => part.finishedAt).map((part) => part.finishedAt as number);
    const started = parts.map((part) => part.startedAt);
    const totalMs = finished.length ? Math.max(...finished) - Math.min(...started) : null;

    this.labelEl.textContent = `Step ${this.stepIndex}`;

    if (parts.length === 1) {
      const only = parts[0] as ToolPart;
      const args = argSummary(only);
      this.summaryEl.textContent = args ? `${only.name} ${args}` : only.name;
    } else {
      this.summaryEl.textContent = `${parts.length} actions`;
    }

    const meta: string[] = [];
    if (this.running) meta.push("running");
    else if (totalMs !== null) meta.push(formatMs(totalMs));
    if (failures > 0) meta.push(`${failures} failed`);
    if (denials > 0) meta.push(`${denials} denied`);
    this.metaEl.textContent = meta.join(" · ");

    this.dot.className = `dot ${statusOf(parts)}`;
    this.body.hidden = !open;
    this.root.dataset.open = String(open);
    this.head.setAttribute("aria-expanded", String(open));
  }
}
