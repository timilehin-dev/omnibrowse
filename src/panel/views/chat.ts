import type { Message, Part, ToolPart } from "../../shared/types";
import { actions, type State } from "../store";
import { clear, h } from "../dom";
import { renderMarkdown } from "../markdown";
import { StepGroupView } from "../components/stepGroup";
import { createApprovalCard } from "../components/approvalCard";
import { createMemoryCard } from "../components/memoryCard";
import { createSkillCard } from "../components/skillCard";
import { estimateCost, formatCost, formatTokens } from "../cost";
import { downloadRunReport } from "../report";

const SUGGESTIONS = ["Summarise this page", "Find the pricing on this site", "Search this site and open the top result"];

const STATUS_LABEL: Record<string, string> = {
  idle: "",
  thinking: "thinking",
  acting: "acting",
  "waiting-approval": "waiting for approval"
};

class MessageNode {
  readonly root: HTMLElement;
  private readonly isUser: boolean;
  private readonly texts = new Map<string, { el: HTMLElement; text: string }>();
  private step: StepGroupView | null = null;
  private order = "";

  constructor(message: Message) {
    this.isUser = message.role === "user";
    this.root = h("div", { class: this.isUser ? "msg-user" : "msg-assistant" });
  }

  /**
   * `stepParts` is the whole decision group's tool calls when this message owns
   * the group, and null when it does not. A decision group spans every
   * tool-only turn after the thought that started it, so a 200-step run
   * collapses into as many groups as the model had thoughts, not 200 rows.
   */
  update(message: Message, stepIndex: number, stepParts: ToolPart[] | null = null): void {
    if (this.isUser) {
      const text = message.parts
        .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (this.root.textContent !== text) this.root.textContent = text;
      return;
    }

    const keys: string[] = [];
    let hasText = false;

    message.parts.forEach((part, index) => {
      if (part.type !== "text") return;
      if (part.text.trim()) hasText = true;
      const key = `t${index}`;
      keys.push(key);
      let entry = this.texts.get(key);
      if (!entry) {
        entry = { el: h("div", { class: "prose" }), text: "" };
        this.texts.set(key, entry);
      }
      if (entry.text !== part.text) {
        entry.text = part.text;
        entry.el.replaceChildren(part.text.trim() ? renderMarkdown(part.text) : document.createDocumentFragment());
      }
    });

    if (stepParts && stepParts.length > 0) {
      keys.push("step");
      if (!this.step) this.step = new StepGroupView();
      this.step.update(stepParts, stepIndex);
    }

    // A tool-only turn that was folded into an earlier decision group has
    // nothing of its own to show.
    this.root.hidden = !hasText && !(stepParts && stepParts.length > 0);

    const signature = keys.join("|");
    if (signature === this.order) return;
    this.order = signature;

    const nodes: HTMLElement[] = [];
    for (const key of keys) {
      if (key === "step") {
        if (this.step) nodes.push(this.step.root);
      } else {
        const entry = this.texts.get(key);
        if (entry) nodes.push(entry.el);
      }
    }
    this.root.replaceChildren(...nodes);
  }
}

class Composer {
  readonly root: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly action: HTMLButtonElement;
  private readonly statusEl: HTMLElement;
  private readonly costEl: HTMLElement;
  private readonly exportEl: HTMLButtonElement;
  private busy = false;
  private lastBusy: boolean | null = null;
  private lastState: State | null = null;

