// One chat message: user chips or assistant prose plus its step group.

import type { Message, Part, ToolPart } from "../../../shared/types";
import { h } from "../../dom";
import { renderMarkdown } from "../../markdown";
import { StepGroupView } from "../../components/stepGroup";
import { fileBadge } from "../../fileIcon";

const ARTIFACT_MENTION = /@artifact:([0-9a-fA-F-]{8,})\s*\(([^)]+)\)/g;

export function renderUserContent(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let index = 0;
  const pattern = new RegExp(ARTIFACT_MENTION.source, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > index) frag.append(text.slice(index, match.index).trimEnd() + (match.index > 0 ? " " : ""));
    const chip = h("span", { class: "attachment-chip" }, fileBadge(match[2] ?? ""), h("span", { class: "attachment-name", text: match[2] ?? "file" }));
    chip.title = match[2] ?? "Attached file";
    frag.append(chip);
    index = match.index + match[0].length;
  }
  if (index < text.length) frag.append(text.slice(index));
  return frag;
}

function clock(at: number): string {
  return at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

export class MessageNode {
  readonly root: HTMLElement;
  private readonly isUser: boolean;
  private readonly body: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly texts = new Map<string, { el: HTMLElement; text: string }>();
  private step: StepGroupView | null = null;
  private order = "";
  private userText = "";

  constructor(message: Message) {
    this.isUser = message.role === "user";
    this.meta = h("span", { class: "msg-meta", text: this.isUser ? clock(message.createdAt) : "" });
    this.body = h("div", { class: "msg-body" });
    this.root = h(
      "div",
      { class: this.isUser ? "msg-user" : "msg-assistant" },
      h(
        "div",
        { class: "msg-label" },
        h("strong", { text: this.isUser ? "You" : "OmniBrowse" }),
        this.meta
      ),
      this.body
    );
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
      if (this.userText !== text) {
        this.userText = text;
        this.body.replaceChildren(renderUserContent(text));
      }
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
    this.meta.textContent = stepParts && stepParts.length > 0 ? `step ${stepIndex}` : "";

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
    this.body.replaceChildren(...nodes);
  }
}
