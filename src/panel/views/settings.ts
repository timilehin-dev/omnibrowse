import type { Settings, SitePolicy } from "../../shared/types";
import { actions, store } from "../store";
import { clear, h } from "../dom";
import { rpc } from "../rpc";
import { listModels } from "../../providers/openai";
import {
  formatFallbacks, parseFallbacks, formatMcpServers, parseMcpServers, formatHeaders, parseHeaders
} from "../../lib/providers-text";
import { exportAll, eraseAllData } from "../exportImport";

function policySelect(label: string): HTMLSelectElement {
  const select = h("select", { "aria-label": label });
  for (const value of ["allow", "ask", "block"]) {
    select.append(h("option", { value, text: value }));
  }
  return select;
}

class SitePoliciesSection {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly hostInput: HTMLInputElement;
  private readonly policySelect: HTMLSelectElement;
  private signature = "";

  constructor() {
    this.list = h("div", { class: "site-list" });
    this.hostInput = h("input", { placeholder: "example.com", "aria-label": "Site host" });
    this.policySelect = policySelect("Policy for the new host");
    this.policySelect.value = "ask";

    const add = h("button", {
      class: "btn",
      type: "button",
      text: "Add",
      onclick: () => {
        const host = this.hostInput.value.trim();
        if (!host) return;
        void rpc("site.policy.set", { host, policy: this.policySelect.value }).then(() => {
          this.hostInput.value = "";
          this.signature = "";
          return this.refresh();
        });
      }
    });

    this.root = h(
      "div",
      { class: "field" },
      h("label", { text: "Site policies" }),
      h("span", {
        class: "help",
        text: "block refuses all automation before any page tool runs. ask requires approval; unattended runs are denied when nobody answers."
      }),
      this.list,
      h("div", { class: "row" }, this.hostInput, this.policySelect, add)
    );
  }

