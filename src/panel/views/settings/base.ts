// Shared state and actions for the Settings view.

import type { Settings } from "../../../shared/types";
import { actions, store } from "../../store";
import { clear, h } from "../../dom";
import { rpc } from "../../rpc";
import { listModels } from "../../../providers/openai";
import { exportAll, eraseAllData } from "../../exportImport";
import { SitePoliciesSection } from "./sitePolicies";

export abstract class SettingsBase {
  root!: HTMLElement;
  protected draft!: Settings;
  protected readonly note: HTMLElement = h("span", { class: "save-note" });
  protected readonly modelList: HTMLDataListElement = h("datalist", { id: "model-list" });
  protected readonly sites = new SitePoliciesSection();
  protected exportButton!: HTMLButtonElement;
  protected eraseButton!: HTMLButtonElement;
  protected lastRefresh = 0;
  protected probeButton: HTMLButtonElement | null = null;

  protected input(placeholder: string, value: string, onChange: (value: string) => void, type = "text"): HTMLInputElement {
    const input = h("input", { type, placeholder, value, spellcheck: false });
    input.addEventListener("input", () => onChange(input.value));
    return input;
  }

  protected checkbox(id: string, checked: boolean, onChange: (value: boolean) => void): HTMLInputElement {
    const input = h("input", { type: "checkbox", id, checked });
    input.addEventListener("change", () => onChange(input.checked));
    return input;
  }

  protected number(id: string, value: number, min: number, max: number, step: number, onChange: (value: number) => void): HTMLInputElement {
    const input = h("input", { id, type: "number", value: String(value), min: String(min), max: String(max), step: String(step) });
    input.addEventListener("input", () => {
      const parsed = Number(input.value);
      if (Number.isFinite(parsed)) onChange(parsed);
    });
    return input;
  }

  protected select(id: string, options: Array<[string, string]>, value: string, onChange: (value: string) => void): HTMLSelectElement {
    const select = h("select", { id });
    for (const [optionValue, label] of options) {
      const option = h("option", { value: optionValue, text: label });
      select.append(option);
    }
    select.value = value;
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  protected field(label: string, control: HTMLElement, help = "", extra?: HTMLElement | null): HTMLElement {
    return h(
      "div",
      { class: "field" },
      h("label", { text: label }),
      control,
      help ? h("span", { class: "help", text: help }) : null,
      extra ?? null
    );
  }

  protected checkField(label: string, control: HTMLElement, text: string, help: string): HTMLElement {
    return this.field(label, h("label", { class: "check-label" }, control, h("span", { text })), help);
  }

  protected async probe(): Promise<void> {
    if (!this.probeButton) return;
    this.probeButton.disabled = true;
    this.probeButton.textContent = "Testing…";
    this.note.className = "save-note";
    this.note.textContent = "Contacting the endpoint…";

    try {
      const ids = await listModels(this.draft.baseUrl, this.draft.apiKey);
      this.modelList.replaceChildren(...ids.map((id) => h("option", { value: id })));
      this.note.className = "save-note ok";
      this.note.textContent = ids.length ? `Reachable — ${ids.length} models.` : "Reachable, but no models were listed.";
    } catch (error) {
      this.note.className = "save-note error";
      this.note.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.probeButton.disabled = false;
      this.probeButton.textContent = "Test & list models";
    }
  }

  protected async save(): Promise<void> {
    if (!this.draft.baseUrl.trim()) {
      this.note.className = "save-note error";
      this.note.textContent = "A base URL is required.";
      return;
    }
    await actions.saveSettings(this.draft);
    this.note.className = "save-note ok";
    this.note.textContent = "Saved.";
  }

  protected async exportData(): Promise<void> {
    this.exportButton.disabled = true;
    this.note.className = "save-note";
    this.note.textContent = "Preparing the export…";
    try {
      const { filename, bytes } = await exportAll();
      this.note.className = "save-note ok";
      this.note.textContent = `Exported ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB).`;
    } catch (error) {
      this.note.className = "save-note error";
      this.note.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.exportButton.disabled = false;
    }
  }

  protected async eraseData(): Promise<void> {
    const confirmText = window.confirm(
      "Erase ALL OmniBrowse data in this browser — chats, runs, jobs, tasks, memories, skills, site policies and documents?\n\nYour provider settings (base URL, model, API key) are kept.\n\nThis cannot be undone. Export your data first if you want a copy."
    );
    if (!confirmText) return;

    this.eraseButton.disabled = true;
    this.note.className = "save-note";
    this.note.textContent = "Erasing…";
    try {
      const result = await eraseAllData();
      this.draft = { ...store.get().settings };
      await actions.init();
      this.note.className = "save-note ok";
      this.note.textContent = `Erased ${result.removed} record${result.removed === 1 ? "" : "s"} across ${result.storesCleared} stores. Settings kept.`;
    } catch (error) {
      this.note.className = "save-note error";
      this.note.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.eraseButton.disabled = false;
    }
  }

  update(): void {
    // The form owns its own draft. Site policies can also change from chat, so
    // refresh them at a low rate while this view is visible.
    const now = Date.now();
    if (now - this.lastRefresh < 2000) return;
    this.lastRefresh = now;
    void this.sites.refresh().catch(() => undefined);
  }
}