  constructor() {
    this.input = h("textarea", {
      rows: 1,
      "aria-label": "Message",
      placeholder: "Ask OmniBrowse to do something…"
    });
    this.input.addEventListener("input", () => this.resize());
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.submit();
      }
    });

    this.action = h("button", { class: "btn primary", type: "button", text: "Send" });
    this.action.addEventListener("click", () => {
      if (this.busy) actions.stop();
      else this.submit();
    });

    this.statusEl = h("span", { class: "status-pill" });
    this.costEl = h("span", { class: "status-pill" });
    this.costEl.hidden = true;

    // Download the current run as a shareable, offline HTML report. Only
    // available once a run with a transcript exists for this chat.
    this.exportEl = h("button", {
      class: "btn ghost",
      type: "button",
      text: "Export report",
      "aria-label": "Download this run as an HTML report",
      hidden: true,
      onclick: () => {
        const state = this.lastState;
        if (state?.run) {
          try {
            downloadRunReport(state.run, state.messages, state.settings);
          } catch {
            /* a download failure is non-fatal; the store would surface it */
          }
        }
      }
    });

    this.root = h(
      "div",
      { class: "composer" },
      h("div", { class: "composer-box" }, this.input, this.action),
      h(
        "div",
        { class: "composer-hint" },
        this.statusEl,
        this.costEl,
        this.exportEl,
        h("span", { class: "spacer" }),
        h("span", { text: "Enter to send · Shift+Enter for a new line" })
      )
    );
  }

  update(state: State): void {
    this.lastState = state;
    const busy = state.sending || state.status !== "idle";
    if (busy !== this.lastBusy) {
      this.lastBusy = busy;
      this.busy = busy;
      this.action.textContent = busy ? "Stop" : "Send";
      this.action.className = busy ? "btn" : "btn primary";
    }

    const run = state.run;
    if (run && (run.promptTokens > 0 || run.completionTokens > 0)) {
      const tokens = run.promptTokens + run.completionTokens;
      const cost = estimateCost(state.settings, run.promptTokens, run.completionTokens);
      this.costEl.textContent = `${formatTokens(tokens)} tok · ${formatCost(cost)}`;
      this.costEl.hidden = false;
    } else {
      this.costEl.hidden = true;
    }

    const reportable = !!state.run && state.messages.length > 0;
    this.exportEl.hidden = !reportable;
    this.exportEl.disabled = reportable && state.status !== "idle";

    this.input.placeholder = state.activeChatId
      ? "Reply or give the next instruction…"
      : "Ask OmniBrowse to do something…";

    const label = STATUS_LABEL[state.status] ?? "";
    if (this.statusEl.textContent !== label) {
      this.statusEl.replaceChildren();
      if (label) {
        this.statusEl.append(h("span", { class: "dot running" }), document.createTextNode(label));
      }
    }

    const sendable = this.input.value.trim().length > 0;
    this.action.disabled = !busy && !sendable;
  }

  focus(): void {
    this.input.focus();
  }

  setValue(value: string): void {
    this.input.value = value;
    this.resize();
    this.input.focus();
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text || this.busy) return;
    this.input.value = "";
    this.resize();
    void actions.send(text).catch(() => {
      if (!this.input.value.trim()) {
        this.input.value = text;
        this.resize();
      }
    });
  }

  private resize(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, 160)}px`;
  }
}

export class ChatView {
  readonly root: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly thread: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly noticeHost: HTMLElement;
  private readonly approvalHost: HTMLElement;
  private readonly memoryHost: HTMLElement;
  private readonly skillHost: HTMLElement;
  private readonly composer: Composer;
  private readonly nodes = new Map<string, MessageNode>();
  private stick = true;
  private noticeSignature = "";
  private approvalSignature = "";
  private memorySignature = "";
  private skillSignature = "";

  constructor() {
    this.thread = h("div", { class: "thread" });
    this.empty = this.buildEmpty();

    this.scroller = h("div", { class: "scroller" }, this.thread, this.empty);
    this.scroller.addEventListener("scroll", () => {
      this.stick = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 64;
    });

    this.noticeHost = h("div", { class: "notice-host" });
    this.approvalHost = h("div", { class: "approval-host" });
    this.memoryHost = h("div", { class: "memory-host" });
    this.skillHost = h("div", { class: "memory-host" });
    this.composer = new Composer();

    this.root = h("div", { class: "view-root chat" }, this.scroller, this.noticeHost, this.approvalHost, this.memoryHost, this.skillHost, this.composer.root);
  }

  private buildEmpty(): HTMLElement {
    const chips = h("div", { class: "chips" });
    for (const suggestion of SUGGESTIONS) {
      chips.append(
        h("button", {
          class: "chip",
          type: "button",
          text: suggestion,
          onclick: () => this.composer.setValue(suggestion)
        })
      );
    }
    return h(
      "div",
      { class: "empty" },
      h("h2", { text: "What should I do in the browser?" }),
      h("p", { text: "I can read pages, click, type, switch tabs and verify the result. Ask in plain language." }),
      chips
    );
  }

  update(state: State): void {
    const hasMessages = state.messages.length > 0;
    this.empty.hidden = hasMessages;
    this.thread.hidden = !hasMessages;

    // Group tool calls by decision: a new group starts at an assistant message
    // that carries text (the model thinking or deciding) or at the first
    // tool-calling message after a user turn. Tool-only turns join the group
    // that is already open, so one decision's calls are wrapped together.
    const groups = new Map<string, { index: number; parts: ToolPart[] }>();
    const ownerOf = new Map<string, string>();
    let current: { index: number; parts: ToolPart[]; ownerId: string } | null = null;
    let stepIndex = 0;

    for (const message of state.messages) {
      if (message.role === "user") {
        current = null;
        continue;
      }
      const tools = message.parts.filter((part): part is ToolPart => part.type === "tool");
      const hasText = message.parts.some((part) => part.type === "text" && part.text.trim());
      if (tools.length === 0) {
        current = null;
        continue;
      }
      if (!current || hasText) {
        stepIndex += 1;
        current = { index: stepIndex, parts: [], ownerId: message.id };
        groups.set(message.id, { index: stepIndex, parts: current.parts });
      }
      current.parts.push(...tools);
      ownerOf.set(message.id, current.ownerId);
    }

    const seen = new Set<string>();
    for (const message of state.messages) {
      seen.add(message.id);
      let node = this.nodes.get(message.id);
      if (!node) {
        node = new MessageNode(message);
        this.nodes.set(message.id, node);
        this.thread.append(node.root);
      }
      const isOwner = ownerOf.get(message.id) === message.id;
      const group = isOwner ? groups.get(message.id) ?? null : null;
      node.update(message, group?.index ?? 0, group ? group.parts : null);
    }

    for (const [id, node] of [...this.nodes]) {
      if (seen.has(id)) continue;
      node.root.remove();
      this.nodes.delete(id);
    }

    const noticeSignature = state.notice ?? "";
    if (noticeSignature !== this.noticeSignature) {
      this.noticeSignature = noticeSignature;
      clear(this.noticeHost);
      if (state.notice) {
        this.noticeHost.append(
          h(
            "div",
            { class: "notice" },
            h("span", { text: state.notice }),
            h("button", { type: "button", "aria-label": "Dismiss", text: "×", onclick: () => actions.dismissNotice() })
          )
        );
      }
    }

    const approvalSignature = state.approval?.id ?? "";
    if (approvalSignature !== this.approvalSignature) {
      this.approvalSignature = approvalSignature;
      clear(this.approvalHost);
      if (state.approval) {
        this.approvalHost.append(
          createApprovalCard(state.approval, (approved) => actions.respondApproval(approved))
        );
      }
    }

    const memorySignature = state.memoryReview?.id ?? "";
    if (memorySignature !== this.memorySignature) {
      this.memorySignature = memorySignature;
      clear(this.memoryHost);
      if (state.memoryReview) this.memoryHost.append(createMemoryCard(state.memoryReview));
    }

    const skillSignature = state.skillReview?.id ?? "";
    if (skillSignature !== this.skillSignature) {
      this.skillSignature = skillSignature;
      clear(this.skillHost);
      if (state.skillReview) this.skillHost.append(createSkillCard(state.skillReview));
    }

    this.composer.update(state);

    if (this.stick) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  focus(): void {
    this.composer.focus();
  }
}
