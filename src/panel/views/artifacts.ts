import type { Artifact } from "../../shared/types";
import type { State } from "../store";
import { clear, h } from "../dom";
import { db } from "../../lib/db";
import { base64ToBytes } from "../../lib/documents";
import { fileBadge, fileLabel } from "../fileIcon";
import { removeArtifact } from "../attachmentStore";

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

function sourceHost(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** Rebuild the original file from stored bytes, or from stored text. */
export function artifactBlob(artifact: Artifact): Blob | null {
  if (artifact.base64) {
    try {
      const bytes = base64ToBytes(artifact.base64);
      return new Blob([bytes as BlobPart], { type: artifact.mime || "application/octet-stream" });
    } catch {
      return null;
    }
  }
  if (artifact.text !== undefined) {
    return new Blob([artifact.text], { type: artifact.mime || "text/plain;charset=utf-8" });
  }
  return null;
}

export function downloadArtifact(artifact: Artifact): boolean {
  const blob = artifactBlob(artifact);
  if (!blob) return false;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = artifact.name || `artifact-${artifact.id}`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

export class ArtifactsView {
  readonly root: HTMLElement;
  private readonly listHost: HTMLElement;
  private readonly detailHost: HTMLElement;
  private readonly count = h("span", { class: "desk-mono", text: "" });
  private artifacts: Artifact[] = [];
  private selectedId: string | null = null;
  private loaded = false;
  private loading = false;
  private signature = "";
  private dataSignature = "";
  private runSignature = "";
  private pendingDelete: string | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.listHost = h("div", { class: "list" });
    this.detailHost = h("div");

    this.root = h(
      "div",
      { class: "view-root clippings" },
      h(
        "div",
        { class: "view-head" },
        h("div", {}, h("h2", { class: "view-title", text: "Clippings" }), h("p", { class: "view-hint", text: "Attached and downloaded files — open to inspect, or save a copy." })),
        this.count
      ),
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

  /** Called on the app timer so newly attached or downloaded files appear. */
  async refresh(): Promise<void> {
    await this.load();
  }

  private async load(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    try {
      const artifacts = await db.all<Artifact>("artifacts");
      artifacts.sort((a, b) => b.createdAt - a.createdAt);
      const nextSignature = artifacts
        .map((artifact) => `${artifact.id}:${artifact.createdAt}:${artifact.size}:${artifact.base64?.length ?? 0}:${artifact.text?.length ?? 0}`)
        .join(",");
      if (nextSignature === this.dataSignature && this.loaded) return;
      this.dataSignature = nextSignature;
      this.artifacts = artifacts;
      this.loaded = true;
      if (this.selectedId && !artifacts.some((artifact) => artifact.id === this.selectedId)) {
        this.selectedId = null;
      }
      if (this.pendingDelete && !artifacts.some((artifact) => artifact.id === this.pendingDelete)) {
        this.pendingDelete = null;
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
    const signature = `${this.selectedId ?? ""}|${this.pendingDelete ?? ""}|${this.artifacts
      .map((artifact) => `${artifact.id}:${artifact.createdAt}:${artifact.size}`)
      .join(",")}`;
    if (signature === this.signature) return;
    this.signature = signature;
    this.count.textContent = `${this.artifacts.length} files`;

    clear(this.listHost);
    clear(this.detailHost);

    if (this.artifacts.length === 0) {
      this.listHost.append(
        h(
          "div",
          { class: "empty" },
          h("p", { text: "No clippings yet. Files you attach or the agent downloads appear here." })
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
    const download = h("button", {
      class: "icon-btn small",
      type: "button",
      text: "↧",
      title: `Download ${artifact.name}`,
      "aria-label": `Download ${artifact.name}`
    });
    download.disabled = artifactBlob(artifact) === null;
    download.addEventListener("click", (event) => {
      event.stopPropagation();
      downloadArtifact(artifact);
    });

    const meta = [fileLabel(artifact.name), formatBytes(artifact.size), formatDate(artifact.createdAt)];
    const host = sourceHost(artifact.sourceUrl);
    if (host) meta.push(host);

    const confirming = this.pendingDelete === artifact.id;
    const del = h("button", {
      class: `act-btn${confirming ? " danger" : ""}`,
      type: "button",
      text: confirming ? "✓" : "🗑",
      title: confirming ? "Click again to delete" : `Delete ${artifact.name}`,
      "aria-label": confirming ? `Confirm deleting ${artifact.name}` : `Delete ${artifact.name}`
    });
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      this.armDelete(artifact.id);
    });

    return h(
      "div",
      {
        class: `list-row clipping-row${active ? " active" : ""}`,
        role: "button",
        tabindex: 0,
        "aria-pressed": String(active),
        "aria-label": `Show ${artifact.name}`,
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
        { class: "clipping-main" },
        fileBadge(artifact.name),
        h(
          "div",
          { class: "list-main" },
          h("span", { class: "list-title", text: artifact.name, title: artifact.name }),
          h("span", { class: "list-meta", text: meta.join(" · ") })
        )
      ),
      h("div", { class: "row-actions" }, download, del)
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

    const save = h("button", {
      class: "btn",
      type: "button",
      text: "Download",
      "aria-label": `Download ${artifact.name}`
    });
    save.disabled = artifactBlob(artifact) === null;
    save.addEventListener("click", () => {
      downloadArtifact(artifact);
    });

    const confirming = this.pendingDelete === artifact.id;
    const del = h("button", {
      class: `btn danger${confirming ? " armed" : ""}`,
      type: "button",
      text: confirming ? "Confirm delete" : "Delete",
      "aria-label": confirming ? `Confirm deleting ${artifact.name}` : `Delete ${artifact.name}`
    });
    del.addEventListener("click", () => this.armDelete(artifact.id));

    return h(
      "div",
      { class: "clipping-detail" },
      h(
        "div",
        { class: "clipping-detail-head" },
        fileBadge(artifact.name),
        h("div", { class: "list-main" }, h("span", { class: "list-title", text: artifact.name }), h("span", { class: "list-meta", text: `${formatBytes(artifact.size)} · ${artifact.mime || "unknown type"}${sourceHost(artifact.sourceUrl) ? ` · ${sourceHost(artifact.sourceUrl)}` : ""}` })),
        h("div", { class: "row-actions" }, save, copy, del)
      ),
      text
        ? h("div", { class: "prose clipping-text" }, h("pre", { text }))
        : h("div", { class: "list-meta", text: "No inline text is stored for this file. Download it to open the original." })
    );
  }

  private select(id: string): void {
    this.selectedId = id;
    this.signature = "";
    this.render();
  }

  /** Two-step delete: the first click arms, the second within 3s removes. */
  private armDelete(id: string): void {
    if (this.deleteTimer) clearTimeout(this.deleteTimer);
    if (this.pendingDelete === id) {
      this.pendingDelete = null;
      this.deleteTimer = null;
      void this.remove(id);
      return;
    }
    this.pendingDelete = id;
    this.deleteTimer = setTimeout(() => {
      this.pendingDelete = null;
      this.deleteTimer = null;
      this.signature = "";
      this.render();
    }, 3000);
    this.signature = "";
    this.render();
  }

  private async remove(id: string): Promise<void> {
    await removeArtifact(id);
    if (this.selectedId === id) this.selectedId = null;
    this.artifacts = this.artifacts.filter((artifact) => artifact.id !== id);
    this.dataSignature = "";
    this.loaded = true;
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
