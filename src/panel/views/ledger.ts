import { clear, h } from "../dom";
import { db } from "../../lib/db";
import type { Job, Memory, Skill } from "../../shared/types";
import type { State } from "../store";
import { searchAudit, type AuditEntry } from "../../runtime/audit";

export type LedgerTone = "ok" | "fail" | "on" | "off";

export type LedgerItem = {
  label: string;
  meta: string;
  /** Full text for hover when label/meta are truncated. */
  title?: string;
  tone?: LedgerTone;
  chip?: string;
};

export type LedgerSection = {
  key: string;
  title: string;
  items: LedgerItem[];
};

export type LedgerData = {
  memories: Memory[];
  skills: Skill[];
  jobs: Job[];
  audit: AuditEntry[];
};

const SECTION_LIMIT = 5;

function when(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
  const date = new Date(timestamp);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** Short label for a memory scope: global, a host, or a project. */
export function scopeLabel(scope: string): string {
  if (scope === "global" || !scope) return "global";
  if (scope.startsWith("site:")) return scope.slice(5);
  if (scope.startsWith("project:")) return `project ${scope.slice(8)}`;
  return scope;
}

/**
 * Turn raw ledger rows into quiet, grouped sections. Empty sections are dropped
 * and each section is ordered so the most useful entries sit on top.
 */
export function buildLedgerSections(data: LedgerData): LedgerSection[] {
  const memories: LedgerItem[] = [...data.memories]
    .sort((a, b) => b.strength - a.strength || b.lastUsedAt - a.lastUsedAt)
    .map((memory) => ({
      label: memory.text,
      meta:
        memory.lastUsedAt > memory.createdAt
          ? `strength ${memory.strength.toFixed(1)} · used ${when(memory.lastUsedAt)}`
          : `strength ${memory.strength.toFixed(1)} · saved ${when(memory.createdAt)}`,
      title: `${memory.text} — ${scopeLabel(memory.scope)}`,
      chip: scopeLabel(memory.scope)
    }));

  const skills: LedgerItem[] = [...data.skills]
    .sort((a, b) => b.uses - a.uses || b.updatedAt - a.updatedAt)
    .map((skill) => ({
      label: skill.name,
      meta: `${skill.description || "No description"} · used ${skill.uses}×`,
      title: `${skill.name} — ${skill.description || "No description"}`
    }));

  const jobs: LedgerItem[] = [...data.jobs]
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER))
    .map((job) => ({
      label: job.name,
      meta: [
        job.enabled ? "enabled" : "paused",
        job.lastStatus ? `last ${job.lastStatus}` : "never ran",
        job.nextRunAt ? `next ${when(job.nextRunAt)}` : ""
      ]
        .filter(Boolean)
        .join(" · "),
      title: job.prompt,
      tone: job.enabled ? "on" : "off"
    }));

  const audit: LedgerItem[] = data.audit.map((entry) => ({
    label: entry.name,
    meta: `${entry.kind} · ${entry.detail || (entry.ok ? "ok" : "failed")} · ${when(entry.at)}`,
    title: `${entry.name} — ${entry.detail}`,
    tone: entry.ok ? "ok" : "fail"
  }));

  return [
    { key: "memories", title: "Memories", items: memories },
    { key: "skills", title: "Skills", items: skills },
    { key: "schedules", title: "Schedules", items: jobs },
    { key: "recent", title: "Recent actions", items: audit }
  ].filter((section) => section.items.length > 0);
}

/** The Memory Ledger notebook: durable memories, skills, schedules and recent actions. */
export class LedgerView {
  readonly root: HTMLElement;
  private readonly counts = h("span", { class: "desk-mono", text: "" });
  private readonly sections = h("div", { class: "ledger-sections" });
  private signature = "";
  private data: LedgerData = { memories: [], skills: [], jobs: [], audit: [] };
  private readonly expanded = new Set<string>();

  constructor() {
    this.root = h(
      "div",
      { class: "view-root ledger-view" },
      h(
        "div",
        { class: "view-head" },
        h(
          "div",
          {},
          h("h2", { class: "view-title", text: "Memory Ledger" }),
          h("p", { class: "view-hint", text: "What the agent remembers, learned and scheduled." })
        ),
        this.counts
      ),
      h("div", { class: "scroller" }, this.sections)
    );
  }

  async refresh(): Promise<void> {
    const [memories, skills, jobs, audit] = await Promise.all([
      db.all<Memory>("memories").catch(() => [] as Memory[]),
      db.all<Skill>("skills").catch(() => [] as Skill[]),
      db.all<Job>("jobs").catch(() => [] as Job[]),
      searchAudit("", 12).catch(() => [] as AuditEntry[])
    ]);
    const signature = JSON.stringify([
      memories.map((m) => `${m.id}:${m.strength.toFixed(2)}:${m.lastUsedAt}`),
      skills.map((s) => `${s.id}:${s.uses}:${s.updatedAt}`),
      jobs.map((j) => `${j.id}:${j.lastStatus}:${j.enabled}:${j.nextRunAt ?? 0}`),
      audit.map((entry) => entry.id)
    ]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.data = { memories, skills, jobs, audit };
    this.render();
  }

  private render(): void {
    clear(this.sections);
    const sections = buildLedgerSections(this.data);
    const total = sections.reduce((sum, section) => sum + section.items.length, 0);
    this.counts.textContent = `${total} entr${total === 1 ? "y" : "ies"}`;

    if (sections.length === 0) {
      this.sections.append(
        h("div", { class: "empty" }, h("p", { text: "Nothing saved yet. Memories, skills and schedules the agent keeps will appear here." }))
      );
      return;
    }

    for (const section of sections) {
      const expanded = this.expanded.has(section.key);
      const visible = expanded ? section.items.slice(0, 60) : section.items.slice(0, SECTION_LIMIT);
      const group = h("div", { class: "ledger-group" });
      for (const item of visible) group.append(this.item(item));

      const hidden = section.items.length - SECTION_LIMIT;
      if (hidden > 0) {
        const more = h("button", {
          class: "ledger-more",
          type: "button",
          text: expanded ? "Show less" : `Show ${hidden} more`,
          "aria-expanded": String(expanded),
          "aria-label": expanded ? `Collapse ${section.title}` : `Show all ${section.title}`
        });
        more.addEventListener("click", () => {
          if (this.expanded.has(section.key)) this.expanded.delete(section.key);
          else this.expanded.add(section.key);
          this.render();
        });
        group.append(more);
      }

      this.sections.append(
        h(
          "section",
          { class: "ledger-section" },
          h(
            "div",
            { class: "ledger-section-head" },
            h("h3", { class: "ledger-section-title", text: section.title }),
            h("span", { class: "ledger-count", text: String(section.items.length) })
          ),
          group
        )
      );
    }
  }

  private item(item: LedgerItem): HTMLElement {
    const lead = item.chip
      ? h("span", { class: "ledger-chip", text: item.chip, title: item.chip })
      : item.tone
        ? h("span", { class: `ledger-dot ${item.tone}`, "aria-hidden": "true" })
        : null;
    return h(
      "div",
      { class: "ledger-item" },
      lead,
      h(
        "div",
        { class: "list-main" },
        h("span", { class: "list-title", text: item.label, title: item.title ?? item.label }),
        h("span", { class: "list-meta", text: item.meta, title: item.meta })
      )
    );
  }

  update(_state: State): void {
    /* The notebook refreshes itself on the app's timer. */
  }
}
