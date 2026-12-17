import { actions, type State } from "../store";
import { clear, h } from "../dom";

function when(timestamp: number): string {
  const date = new Date(timestamp);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Bucket a chat into a readable section heading. */
export function historyGroup(timestamp: number, now = Date.now()): string {
  const today = startOfDay(now);
  if (timestamp >= today) return "Today";
  if (timestamp >= today - DAY_MS) return "Yesterday";
  if (timestamp >= today - 7 * DAY_MS) return "Previous 7 days";
  return "Older";
}

type Section = { label: string; chats: State["chats"] };

function sectionChats(chats: State["chats"]): Section[] {
  const pinned = chats.filter((chat) => chat.pinned);
  const rest = chats.filter((chat) => !chat.pinned);
  const buckets = new Map<string, State["chats"]>();
  for (const chat of rest) {
    const label = historyGroup(chat.updatedAt);
    const list = buckets.get(label) ?? [];
    list.push(chat);
    buckets.set(label, list);
  }
  const sections: Section[] = [];
  if (pinned.length > 0) sections.push({ label: "Pinned", chats: pinned });
  for (const label of ["Today", "Yesterday", "Previous 7 days", "Older"]) {
    const list = buckets.get(label);
    if (list && list.length > 0) sections.push({ label, chats: list });
  }
  return sections;
}

export class HistoryView {
  readonly root: HTMLElement;
  private readonly listHost: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly searchClear: HTMLButtonElement;
  private readonly count = h("span", { class: "desk-mono", text: "" });
  private query = "";
  private signature = "";
  private renaming: string | null = null;
  private pendingDelete: string | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.search = h("input", {
      class: "search",
      placeholder: "Search chats",
      "aria-label": "Search chats",
      type: "search"
    });
    this.search.addEventListener("input", () => {
      this.query = this.search.value;
      this.searchClear.hidden = this.query.length === 0;
      this.signature = "";
      this.render(this.lastState);
    });
    this.search.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.query) {
        this.query = "";
        this.search.value = "";
        this.searchClear.hidden = true;
        this.signature = "";
        this.render(this.lastState);
      }
    });

    this.searchClear = h("button", {
      class: "search-clear",
      type: "button",
      text: "✕",
      title: "Clear search",
      "aria-label": "Clear search"
    });
    this.searchClear.hidden = true;
    this.searchClear.addEventListener("click", () => {
      this.query = "";
      this.search.value = "";
      this.searchClear.hidden = true;
      this.signature = "";
      this.render(this.lastState);
      this.search.focus();
    });

    this.listHost = h("div", { class: "list" });

    this.root = h(
      "div",
      { class: "view-root history-view" },
      h(
        "div",
        { class: "view-head" },
        h(
          "div",
          {},
          h("h2", { class: "view-title", text: "History" }),
          h("p", { class: "view-hint", text: "Every conversation, grouped by when you last worked on it." })
        ),
        this.count
      ),
      h(
        "div",
        { class: "scroller" },
        h("div", { class: "search-wrap" }, this.search, this.searchClear),
        this.listHost
      )
    );
  }

  private lastState: State | null = null;
  private rendering = false;
  private pendingRender = false;

  /** True while the inline rename input owns focus. */
  private editing(): boolean {
    const active = document.activeElement;
    return !!active && active !== this.search && this.listHost.contains(active);
  }

  update(state: State): void {
    this.lastState = state;
    const signature = [
      this.query,
      state.activeChatId ?? "",
      this.renaming ?? "",
      this.pendingDelete ?? "",
      ...state.chats.map((chat) => `${chat.id}:${chat.updatedAt}:${chat.title}:${chat.pinned ? 1 : 0}:${chat.messageCount}`)
    ].join("|");
    if (signature === this.signature) return;
    // The 2.5s poll re-renders the whole list; while the user is typing a new
    // title, defer that render so the input (and the caret) survives. The blur
    // handler re-renders with the latest state once the edit ends.
    if (this.renaming && this.editing()) return;
    this.signature = signature;
    this.render(state);
  }

  private rerender(): void {
    this.signature = "";
    this.render(this.lastState);
  }

  private armDelete(chatId: string): void {
    if (this.deleteTimer) clearTimeout(this.deleteTimer);
    if (this.pendingDelete === chatId) {
      this.pendingDelete = null;
      this.deleteTimer = null;
      void actions.deleteChat(chatId).catch(() => undefined);
      return;
    }
    this.pendingDelete = chatId;
    this.deleteTimer = setTimeout(() => {
      this.pendingDelete = null;
      this.deleteTimer = null;
      this.rerender();
    }, 3000);
    this.rerender();
  }

  private render(state: State | null): void {
    if (!state) return;
    // Removing the focused rename input fires `blur` synchronously; its handler
    // calls rerender() while this render is still rebuilding the list. Coalesce
    // that into one follow-up pass instead of nesting a second clear/append.
    if (this.rendering) {
      this.pendingRender = true;
      return;
    }
    this.rendering = true;
    try {
      this.renderList(state);
    } finally {
      this.rendering = false;
    }
    if (this.pendingRender) {
      this.pendingRender = false;
      this.rerender();
    }
  }

  private renderList(state: State): void {
    clear(this.listHost);

    const needle = this.query.trim().toLowerCase();
    const chats = needle ? state.chats.filter((chat) => chat.title.toLowerCase().includes(needle)) : state.chats;
    this.count.textContent = `${chats.length} chat${chats.length === 1 ? "" : "s"}`;

    if (chats.length === 0) {
      const searching = state.chats.length > 0;
      this.listHost.append(
        h(
          "div",
          { class: "empty" },
          h("h2", { text: searching ? "Nothing matches" : "No chats yet" }),
          h("p", { text: searching ? `No conversation contains “${this.query.trim()}”.` : "Start a conversation and it will appear here." })
        )
      );
      return;
    }

    for (const section of sectionChats(chats)) {
      this.listHost.append(
        h(
          "div",
          { class: "history-group" },
          h("div", { class: "history-group-title", text: section.label }),
          ...section.chats.map((chat) => this.row(chat, state))
        )
      );
    }
  }

  private row(chat: State["chats"][number], state: State): HTMLElement {
    const active = chat.id === state.activeChatId;
    const renaming = this.renaming === chat.id;
    const confirming = this.pendingDelete === chat.id;

    let titleArea: HTMLElement;
    if (renaming) {
      const input = h("input", { class: "history-rename", value: chat.title, "aria-label": `Rename ${chat.title}` });
      input.addEventListener("click", (event: Event) => event.stopPropagation());
      input.addEventListener("blur", () => {
        if (this.renaming !== chat.id) return;
        this.renaming = null;
        void actions.renameChat(chat.id, input.value).catch(() => undefined);
        this.rerender();
      });
      input.addEventListener("keydown", (event: KeyboardEvent) => {
        event.stopPropagation();
        if (event.key === "Enter") input.blur();
        if (event.key === "Escape") {
          this.renaming = null;
          this.rerender();
        }
      });
      queueMicrotask(() => input.focus());
      titleArea = input;
    } else {
      titleArea = h("span", { class: "list-title", text: chat.title, title: chat.title });
    }

    const actionsHost = renaming
      ? null
      : h(
          "div",
          { class: "row-actions", onclick: (event: Event) => event.stopPropagation() },
          h("button", {
            class: "act-btn",
            type: "button",
            text: "✎",
            title: "Rename chat",
            "aria-label": `Rename ${chat.title}`,
            onclick: () => {
              this.renaming = chat.id;
              this.rerender();
            }
          }),
          h("button", {
            class: `act-btn${chat.pinned ? " on" : ""}`,
            type: "button",
            text: chat.pinned ? "★" : "☆",
            title: chat.pinned ? "Unpin chat" : "Pin chat",
            "aria-label": chat.pinned ? `Unpin ${chat.title}` : `Pin ${chat.title}`,
            onclick: () => void actions.togglePin(chat.id)
          }),
          h("button", {
            class: `act-btn${confirming ? " danger" : ""}`,
            type: "button",
            text: confirming ? "✓" : "🗑",
            title: confirming ? "Click again to delete" : "Delete chat",
            "aria-label": confirming ? `Confirm deleting ${chat.title}` : `Delete ${chat.title}`,
            onclick: () => this.armDelete(chat.id)
          })
        );

    return h(
      "div",
      {
        class: `list-row history-row${active ? " active" : ""}`,
        role: "button",
        tabindex: 0,
        "aria-current": active ? "true" : undefined,
        onclick: () => void actions.openChat(chat.id),
        onkeydown: (event: KeyboardEvent) => {
          if (event.key === "Enter" && !renaming) void actions.openChat(chat.id);
        }
      },
      h(
        "div",
        { class: "list-main" },
        titleArea,
        h(
          "span",
          { class: "list-meta" },
          h("span", { text: when(chat.updatedAt) }),
          h("span", { text: " · " }),
          h("span", { text: `${chat.messageCount} message${chat.messageCount === 1 ? "" : "s"}` })
        )
      ),
      actionsHost
    );
  }
}
