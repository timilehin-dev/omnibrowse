// The chat view: header actions, suggestions and the message timeline.

import type { Message, ToolPart } from "../../../shared/types";
import type { Plan, PlanItem } from "../../../runtime/planner";
import { actions, type State } from "../../store";
import { clear, h } from "../../dom";
import { createApprovalCard } from "../../components/approvalCard";
import { createHandoffCard } from "../../components/handoffCard";
import { createLearningCard } from "../../components/learningCard";
import { createMemoryCard } from "../../components/memoryCard";
import { createSkillCard } from "../../components/skillCard";
import { MessageNode } from "./message";
import { Composer } from "./composer";

const SUGGESTIONS = ["Summarise this page", "Find the pricing on this site", "Search this site and open the top result"];

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function activityLine(tools: ToolPart[]): { count: string; duration: string; last: string } {
  const started = tools.map((tool) => tool.startedAt).filter((at) => at > 0);
  const finished = tools.map((tool) => tool.finishedAt ?? 0).filter((at) => at > 0);
  const from = started.length > 0 ? Math.min(...started) : 0;
  const to = finished.length > 0 ? Math.max(...finished) : 0;
  return {
    count: `${tools.length} step${tools.length === 1 ? "" : "s"}`,
    duration: from && to > from ? formatMs(to - from) : "",
    last: tools[tools.length - 1]?.name ?? ""
  };
}

function planRows(plan: Plan): Array<PlanItem & { current: boolean }> {
  const current = plan.items.find((item) => item.status === "pending");
  return plan.items
    .filter((item) => item.status !== "obsolete")
    .map((item) => ({ ...item, current: item.id === current?.id }));
}

/**
 * Deliverable-only transcript: user turns plus the one assistant message that
 * carries each run's final answer. Older chats predate `Message.final`, so the
 * last text-bearing assistant turn of a completed run is used as a fallback.
 */
function quietMessages(messages: State["messages"], activeRunId?: string): State["messages"] {
  // Messages without a runId are grouped by the user turn that started them.
  const keys = new Map<string, string>();
  let legacyKey = "legacy";
  for (const message of messages) {
    if (message.role === "user") legacyKey = message.runId ?? message.id;
    keys.set(message.id, message.runId ?? legacyKey);
  }
  const finalRuns = new Set(messages.filter((message) => message.final).map((message) => keys.get(message.id) ?? message.id));
  const lastText = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (!message.parts.some((part) => part.type === "text" && part.text.trim())) continue;
    lastText.set(keys.get(message.id) ?? message.id, message.id);
  }
  return messages.filter((message) => {
    if (message.role === "user") return true;
    if (message.final) return true;
    const runKey = keys.get(message.id) ?? message.id;
    return runKey !== activeRunId && !finalRuns.has(runKey) && lastText.get(runKey) === message.id;
  });
}

export class ChatView {
  readonly root: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly thread: HTMLElement;
  private readonly working: HTMLElement;
  private readonly workingText: HTMLElement;
  private readonly activity: HTMLElement;
  private readonly plan: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly noticeHost: HTMLElement;
  private readonly approvalHost: HTMLElement;
  private readonly handoffHost: HTMLElement;
  private readonly memoryHost: HTMLElement;
  private readonly skillHost: HTMLElement;
  private readonly learningHost: HTMLElement;
  private readonly composer: Composer;
  private readonly nodes = new Map<string, MessageNode>();
  private stick = true;
  private activitySignature = "";
  private planSignature = "";
  private noticeSignature = "";
  private approvalSignature = "";
  private handoffSignature = "";
  private memorySignature = "";
  private skillSignature = "";
  private learningSignature = "";