  async refresh(): Promise<void> {
    const { policies } = await rpc<{ policies: SitePolicy[] }>("site.policy.list");
    const signature = policies.map((row) => `${row.host}:${row.policy}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    clear(this.list);

    for (const row of policies) {
      const select = policySelect(`Policy for ${row.host}`);
      select.value = row.policy;
      select.addEventListener("change", () => {
        void rpc("site.policy.set", { host: row.host, policy: select.value }).then(() => {
          this.signature = "";
          return this.refresh();
        });
      });
      const remove = h("button", {
        class: "icon-btn",
        type: "button",
        title: "Remove policy",
        text: "Remove",
        onclick: () => {
          void rpc("site.policy.delete", { host: row.host }).then(() => {
            this.signature = "";
            return this.refresh();
          });
        }
      });
      this.list.append(h("div", { class: "site-row" }, h("span", { class: "site-host", text: row.host }), select, remove));
    }
  }
}

export class SettingsView {
  readonly root: HTMLElement;
  private draft: Settings;
  private readonly note: HTMLElement;
  private readonly modelList: HTMLDataListElement;
  private readonly sites = new SitePoliciesSection();
  private readonly exportButton: HTMLButtonElement;
  private readonly eraseButton: HTMLButtonElement;
  private lastRefresh = 0;
  private probeButton: HTMLButtonElement | null = null;

  constructor() {
    this.draft = { ...store.get().settings };
    this.note = h("span", { class: "save-note" });
    this.modelList = h("datalist", { id: "model-list" });

    const baseUrl = this.input("https://api.openai.com/v1", this.draft.baseUrl, (value) => (this.draft.baseUrl = value));
    const apiKey = this.input("sk-…", this.draft.apiKey, (value) => (this.draft.apiKey = value), "password");
    const model = this.input("gpt-4o-mini", this.draft.model, (value) => (this.draft.model = value));
    model.setAttribute("list", "model-list");

    this.probeButton = h("button", {
      class: "btn",
      type: "button",
      text: "Test & list models",
      onclick: () => void this.probe()
    });

    this.exportButton = h("button", {
      class: "btn",
      type: "button",
      text: "Export data",
      "aria-label": "Export all OmniBrowse data as a JSON file",
      onclick: () => void this.exportData()
    });
    this.eraseButton = h("button", {
      class: "btn danger",
      type: "button",
      text: "Erase all data",
      "aria-label": "Erase all OmniBrowse data from this browser",
      onclick: () => void this.eraseData()
    });

    const temperature = this.number("temperature", this.draft.temperature, 0, 2, 0.1, (value) => {
      this.draft.temperature = value;
    });
    const maxTokens = this.number("maxTokens", this.draft.maxTokens, 256, 32768, 256, (value) => {
      this.draft.maxTokens = value;
    });
    const maxSteps = this.number("maxSteps", this.draft.maxSteps, 1, 200, 1, (value) => {
      this.draft.maxSteps = value;
    });

    const toolMode = this.select(
      "toolMode",
      [
        ["auto", "Auto — native tools, fall back to text protocol"],
        ["native", "Native only — OpenAI-style tool calls"],
        ["text", "Text protocol — for models without tool support"]
      ],
      this.draft.toolMode,
      (value) => {
        this.draft.toolMode = value as Settings["toolMode"];
      }
    );

    const approvalMode = this.select(
      "approvalMode",
      [
        ["ask", "Ask before irreversible actions"],
        ["allow-all", "Never ask"]
      ],
      this.draft.approvalMode,
      (value) => {
        this.draft.approvalMode = value as Settings["approvalMode"];
      }
    );

    const autonomy = this.select(
      "autonomy",
      [
        ["strict", "Strict — unattended runs never do anything destructive"],
        ["standard", "Standard — unattended destructive actions time out and are denied"],
        ["full", "Full — unattended runs may do anything"]
      ],
      this.draft.autonomy,
      (value) => {
        this.draft.autonomy = value as Settings["autonomy"];
      }
    );

    const exfiltrationGuard = h("input", {
      type: "checkbox",
      id: "exfiltrationGuard",
      checked: this.draft.exfiltrationGuard !== false
    });
    exfiltrationGuard.addEventListener("change", () => {
      this.draft.exfiltrationGuard = exfiltrationGuard.checked;
    });

    const memoryExtraction = h("input", {
      type: "checkbox",
      id: "memoryExtraction",
      checked: this.draft.memoryExtraction !== false
    });
    memoryExtraction.addEventListener("change", () => {
      this.draft.memoryExtraction = memoryExtraction.checked;
    });

    const skillProposal = h("input", {
      type: "checkbox",
      id: "skillProposal",
      checked: this.draft.skillProposal !== false
    });
    skillProposal.addEventListener("change", () => {
      this.draft.skillProposal = skillProposal.checked;
    });

    const parallelToolCalls = h("input", {
      type: "checkbox",
      id: "parallelToolCalls",
      checked: this.draft.parallelToolCalls !== false
    });
    parallelToolCalls.addEventListener("change", () => {
      this.draft.parallelToolCalls = parallelToolCalls.checked;
    });

    const knowledgeNudge = h("input", {
      type: "checkbox",
      id: "knowledgeNudge",
      checked: this.draft.knowledgeNudge !== false
    });
    knowledgeNudge.addEventListener("change", () => {
      this.draft.knowledgeNudge = knowledgeNudge.checked;
    });

    const progressNudge = h("input", {
      type: "checkbox",
      id: "progressNudge",
      checked: this.draft.progressNudge !== false
    });
    progressNudge.addEventListener("change", () => {
      this.draft.progressNudge = progressNudge.checked;
    });

    const planNudge = h("input", {
      type: "checkbox",
      id: "planNudge",
      checked: this.draft.planNudge !== false
    });
    planNudge.addEventListener("change", () => {
      this.draft.planNudge = planNudge.checked;
    });

    const vision = h("input", {
      type: "checkbox",
      id: "vision",
      checked: this.draft.vision === true
    });
    vision.addEventListener("change", () => {
      this.draft.vision = vision.checked;
    });

    const fallbacksInput = h("textarea", {
      rows: 3,
      id: "fallbacks",
      "aria-label": "Fallback providers",
      placeholder: "https://api.deepseek.com/v1 | deepseek-chat | sk-key"
    });
    fallbacksInput.value = formatFallbacks(this.draft.fallbacks);
    fallbacksInput.addEventListener("change", () => {
      this.draft.fallbacks = parseFallbacks(fallbacksInput.value, this.draft.apiKey);
    });

    const mcpInput = h("textarea", {
      rows: 3,
      id: "mcpServers",
      "aria-label": "MCP servers",
      placeholder: "my-server | https://mcp.example.com/mcp | Authorization:Bearer xyz"
    });
    mcpInput.value = formatMcpServers(this.draft.mcpServers);
    mcpInput.addEventListener("change", () => {
      this.draft.mcpServers = parseMcpServers(mcpInput.value);
    });

    const extractionModel = this.input("", this.draft.routing?.extraction ?? "", (value) => {
      this.draft.routing = { ...(this.draft.routing ?? {}), extraction: value };
    });
    const compactionModel = this.input("", this.draft.routing?.compaction ?? "", (value) => {
      this.draft.routing = { ...(this.draft.routing ?? {}), compaction: value };
    });
    const driftModel = this.input("", this.draft.routing?.drift ?? "", (value) => {
      this.draft.routing = { ...(this.draft.routing ?? {}), drift: value };
    });

    const headersInput = h("textarea", {
      rows: 2,
      id: "extraHeaders",
      "aria-label": "Provider request headers",
      placeholder: "Anthropic-Beta: prompt-caching-2024-07-31"
    });
    headersInput.value = formatHeaders(this.draft.extraHeaders ? parseHeaders(this.draft.extraHeaders) : {});
    if (!headersInput.value && this.draft.extraHeaders) headersInput.value = this.draft.extraHeaders;
    headersInput.addEventListener("change", () => {
      this.draft.extraHeaders = headersInput.value;
    });

    const costIn = this.number("costPerMTokIn", this.draft.costPerMTokIn, 0, 1000, 0.01, (value) => {
      this.draft.costPerMTokIn = value;
    });
    const costOut = this.number("costPerMTokOut", this.draft.costPerMTokOut, 0, 1000, 0.01, (value) => {
      this.draft.costPerMTokOut = value;
    });
    const spendCap = this.number("maxSpendPerRun", this.draft.maxSpendPerRun, 0, 1000, 0.01, (value) => {
      this.draft.maxSpendPerRun = value;
    });
    const maxDetached = this.number("maxConcurrentDetached", this.draft.maxConcurrentDetached, 1, 8, 1, (value) => {
      this.draft.maxConcurrentDetached = value;
    });

    this.root = h(
      "div",
      { class: "view-root" },
      h(
        "div",
        { class: "scroller" },
        h(
          "div",
          { class: "form" },
          h("div", { class: "section-title", text: "Model endpoint" }),
          this.field("Base URL", baseUrl, "Any OpenAI-compatible endpoint. /chat/completions is appended automatically."),
          this.field("API key", apiKey, "Stored locally in this browser profile. Never synced."),
          this.field("Model", model, "", this.probeButton),
          this.modelList,
          h(
            "div",
            { class: "field-row" },
            this.field("Temperature", temperature),
            this.field("Max output tokens", maxTokens)
          ),

          h("div", { class: "section-title", text: "Agent" }),
          this.field("Tool calling", toolMode),
          h("div", { class: "field-row" }, this.field("Max steps per run", maxSteps), this.field("Approvals", approvalMode)),
          this.field(
            "Unattended autonomy",
            autonomy,
            "Applies to scheduled jobs and detached tasks, which run without the panel open."
          ),
          this.field(
            "Suggest memories after runs",
            h("label", { class: "check-label" }, memoryExtraction, h("span", { text: "Ask before saving durable memories a run learned" })),
            "After a finished run, OmniBrowse proposes a few memories to remember. You save or dismiss each — nothing is stored automatically."
          ),
          this.field(
            "Suggest skills after complex runs",
            h("label", { class: "check-label" }, skillProposal, h("span", { text: "Ask before saving a reusable procedure from a long or corrected run" })),
            "When a run takes five or more tool calls, recovers from an error, or follows a user correction, OmniBrowse offers to save it as a skill. Nothing is saved until you confirm."
          ),
          this.field(
            "Run independent reads in parallel",
            h("label", { class: "check-label" }, parallelToolCalls, h("span", { text: "Independent read-only tool calls in one step run as a concurrent wave" })),
            "A step that issues several independent read-only calls runs them concurrently (4 at a time) instead of one by one. Writes and approval-gated calls stay strictly ordered."
          ),
          this.field(
            "Consolidation nudges",
            h("label", { class: "check-label" }, knowledgeNudge, h("span", { text: "Prompt the agent to persist knowledge mid-run when it has gone quiet on memory and skills" })),
            "Every 8 tool calls, if the agent has not written a durable note or learned a skill recently, one line reminds it to consolidate. Keeps the standing documents current instead of only at the end of a run."
          ),
          this.field(
            "Progress checks",
            h("label", { class: "check-label" }, progressNudge, h("span", { text: "Ask the agent to restate the goal and its position every few steps" })),
            "Every 6 steps the agent restates the goal, what it has done, and what remains — then continues or re-plans. Kills the long-run drift where a task quietly solves a different problem than the one it started."
          ),
          this.field(
            "Sub-goal plans",
            h("label", { class: "check-label" }, planNudge, h("span", { text: "Nudge the agent to keep a sub-goal checklist on multi-step work" })),
            "When a run takes several steps but has no plan yet, one reminder asks the agent to write a 3-7 sub-goal checklist with the plan tool. The plan doubles as the recovery anchor: if the run is interrupted, it is where the agent picks back up."
          ),

          this.field(
            "Show screenshots to the model",
            h("label", { class: "check-label" }, vision, h("span", { text: "Attach screenshot tool results to the next model call so a vision model can see them" })),
            "Off by default: the agent reasons with the text snapshot. Turn it on when your endpoint is vision-capable and a page needs a real image (charts, layout, captchas). The image costs tokens for one step."
          ),

          this.field(
            "Fallback providers",
            fallbacksInput,
            "One per line: base URL | model | API key (blank key reuses the primary). Tried in order when the primary errors or is unreachable."
          ),
          this.field(
            "MCP servers",
            mcpInput,
            "One per line: name | URL | headers (Header:Value;Header2:Value2). Their tools appear in every run as mcp_<name>_<tool>."
          ),

          this.field(
            "Internal models",
            h("div", { class: "field-row" }, extractionModel, compactionModel, driftModel),
            "Blank uses the primary model. Extraction (memory and skill proposals), compaction (summarising old turns) and drift (the goal-drift re-check) are cheap, repetitive jobs — point them at a smaller model to cut cost and latency. A blank drift falls back to the extraction model, then the primary."
          ),
          this.field(
            "Provider request headers",
            headersInput,
            "One Header: value per line for gateways that need prompt-caching or routing hints. Authorization, Host and Content-Length are ignored."
          ),

          h("div", { class: "section-title", text: "Appearance" }),
          h(
            "div",
            { class: "help" },
            h("span", {
              text:
                "Use the Dark ink / Paper button in the nameplate to switch themes. The desk keeps one surface: the side panel. Every notebook — Desk, History, Runs, Ledger, Clippings and Rules — shares this design."
            })
          ),

          h("div", { class: "section-title", text: "Appearance" }),
          h(
            "div",
            { class: "help" },
            h("span", {
              text:
                "Use the Dark ink / Paper button in the nameplate to switch themes. The desk keeps one surface: the side panel. Every notebook — Desk, History, Runs, Ledger, Clippings and Rules — shares this design."
            })
          ),

          h("div", { class: "section-title", text: "Cost" }),
          h(
            "div",
            { class: "field-row" },
            this.field("USD per 1M input tokens", costIn),
            this.field("USD per 1M output tokens", costOut)
          ),
          this.field(
            "Max spend per run",
            spendCap,
            "A run stops when its estimated cost reaches this cap (0 disables it). Needs the prices above to be set. Protects unattended runs — schedules and detached tasks — from an open-ended bill."
          ),
          this.field(
            "Max background runs",
            maxDetached,
            "How many detached background runs (scheduled jobs, tasks, task_fanout sub-goals) may run at once. task_fanout queues up to 8 sub-goals and starts this many at a time; the rest begin as slots free, so none are dropped."
          ),

          h("div", { class: "section-title", text: "Safety" }),
          this.field(
            "Page-text exfiltration guard",
            h("label", { class: "check-label" }, exfiltrationGuard, h("span", { text: "Stop page text from being sent to another host or an outbound channel" })),
            "Tracks excerpts returned by page-reading tools for the run. Re-typing them on the same host is allowed; sending them to another site, the clipboard, a download or a search query needs approval, and is denied in unattended runs unless autonomy is Full."
          ),
          this.sites.root,

          h("div", { class: "section-title", text: "Your data" }),
          this.field(
            "Export everything",
            h("div", { class: "row" }, this.exportButton, this.eraseButton),
            "Download every chat, run, job, task, memory, skill, policy, standing document and plan as one JSON file — never your API key. Erase removes all of that from this browser and reloads the panel; provider settings are kept so you are not logged out. To forget just one site, ask the agent: forget everything about example.com."
          ),

          h(
            "div",
            { class: "save-bar" },
            h("button", { class: "btn primary", type: "button", text: "Save settings", onclick: () => void this.save() }),
            this.note
          ),

          h("div", { class: "section-title", text: "About" }),
          h("div", {
            class: "help",
            text: "OmniBrowse v0.3.0 — full tool surface. The agent loop runs in the background, so schedules and tasks work with the panel closed. Page content is always treated as untrusted data."
          })
        )
      )
    );
  }

  private input(placeholder: string, value: string, onChange: (value: string) => void, type = "text"): HTMLInputElement {
    const input = h("input", { type, placeholder, value, spellcheck: false });
    input.addEventListener("input", () => onChange(input.value));
    return input;
  }

  private number(id: string, value: number, min: number, max: number, step: number, onChange: (value: number) => void): HTMLInputElement {
    const input = h("input", { id, type: "number", value: String(value), min: String(min), max: String(max), step: String(step) });
    input.addEventListener("input", () => {
      const parsed = Number(input.value);
      if (Number.isFinite(parsed)) onChange(parsed);
    });
    return input;
  }

  private select(id: string, options: Array<[string, string]>, value: string, onChange: (value: string) => void): HTMLSelectElement {
    const select = h("select", { id });
    for (const [optionValue, label] of options) {
      const option = h("option", { value: optionValue, text: label });
      select.append(option);
    }
    select.value = value;
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  private field(label: string, control: HTMLElement, help = "", extra?: HTMLElement | null): HTMLElement {
    return h(
      "div",
      { class: "field" },
      h("label", { text: label }),
      control,
      help ? h("span", { class: "help", text: help }) : null,
      extra ?? null
    );
  }

  private async probe(): Promise<void> {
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

  private async save(): Promise<void> {
    if (!this.draft.baseUrl.trim()) {
      this.note.className = "save-note error";
      this.note.textContent = "A base URL is required.";
      return;
    }
    await actions.saveSettings(this.draft);
    this.note.className = "save-note ok";
    this.note.textContent = "Saved.";
  }

  private async exportData(): Promise<void> {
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

  private async eraseData(): Promise<void> {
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
