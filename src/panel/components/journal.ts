import { h } from "../dom";
import type { State } from "../store";
import type { ToolPart } from "../../shared/types";

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function clip(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Collapsible live tool log in the panel footer. */
export class Journal {
  readonly root: HTMLElement;
  private readonly list = h("ol", { class: "journal-list" });
  private readonly toggle: HTMLButtonElement;
  private readonly footTool = h("span", { class: "foot-tool", text: "idle" });
  private readonly footMeta = h("span", { class: "desk-mono", text: "" });
  private signature = "";
  private open = false;

  constructor() {
    this.toggle = h("button", { class: "journal-toggle", type: "button", text: "Agent journal", "aria-expanded": "false" });
    this.toggle.addEventListener("click", () => this.setOpen(!this.open));
    this.root = h(
      "section",
      { class: "journal" },
      h("div", { class: "journal-head" }, this.toggle, this.footMeta),
      h("div", { class: "journal-body" }, this.list),
      h("footer", { class: "console" }, h("span", { class: "console-tag", text: "LIVE TOOL" }), this.footTool)
    );
    this.setOpen(false);
  }

  private setOpen(open: boolean): void {
    this.open = open;
    this.root.classList.toggle("open", open);
    this.toggle.setAttribute("aria-expanded", String(open));
  }

  update(state: State): void {
    const entries: Array<{ at: number; label: string; detail: string; status: string }> = [];
    for (const message of state.messages) {
      for (const part of message.parts) {
        if (part.type !== "tool") continue;
        const tool = part as ToolPart;
        entries.push({
          at: tool.startedAt || message.createdAt,
          label: tool.name,
          detail: tool.outcome?.summary ?? tool.status,
          status: tool.status
        });
      }
    }
    entries.sort((a, b) => b.at - a.at);
    const next = `${entries.length}:${entries[0]?.at ?? 0}:${entries[0]?.detail ?? ""}`;
    if (next === this.signature) return;
    this.signature = next;

    this.list.replaceChildren();
    if (entries.length === 0) {
      this.list.append(h("li", { class: "empty", text: "No tool activity in this desk yet." }));
    }
    for (const entry of entries.slice(0, 8)) {
      this.list.append(
        h(
          "li",
          { class: `journal-entry ${entry.status}` },
          h("div", { class: "journal-row" }, h("span", { class: "desk-mono", text: clock(entry.at) }), h("span", { class: "journal-tool", text: entry.label })),
          h("span", { class: "journal-detail", text: clip(entry.detail, 100) })
        )
      );
    }

    const latest = entries[0];
    this.footTool.textContent = latest ? `${latest.label} · ${latest.detail}` : "idle";
    this.footMeta.textContent = latest ? clock(latest.at) : "live";
  }
}
