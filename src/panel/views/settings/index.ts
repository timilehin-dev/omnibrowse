// The Settings view: model, providers, budgets and site policies.

import { mergeSettings, type DecisionSettings, type Settings } from "../../../shared/types";
import { actions, store } from "../../store";
import { clear, h } from "../../dom";
import { rpc } from "../../rpc";
import { listModels } from "../../../providers/openai";
import {
  formatFallbacks, parseFallbacks, formatMcpServers, parseMcpServers, formatHeaders, parseHeaders
} from "../../../lib/providers-text";
import { exportAll, eraseAllData } from "../../exportImport";
import { SitePoliciesSection } from "./sitePolicies";

import { SettingsBase } from "./base";

export class SettingsView extends SettingsBase {
  constructor() {
    super();
    this.draft = mergeSettings(store.get().settings);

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

    const patchDecision = (patch: Partial<DecisionSettings>): void => {
      this.draft.decision = { ...this.draft.decision, ...patch };
    };

    const decisionEnabled = this.checkbox("decisionEnabled", this.draft.decision.enabled === true, (value) => {
      patchDecision({ enabled: value });
    });
    const decisionBaseUrl = this.input("https://provider.example/api/v1", this.draft.decision.baseUrl, (value) => {
      patchDecision({ baseUrl: value });
    });
    const decisionEndpoint = this.input("https://provider.example/custom/decisions", this.draft.decision.endpoint, (value) => {
      patchDecision({ endpoint: value });
    });
    const decisionModel = this.input("provider/model-name", this.draft.decision.model, (value) => {
      patchDecision({ model: value });
    });
    const decisionKey = this.input("classifier API key", this.draft.decision.apiKey, (value) => {
      patchDecision({ apiKey: value });
    }, "password");
    const decisionTimeout = this.number(
      "decisionTimeoutMs",
      this.draft.decision.timeoutMs,
      250,
      60_000,
      100,
      (value) => patchDecision({ timeoutMs: value })
    );
    const decisionThreshold = this.number(
      "decisionConfidenceThreshold",
      this.draft.decision.confidenceThreshold,
      0,
      1,
      0.05,
      (value) => patchDecision({ confidenceThreshold: value })
    );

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

    const textProtocolFallback = this.checkbox("textProtocolFallback", this.draft.textProtocolFallback !== false, (value) => {
      this.draft.textProtocolFallback = value;
    });
    const showActivity = this.checkbox("showActivity", this.draft.showActivity === true, (value) => {
      this.draft.showActivity = value;
    });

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

    const exfiltrationGuard = this.checkbox("exfiltrationGuard", this.draft.exfiltrationGuard !== false, (value) => {
      this.draft.exfiltrationGuard = value;
    });

    const memoryExtraction = this.checkbox("memoryExtraction", this.draft.memoryExtraction !== false, (value) => {
      this.draft.memoryExtraction = value;
    });

    const skillProposal = this.checkbox("skillProposal", this.draft.skillProposal !== false, (value) => {
      this.draft.skillProposal = value;
    });

    const parallelToolCalls = this.checkbox("parallelToolCalls", this.draft.parallelToolCalls !== false, (value) => {
      this.draft.parallelToolCalls = value;
    });

    const knowledgeNudge = this.checkbox("knowledgeNudge", this.draft.knowledgeNudge !== false, (value) => {
      this.draft.knowledgeNudge = value;
    });

    const progressNudge = this.checkbox("progressNudge", this.draft.progressNudge !== false, (value) => {
      this.draft.progressNudge = value;
    });

    const planNudge = this.checkbox("planNudge", this.draft.planNudge !== false, (value) => {
      this.draft.planNudge = value;
    });

    const vision = this.checkbox("vision", this.draft.vision === true, (value) => {
      this.draft.vision = value;
    });

    let powerEnabled: HTMLInputElement;
    const requestPower = async (checkbox: HTMLInputElement): Promise<void> => {
      if (!chrome.permissions?.request) {
        checkbox.checked = false;
        this.draft.capabilities.power.enabled = false;
        this.note.className = "save-note error";
        this.note.textContent = "This build cannot request the debugger permission. Use the full GitHub build.";
        return;
      }
      try {
        const granted = await chrome.permissions.request({ permissions: ["debugger"] });
        this.draft.capabilities.power.enabled = granted;
        checkbox.checked = granted;
        this.note.className = granted ? "save-note ok" : "save-note error";
        this.note.textContent = granted
          ? "Power mode enabled. Chrome granted the debugger permission."
          : "Power mode was not enabled because the debugger permission was declined.";
      } catch (error) {
        checkbox.checked = false;
        this.draft.capabilities.power.enabled = false;
        this.note.className = "save-note error";
        this.note.textContent = error instanceof Error ? error.message : String(error);
      }
    };
    powerEnabled = this.checkbox("powerEnabled", this.draft.capabilities.power.enabled, (value) => {
      if (!value) {
        this.draft.capabilities.power.enabled = false;
        void chrome.permissions?.remove({ permissions: ["debugger"] }).catch(() => undefined);
        return;
      }
      void requestPower(powerEnabled);
    });
    if (this.draft.capabilities.power.enabled) {
      void chrome.permissions?.contains({ permissions: ["debugger"] }).then((granted) => {
        if (granted) return;
        this.draft.capabilities.power.enabled = false;
        powerEnabled.checked = false;
        this.note.className = "save-note error";
        this.note.textContent = "Power mode was on, but the debugger permission is not granted. Re-enable it to request the permission.";
      }).catch(() => undefined);
    }

    const powerTrustedInput = this.checkbox("powerTrustedInput", this.draft.capabilities.power.trustedInput, (value) => {
      this.draft.capabilities.power.trustedInput = value;
    });
    const powerEvaluate = this.checkbox("powerEvaluate", this.draft.capabilities.power.evaluate, (value) => {
      this.draft.capabilities.power.evaluate = value;
    });
    const powerUpload = this.checkbox("powerUpload", this.draft.capabilities.power.upload, (value) => {
      this.draft.capabilities.power.upload = value;
    });
    const powerFullshot = this.checkbox("powerFullshot", this.draft.capabilities.power.fullshot, (value) => {
      this.draft.capabilities.power.fullshot = value;
    });
    const powerPdf = this.checkbox("powerPdf", this.draft.capabilities.power.pdf, (value) => {
      this.draft.capabilities.power.pdf = value;
    });
    const powerAccessibility = this.checkbox("powerAccessibility", this.draft.capabilities.power.accessibility, (value) => {
      this.draft.capabilities.power.accessibility = value;
    });
    const powerNetworkBodies = this.checkbox("powerNetworkBodies", this.draft.capabilities.power.networkBodies, (value) => {
      this.draft.capabilities.power.networkBodies = value;
    });
    const powerEmulation = this.checkbox("powerEmulation", this.draft.capabilities.power.emulation, (value) => {
      this.draft.capabilities.power.emulation = value;
    });

    const dataStorage = this.checkbox("dataStorage", this.draft.capabilities.data.storage, (value) => {
      this.draft.capabilities.data.storage = value;
    });
    const dataCookies = this.checkbox("dataCookies", this.draft.capabilities.data.cookies, (value) => {
      this.draft.capabilities.data.cookies = value;
    });
    const dataHistory = this.checkbox("dataHistory", this.draft.capabilities.data.history, (value) => {
      this.draft.capabilities.data.history = value;
    });
    const dataBookmarks = this.checkbox("dataBookmarks", this.draft.capabilities.data.bookmarks, (value) => {
      this.draft.capabilities.data.bookmarks = value;
    });
    const dataDownloads = this.checkbox("dataDownloads", this.draft.capabilities.data.downloads, (value) => {
      this.draft.capabilities.data.downloads = value;
    });
    const dataClipboard = this.checkbox("dataClipboard", this.draft.capabilities.data.clipboard, (value) => {
      this.draft.capabilities.data.clipboard = value;
    });
    const dataCapture = this.checkbox("dataCapture", this.draft.capabilities.data.capture, (value) => {
      this.draft.capabilities.data.capture = value;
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

          h("div", { class: "section-title", text: "Decision model" }),
          h("div", {
            class: "help",
            text:
              "Optional external constrained classifier. It advises on routing and yes/no gates only — never tool arguments or page content. When enabled it also proposes the tool family most likely needed for the next step, which decides what is mounted up front; the local lexical ranking still orders the tools inside that family, and every group stays loadable. It receives an allowlisted summary: goal, plan step, recent tool names and outcomes, active host and a progress note. Page text, snapshots, cookies, storage, memories, profile, credentials and tool payloads are never sent. Disabled or empty means every caller uses its local heuristic and no request is made."
          }),
          this.checkField(
            "Enable decision model",
            decisionEnabled,
            "Use the external classifier as an advisory router and gate",
            "Off by default. When off, no decision request is made and the agent behaves exactly as before."
          ),
          this.field(
            "Base URL",
            decisionBaseUrl,
            "Any service implementing POST {baseUrl}/decisions with { model, state, questions }. /decisions is appended automatically."
          ),
          this.field(
            "Endpoint override",
            decisionEndpoint,
            "Optional full endpoint URL for providers with a different path. Overrides the base URL."
          ),
          this.field("Model", decisionModel, "The classifier model name the provider expects."),
          this.field("API key", decisionKey, "Stored locally in this browser profile and sent only to the URL above. Never exported or logged."),
          h(
            "div",
            { class: "field-row" },
            this.field("Timeout (ms)", decisionTimeout, "A slow classifier never blocks the run; it falls back locally."),
            this.field("Confidence threshold", decisionThreshold, "Below this, callers fall back to local heuristics.")
          ),

          h("div", { class: "section-title", text: "Agent" }),
          this.field("Tool calling", toolMode),
          this.checkField(
            "Allow text-protocol fallback when a provider rejects native tool calls",
            textProtocolFallback,
            "Retry once in the plain-text tool protocol instead of failing the run",
            "Some endpoints reject OpenAI-style tool calls. With this on, Auto mode retries that model once using the text protocol, which works with any chat endpoint. Turn it off to fail fast with a clear error."
          ),
          h("div", { class: "field-row" }, this.field("Max steps per run", maxSteps), this.field("Approvals", approvalMode)),
          this.checkField(
            "Show agent activity",
            showActivity,
            "Show tool steps and intermediate reasoning in the transcript",
            "Off by default: the chat shows your request, one quiet working line, and the final deliverable. Turn this on to inspect every tool call and thought. The exported run report always keeps the full detail."
          ),
          this.field(
            "Unattended autonomy",
            autonomy,
            "Applies to scheduled jobs and detached tasks, which run without the panel open."
          ),
          this.checkField("Suggest memories after runs", memoryExtraction, "Ask before saving durable memories a run learned", "After a finished run, OmniBrowse proposes a few memories to remember. You save or dismiss each — nothing is stored automatically."),
          this.checkField("Suggest skills after complex runs", skillProposal, "Ask before saving a reusable procedure from a long or corrected run", "When a run takes five or more tool calls, recovers from an error, or follows a user correction, OmniBrowse offers to save it as a skill. Nothing is saved until you confirm."),
          this.checkField("Run independent reads in parallel", parallelToolCalls, "Independent read-only tool calls in one step run as a concurrent wave", "A step that issues several independent read-only calls runs them concurrently (4 at a time) instead of one by one. Writes and approval-gated calls stay strictly ordered."),
          this.checkField("Consolidation nudges", knowledgeNudge, "Prompt the agent to persist knowledge mid-run when it has gone quiet on memory and skills", "Every 8 tool calls, if the agent has not written a durable note or learned a skill recently, one line reminds it to consolidate. Keeps the standing documents current instead of only at the end of a run."),
          this.checkField("Progress checks", progressNudge, "Ask the agent to restate the goal and its position every few steps", "Every 6 steps the agent restates the goal, what it has done, and what remains — then continues or re-plans. Kills the long-run drift where a task quietly solves a different problem than the one it started."),
          this.checkField("Sub-goal plans", planNudge, "Nudge the agent to keep a sub-goal checklist on multi-step work", "When a run takes several steps but has no plan yet, one reminder asks the agent to write a 3-7 sub-goal checklist with the plan tool. The plan doubles as the recovery anchor: if the run is interrupted, it is where the agent picks back up."),

          this.checkField("Show screenshots to the model", vision, "Attach screenshot tool results to the next model call so a vision model can see them", "Off by default: the agent reasons with the text snapshot. Turn it on when your endpoint is vision-capable and a page needs a real image (charts, layout, captchas). The image costs tokens for one step."),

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

          h("div", { class: "section-title", text: "Capabilities" }),
          this.checkField(
            "Power mode",
            powerEnabled,
            "Enable debugger-backed tools: trusted input, page evaluation, upload, exact full-page screenshots, PDF, accessibility, response bodies and emulation",
            "Off by default. Enabling Power mode asks Chrome for the optional debugger permission. Chrome shows a debugging infobar while a tool is attached; OmniBrowse detaches after every call. Power mode is not available in the reduced store build."
          ),
          this.checkField("Trusted input", powerTrustedInput, "Use CDP for clicks and keys on pages that reject synthetic events", "Only used when a normal synthetic action cannot work. Requires Power mode."),
          this.checkField("Page evaluation", powerEvaluate, "Run arbitrary JavaScript in the page for the last-resort probe", "Off by default even in Power mode. Prefer page_snapshot, page_text, page_attrs and page_find. Eval can read page data and must never be used in an unattended run."),
          this.checkField("File upload", powerUpload, "Set a local file on a page input through CDP", "Off by default. Ask the user to choose the file instead when possible. Requires Power mode."),
          this.checkField("Full-page screenshots", powerFullshot, "Capture beyond the viewport", "Requires Power mode. The standard screenshot tool captures the visible viewport."),
          this.checkField("PDF export", powerPdf, "Print the page to PDF through CDP", "Requires Power mode. The user can still use the browser print dialog without it."),
          this.checkField("Accessibility tree", powerAccessibility, "Read the full accessibility tree", "Requires Power mode. page_snapshot already provides a DOM/ARIA view for normal pages."),
          this.checkField("Response bodies", powerNetworkBodies, "Read network response bodies through CDP", "Off by default. Network metadata (URL, status, type, timing) remains available without bodies."),
          this.checkField("Emulation", powerEmulation, "Emulate viewport, user agent and device metrics", "Requires Power mode. Detach/re-attach keeps the requested overrides for the tab."),

          h("div", { class: "section-title", text: "Data access" }),
          h("div", {
            class: "help",
            text: "These toggles disable the matching tools without changing the manifest. The full build still declares the permissions; the store build requests the reduced set."
          }),
          this.checkField("Site storage", dataStorage, "Read or change localStorage, sessionStorage and site data", "Disables storage_get, storage_set, storage_clear and site_clear."),
          this.checkField("Cookies", dataCookies, "Read or change cookies", "Disables cookie_get, cookie_set and cookie_clear."),
          this.checkField("History", dataHistory, "Search or delete browsing history", "Disables history_search and history_delete."),
          this.checkField("Bookmarks", dataBookmarks, "List or change bookmarks and the reading list", "Disables bookmark_list, bookmark_add, bookmark_remove and reading_list."),
          this.checkField("Downloads", dataDownloads, "List, start or cancel downloads", "Disables download_list, download_start and download_cancel."),
          this.checkField("Clipboard", dataClipboard, "Write to the clipboard", "Disables clipboard_write."),
          this.checkField("Page capture", dataCapture, "Save a page as MHTML", "Disables page_mhtml."),

          h("div", { class: "section-title", text: "Safety" }),
          this.checkField("Page-text exfiltration guard", exfiltrationGuard, "Stop page text from being sent to another host or an outbound channel", "Tracks excerpts returned by page-reading tools for the run. Re-typing them on the same host is allowed; sending them to another site, the clipboard, a download or a search query needs approval, and is denied in unattended runs unless autonomy is Full."),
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
}
