// The chat view: header actions, suggestions and the message timeline.

import type { Message, ToolPart } from "../../../shared/types";
import { actions, type State } from "../../store";
import { clear, h } from "../../dom";
import { createApprovalCard } from "../../components/approvalCard";
import { createLearningCard } from "../../components/learningCard";
import { createMemoryCard } from "../../components/memoryCard";
import { createSkillCard } from "../../components/skillCard";
import { MessageNode } from "./message";
import { Composer } from "./composer";

const SUGGESTIONS = ["Summarise this page", "Find the pricing on this site", "Search this site and open the top result"];

export class ChatView {
  readonly root: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly thread: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly noticeHost: HTMLElement;
  private readonly approvalHost: HTMLElement;
  private readonly memoryHost: HTMLElement;
  private readonly skillHost: HTMLElement;
  private readonly learningHost: HTMLElement;
  private readonly composer: Composer;
  private readonly nodes = new Map<string, MessageNode>();
  private stick = true;
  private noticeSignature = "";
  private approvalSignature = "";
  private memorySignature = "";
  private skillSignature = "";
  private learningSignature = "";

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
    this.learningHost = h("div", { class: "memory-host" });
    this.composer = new Composer();

    this.root = h(
      "div",
      { class: "view-root chat" },
      this.scroller,
      this.noticeHost,
      this.approvalHost,
      this.learningHost,
      this.memoryHost,
      this.skillHost,
      this.composer.root
    );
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

    const learningSignature = state.learningReview?.id ?? "";
    if (learningSignature !== this.learningSignature) {
      this.learningSignature = learningSignature;
      clear(this.learningHost);
      if (state.learningReview) this.learningHost.append(createLearningCard(state.learningReview));
    }

    this.composer.update(state);

    if (this.stick) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  focus(): void {
    this.composer.focus();
  }
}