  constructor() {
    this.thread = h("div", { class: "thread" });
    this.workingText = h("span", { class: "working-text", text: "Working…" });
    this.working = h(
      "div",
      { class: "working", role: "status", "aria-live": "polite", hidden: true },
      h("span", { class: "working-dot" }),
      this.workingText
    );
    this.activity = h("div", { class: "activity-line", hidden: true });
    this.plan = h("div", { class: "plan-strip", hidden: true });
    this.empty = this.buildEmpty();

    this.scroller = h("div", { class: "scroller" }, this.thread, this.working, this.activity, this.plan, this.empty);
    this.scroller.addEventListener("scroll", () => {
      this.stick = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 64;
    });

    this.noticeHost = h("div", { class: "notice-host" });
    this.approvalHost = h("div", { class: "approval-host" });
    this.handoffHost = h("div", { class: "handoff-host" });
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
      this.handoffHost,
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
    const quiet = state.settings.showActivity !== true;
    const busy = state.sending || state.status !== "idle";
    // A run without a deliverable (budget, error, cancel) has nothing to show
    // in quiet mode; its notice and Continue button carry the outcome instead.
    const activeRunId = state.run && state.run.status !== "done" ? state.run.id : busy ? "__active__" : undefined;
    const visible = quiet ? quietMessages(state.messages, activeRunId) : state.messages;
    const hasMessages = visible.length > 0;
    this.empty.hidden = hasMessages || busy;
    this.thread.hidden = !hasMessages;
    this.working.hidden = !quiet || !busy;
    this.workingText.textContent = busy
      ? state.handoff
        ? "Waiting for you…"
        : state.status === "waiting-approval"
          ? "Waiting for approval…"
          : "Working…"
      : "";

    const runId = state.run?.id ?? [...state.messages].reverse().find((message) => message.runId)?.runId;
    const runMessages = runId ? state.messages.filter((message) => message.runId === runId) : state.messages;
    const tools = runMessages.flatMap((message) =>
      message.parts.filter((part): part is ToolPart => part.type === "tool")
    );
    this.renderActivity(tools, quiet && !busy && hasMessages);
    this.renderPlan(state.plan ?? null);

    // Group tool calls by decision: a new group starts at an assistant message
    // that carries text (the model thinking or deciding) or at the first
    // tool-calling message after a user turn. Tool-only turns join the group
    // that is already open, so one decision's calls are wrapped together.
    const groups = new Map<string, { index: number; parts: ToolPart[] }>();
    const ownerOf = new Map<string, string>();
    let current: { index: number; parts: ToolPart[]; ownerId: string } | null = null;
    let stepIndex = 0;

    if (!quiet) {
      for (const message of visible) {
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
    }

    const seen = new Set<string>();
    for (const message of visible) {
      seen.add(message.id);
      let node = this.nodes.get(message.id);
      if (!node) {
        node = new MessageNode(message);
        this.nodes.set(message.id, node);
        this.thread.append(node.root);
      }
      const isOwner = ownerOf.get(message.id) === message.id;
      const group = isOwner ? groups.get(message.id) ?? null : null;
      node.update(message, group?.index ?? 0, quiet ? null : group ? group.parts : null);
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

    const handoffSignature = state.handoff?.id ?? "";
    if (handoffSignature !== this.handoffSignature) {
      this.handoffSignature = handoffSignature;
      clear(this.handoffHost);
      if (state.handoff) {
        this.handoffHost.append(
          createHandoffCard(state.handoff, (action) => actions.respondHandoff(action))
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

  /** One quiet ledger line replaces the tool transcript in deliverable-only mode. */
  private renderActivity(tools: ToolPart[], visible: boolean): void {
    this.activity.hidden = !visible || tools.length === 0;
    if (!visible || tools.length === 0) return;
    const line = activityLine(tools);
    const signature = `${tools[0]?.callId ?? ""}|${line.count}|${line.duration}|${line.last}`;
    if (signature === this.activitySignature) return;
    this.activitySignature = signature;
    const children: Node[] = [
      h("span", { class: "activity-mark", text: "✓" }),
      h("span", { class: "activity-count", text: line.count })
    ];
    if (line.duration) children.push(h("span", { class: "activity-meta", text: line.duration }));
    if (line.last) children.push(h("span", { class: "activity-meta", text: `last ${line.last}` }));
    this.activity.replaceChildren(...children);
  }

  /** The durable plan is a margin checklist, not a card in the transcript. */
  private renderPlan(plan: Plan | null): void {
    const items = plan ? planRows(plan) : [];
    this.plan.hidden = items.length === 0;
    if (!plan || items.length === 0) return;
    const signature = `${plan.chatId}|${plan.updatedAt}|${items.map((item) => `${item.id}:${item.status}:${item.current}`).join(",")}`;
    if (signature === this.planSignature) return;
    this.planSignature = signature;
    this.plan.title = plan.goal;

    const done = items.filter((item) => item.status === "done").length;
    const rows = items.slice(0, 6).map((item, index) =>
      h(
        "div",
        { class: `plan-row${item.current ? " current" : ""}` },
        h("span", { class: "plan-num", text: String(index + 1).padStart(2, "0") }),
        h("span", { class: "plan-text", text: item.text }),
        h("span", { class: `plan-state ${item.status}`, text: item.current ? "now" : item.status })
      )
    );
    const children: Node[] = [
      h(
        "div",
        { class: "plan-head" },
        h("span", { text: "Plan" }),
        h("span", { class: "plan-progress", text: `${done} / ${items.length} done` })
      ),
      ...rows
    ];
    if (items.length > 6) children.push(h("div", { class: "plan-more", text: `${items.length - 6} more` }));
    this.plan.replaceChildren(...children);
  }

  focus(): void {
    this.composer.focus();
  }
}
