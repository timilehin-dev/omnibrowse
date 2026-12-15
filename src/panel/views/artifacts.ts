import type { Artifact } from "../../shared/types";
import type { State } from "../store";
import { clear, h } from "../dom";
import { db } from "../../lib/db";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

export class ArtifactsView {
  readonly root: HTMLElement;
  private readonly listHost: HTMLElement;
  private readonly detailHost: HTMLElement;
  private artifacts: Artifact[] = [];
  private selectedId: string | null = null;
  private loaded = false;
  private loading = false;
  private signature = "";
  private runSignature = "";

  constructor() {
    this.listHost = h("div", { class: "list" });
    this.detailHost = h("div");

    this.root = h(
      "div",
      { class: "view-root" },
      h("div", { class: "scroller" }, this.listHost, this.detailHost)
    );

    void this.load();
  }

  update(state: State): void {
    const runSignature = state.run ? `${state.run.id}:${state.run.status}` : "";
    if (runSignature !== this.runSignature) {
      this.runSignature = runSignature;
      if (state.run?.status !== "running") void this.load();
    } else if (!this.loaded) {
      void this.load();
    }
  }

  private async load(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    try {
      const artifacts = await db.all<Artifact>("artifacts");
      artifacts.sort((a, b) => b.createdAt - a.createdAt);
      this.artifacts = artifacts;
      this.loaded = true;
      if (this.selectedId && !artifacts.some((artifact) => artifact.id === this.selectedId)) {
        this.selectedId = null;
      }
      this.signature = "";
      this.render();
    } catch {
      this.loaded = true;
      this.signature = "";
      this.render();
    } finally {
      this.loading = false;
    }
  }

  private render(): void {
    const signature = `${this.selectedId ?? ""}|${this.artifacts
      .map((artifact) => `${artifact.id}:${artifact.createdAt}:${artifact.size}`)
      .join(",")}`;
    if (signature === this.signature) return;
    this.signature = signature;

    clear(this.listHost);
    clear(this.detailHost);

    if (this.artifacts.length === 0) {
      this.listHost.append(
        h(
          "div",
          { class: "empty" },
          h("h2", { text: "No artifacts yet" }),
          h("p", { text: "Artifacts are files and text the agent produces during a run. They appear here." })
        )
      );
      return;
    }

    for (const artifact of this.artifacts) {
      this.listHost.append(this.row(artifact));
    }

    const selected = this.artifacts.find((artifact) => artifact.id === this.selectedId);
    if (selected) this.detailHost.append(this.detail(selected));
  }

  private row(artifact: Artifact): HTMLElement {
    const active = artifact.id === this.selectedId;
    return h(
      "div",
      {
        class: `list-row${active ? " active" : ""}`,
        role: "button",
        tabindex: 0,
        "aria-pressed": String(active),
        "aria-label": `Show artifact ${artifact.name}`,
        onclick: () => this.select(artifact.id),
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            this.select(artifact.id);
          }
        }
      },
      h(
        "div",
        { class: "list-main" },
        h("span", { class: "list-title", text: artifact.name }),
        h(
          "span",
          { class: "list-meta" },
          h("span", { text: artifact.kind }),
          h("span", { text: "·" }),
          h("span", { text: formatBytes(artifact.size) }),
          h("span", { text: "·" }),
          h("span", { text: formatDate(artifact.createdAt) })
        )
      )
    );
  }

  private detail(artifact: Artifact): HTMLElement {
    const text = artifact.text ?? "";
    const copy = h("button", {
      class: "btn",
      type: "button",
      text: "Copy text",
      "aria-label": `Copy the text of ${artifact.name}`
    });
    copy.disabled = text.length === 0;
    copy.addEventListener("click", () => {
      void this.copy(text, copy);
    });

    return h(
      "div",
      { class: "form" },
      h(
        "div",
        { class: "row" },
        h("div", { class: "list-main" }, h("span", { class: "list-title", text: artifact.name })),
        copy
      ),
      text
        ? h("div", { class: "prose" }, h("pre", { text }))
        : h("div", { class: "list-meta", text: "No inline text is stored for this artifact." })
    );
  }

  private select(id: string): void {
    this.selectedId = id;
    this.signature = "";
    this.render();
  }

  private async copy(text: string, button: HTMLButtonElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
    window.setTimeout(() => {
      button.textContent = "Copy text";
    }, 1500);
  }
}
