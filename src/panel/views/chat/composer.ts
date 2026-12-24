// The composer: input, attachments, send and export.

import type { Artifact } from "../../../shared/types";
import { bytesToBase64, isSupportedDocument, parseDocument } from "../../../lib/documents";
import { actions, type State } from "../../store";
import { clear, h } from "../../dom";
import { downloadRunReport } from "../../report";
import { fileBadge } from "../../fileIcon";
import { commitAttachments, discardAttachments } from "../../attachmentStore";

export class Composer {
  readonly root: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly action: HTMLButtonElement;
  private readonly attachIcon: HTMLButtonElement;
  private readonly exportIcon: HTMLButtonElement;
  private readonly fileInput: HTMLInputElement;
  private readonly attachmentRow = h("div", { class: "attachment-row", hidden: true });
  private readonly attachments: Artifact[] = [];
  private busy = false;
  private lastBusy: boolean | null = null;
  private lastState: State | null = null;

  constructor() {
    this.input = h("textarea", {
      rows: 1,
      "aria-label": "Message",
      placeholder: "Ask or give an instruction…"
    });
    this.input.addEventListener("input", () => {
      this.resize();
      this.refreshSendState();
    });
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void this.submit();
      }
    });

    this.action = h("button", { class: "icon-send primary", type: "button", text: "Send" });
    this.action.addEventListener("click", () => {
      if (this.busy) actions.stop();
      else if (this.canContinue()) actions.continueRun();
      else void this.submit();
    });

    this.attachIcon = h("button", {
      class: "attach-icon",
      type: "button",
      text: "+",
      title: "Attach a document",
      "aria-label": "Attach a document"
    });
    this.attachIcon.addEventListener("click", () => this.fileInput.click());

    this.exportIcon = h("button", {
      class: "icon-export",
      type: "button",
      text: "↧",
      title: "Export this run as an HTML report",
      "aria-label": "Export report",
      hidden: true
    });
    this.exportIcon.addEventListener("click", () => {
      const state = this.lastState;
      if (!state?.run) return;
      try {
        downloadRunReport(state.run, state.messages, state.settings);
      } catch {
        /* a download failure is non-fatal */
      }
    });

    this.fileInput = h("input", {
      type: "file",
      accept: ".txt,.md,.csv,.json,.log,.docx,.xlsx,.pdf",
      hidden: true
    });
    this.fileInput.addEventListener("change", () => void this.attachFile());

    this.root = h(
      "div",
      { class: "composer" },
      this.attachmentRow,
      h(
        "div",
        { class: "composer-box" },
        h("span", { class: "composer-prompt", text: "›", "aria-hidden": "true" }),
        this.attachIcon,
        this.input,
        this.exportIcon,
        this.action
      ),
      this.fileInput
    );
  }

  update(state: State): void {
    this.lastState = state;
    const busy = state.sending || state.status !== "idle";
    if (busy !== this.lastBusy) {
      this.lastBusy = busy;
      this.busy = busy;
      this.action.className = busy ? "icon-send" : "icon-send primary";
    }
    this.action.textContent = busy ? "Stop" : this.canContinue() ? "Continue" : "Run";

    this.exportIcon.hidden = !state.run || state.messages.length === 0;
    this.input.placeholder = state.activeChatId
      ? "Reply or give the next instruction…"
      : "Ask or give an instruction…";
    this.action.disabled = !busy && !this.canContinue() && !this.input.value.trim() && this.attachments.length === 0;
  }

  focus(): void {
    this.input.focus();
  }

  setValue(value: string): void {
    this.input.value = value;
    this.resize();
    this.input.focus();
  }

  /** Read a local file in the panel gesture and store it as a local artifact. */
  private async attachFile(): Promise<void> {
    const file = this.fileInput.files?.[0];
    if (!file) return;
    this.fileInput.value = "";
    if (!isSupportedDocument(file.name)) {
      this.flash("Unsupported file — use txt, md, csv, json, log, docx, xlsx or pdf");
      return;
    }
    if (file.size > 12_000_000) {
      this.flash("File too large (12 MB limit)");
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // Verify the document is readable before accepting it, so a corrupt or
      // encrypted file fails here instead of mid-run.
      const parsed = await parseDocument(file.name, bytes);
      const artifact: Artifact = {
        id: crypto.randomUUID(),
        name: file.name,
        mime: file.type || "application/octet-stream",
        kind: parsed.format === "json" ? "json" : ["docx", "xlsx", "pdf"].includes(parsed.format) ? "file" : "text",
        size: bytes.length,
        text: parsed.text,
        base64: ["docx", "xlsx", "pdf"].includes(parsed.format) ? bytesToBase64(bytes) : undefined,
        createdAt: Date.now()
      };
      // Draft only: Clippings must not show a file until the message is sent.
      this.attachments.push(artifact);
      this.renderAttachments();
      this.refreshSendState();
      this.input.focus();
      this.resize();
      this.flash(`Attached ${file.name} · ${parsed.format}`);
    } catch (error) {
      this.flash(`Attach failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async submit(): Promise<void> {
    const text = this.input.value.trim();
    if ((!text && this.attachments.length === 0) || this.busy) return;
    const refs = this.attachments.map((artifact) => `@artifact:${artifact.id} (${artifact.name})`);
    const outgoing = [text, ...refs].filter(Boolean).join("\n");
    const pending = [...this.attachments];
    this.input.value = "";
    this.attachments.length = 0;
    this.renderAttachments();
    this.resize();
    this.refreshSendState();
    try {
      // Only a sent message commits its files to Clippings.
      await commitAttachments(pending);
      await actions.send(outgoing);
    } catch {
      await discardAttachments(pending);
      if (!this.input.value.trim()) {
        this.input.value = text;
        this.attachments.push(...pending);
        this.renderAttachments();
        this.resize();
        this.refreshSendState();
      }
    }
  }

  private renderAttachments(): void {
    clear(this.attachmentRow);
    this.attachmentRow.hidden = this.attachments.length === 0;
    for (const artifact of this.attachments) {
      const remove = h("button", {
        class: "attachment-remove",
        type: "button",
        text: "×",
        title: `Remove ${artifact.name}`,
        "aria-label": `Remove ${artifact.name}`
      });
      remove.addEventListener("click", () => {
        const index = this.attachments.findIndex((entry) => entry.id === artifact.id);
        if (index >= 0) this.attachments.splice(index, 1);
        this.renderAttachments();
        this.refreshSendState();
      });
      this.attachmentRow.append(
        h("span", { class: "attachment-chip" }, fileBadge(artifact.name), h("span", { class: "attachment-name", text: artifact.name }), remove)
      );
    }
  }

  private canContinue(): boolean {
    const run = this.lastState?.run;
    return Boolean(
      run &&
      (run.status === "budget" || run.status === "over-budget") &&
      !this.input.value.trim() &&
      this.attachments.length === 0
    );
  }

  private refreshSendState(): void {
    if (this.busy) return;
    this.action.textContent = this.canContinue() ? "Continue" : "Run";
    this.action.disabled = !this.canContinue() && !this.input.value.trim() && this.attachments.length === 0;
  }

  /** Transient feedback lives in the placeholder so no extra row is needed. */
  private flash(message: string): void {
    const original = this.input.placeholder;
    this.input.placeholder = message;
    window.setTimeout(() => {
      if (this.input.placeholder === message) this.input.placeholder = original;
    }, 2600);
  }

  private resize(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, 90)}px`;
  }
}
