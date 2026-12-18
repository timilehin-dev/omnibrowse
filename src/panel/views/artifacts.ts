import { downloadBlob } from "../download";
import type { Artifact } from "../../shared/types";
import { userArtifacts } from "../../lib/artifacts";
import type { State } from "../store";
import { h } from "../dom";
import { db } from "../../lib/db";
import { base64ToBytes } from "../../lib/documents";
import { fileBadge, fileLabel } from "../fileIcon";
import { removeArtifact } from "../attachmentStore";
import { ListDetail, type ListContext } from "../components/listDetail";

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
  downloadBlob(blob, artifact.name || `artifact-${artifact.id}`);
  return true;
}

export class ArtifactsView {
  readonly root: HTMLElement;
  private readonly list: ListDetail<Artifact>;
  private artifacts: Artifact[] = [];
  private loaded = false;
  private loading = false;
  private dataSignature = "";
  private runSignature = "";

  constructor() {
    this.list = new ListDetail<Artifact>({
      rootClass: "view-root clippings",
      title: "Clippings",
      hint: "Attached and downloaded files — open to inspect, or save a copy.",
      idOf: (artifact) => artifact.id,
      signatureOf: (artifact) => `${artifact.id}:${artifact.createdAt}:${artifact.size}`,
      count: (artifacts) => `${artifacts.length} files`,
      rowClass: (_artifact, selected) => `list-row clipping-row${selected ? " active" : ""}`,
      rowAttributes: (artifact, selected) => ({ "aria-pressed": String(selected), "aria-label": `Show ${artifact.name}` }),
      rowContent: (artifact, context) => this.rowContent(artifact, context),
      detail: (artifact, context) => this.detail(artifact, context),
      empty: () =>
        h(
          "div",
          { class: "empty" },
          h("p", { text: "No clippings yet. Files you attach or the agent downloads appear here." })
        ),
      onActivate: (artifact) => this.list.select(artifact.id),
      activateKeys: ["Enter", " "],
      onDelete: (artifact) => this.remove(artifact.id)
    });
    this.root = this.list.root;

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
      const artifacts = userArtifacts(await db.all<Artifact>("artifacts"));
      artifacts.sort((a, b) => b.createdAt - a.createdAt);
      const nextSignature = artifacts
        .map((artifact) => `${artifact.id}:${artifact.createdAt}:${artifact.size}:${artifact.base64?.length ?? 0}:${artifact.text?.length ?? 0}`)
        .join(",");
      if (nextSignature === this.dataSignature && this.loaded) return;
      this.dataSignature = nextSignature;
      this.artifacts = artifacts;
      this.loaded = true;
      if (this.list.selected && !artifacts.some((artifact) => artifact.id === this.list.selected)) {
        this.list.setSelected(null);
      }
      this.render();
    } catch {
      this.loaded = true;
      this.render();
    } finally {
      this.loading = false;
    }
  }

  private render(): void {
    this.list.render(this.artifacts);
  }

  private rowContent(artifact: Artifact, context: ListContext): Array<HTMLElement | null> {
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

    const del = h("button", {
      class: `act-btn${context.confirming ? " danger" : ""}`,
      type: "button",
      text: context.confirming ? "✓" : "🗑",
      title: context.confirming ? "Click again to delete" : `Delete ${artifact.name}`,
      "aria-label": context.confirming ? `Confirm deleting ${artifact.name}` : `Delete ${artifact.name}`
    });
    del.addEventListener("click", (event) => {
      event.stopPropagation();
      context.armDelete();
    });

    return [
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
    ];
  }

  private detail(artifact: Artifact, context: ListContext): HTMLElement {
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

    const del = h("button", {
      class: `btn danger${context.confirming ? " armed" : ""}`,
      type: "button",
      text: context.confirming ? "Confirm delete" : "Delete",
      "aria-label": context.confirming ? `Confirm deleting ${artifact.name}` : `Delete ${artifact.name}`
    });
    del.addEventListener("click", () => context.armDelete());

    return h(
      "div",
      { class: "clipping-detail" },
      h(
        "div",
        { class: "clipping-detail-head" },
        fileBadge(artifact.name),
        h(
          "div",
          { class: "list-main" },
          h("span", { class: "list-title", text: artifact.name }),
          h("span", {
            class: "list-meta",
            text: `${formatBytes(artifact.size)} · ${artifact.mime || "unknown type"}${sourceHost(artifact.sourceUrl) ? ` · ${sourceHost(artifact.sourceUrl)}` : ""}`
          })
        ),
        h("div", { class: "row-actions" }, save, copy, del)
      ),
      text
        ? h("div", { class: "prose clipping-text" }, h("pre", { text }))
        : h("div", { class: "list-meta", text: "No inline text is stored for this file. Download it to open the original." })
    );
  }

  private async remove(id: string): Promise<void> {
    await removeArtifact(id);
    if (this.list.selected === id) this.list.setSelected(null);
    this.artifacts = this.artifacts.filter((artifact) => artifact.id !== id);
    this.dataSignature = "";
    this.loaded = true;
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
