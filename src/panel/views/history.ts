import { actions, type State } from "../store";
import { ListDetail, type ListContext } from "../components/listDetail";
import { h } from "../dom";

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

type Chat = State["chats"][number];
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
  private readonly list: ListDetail<Chat>;
  private readonly search: HTMLInputElement;
  private readonly searchClear: HTMLButtonElement;
  private query = "";
  private renaming: string | null = null;
  private lastState: State | null = null;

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
      this.render();
    });
    this.search.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.query) {
        this.query = "";
        this.search.value = "";
        this.searchClear.hidden = true;
        this.render();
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
      this.render();
      this.search.focus();
    });

    this.list = new ListDetail<Chat>({
      rootClass: "view-root history-view",
      title: "History",
      hint: "Every conversation, grouped by when you last worked on it.",
      header: h("div", { class: "search-wrap" }, this.search, this.searchClear),
      idOf: (chat) => chat.id,
      signatureOf: (chat) => `${chat.id}:${chat.updatedAt}:${chat.title}:${chat.pinned ? 1 : 0}:${chat.messageCount}`,
      count: (chats) => `${chats.length} chat${chats.length === 1 ? "" : "s"}`,
      groups: (chats) => sectionChats(chats).map((section) => ({ label: section.label, items: section.chats })),
      groupClass: "history-group",
      groupLabelClass: "history-group-title",
      rowClass: (_chat, selected) => `list-row history-row${selected ? " active" : ""}`,
      rowAttributes: (_chat, selected) => ({ "aria-current": selected ? "true" : undefined }),
      rowContent: (chat, context) => this.rowContent(chat, context),
      empty: () => this.empty(),
      onActivate: (chat) => void actions.openChat(chat.id),
      canActivate: () => !this.renaming,
      onDelete: (chat) => void actions.deleteChat(chat.id).catch(() => undefined)
    });
    this.root = this.list.root;
  }

  /** True while the inline rename input owns focus. */
  private editing(): boolean {
    const active = document.activeElement;
    return !!active && active !== this.search && this.list.listHost.contains(active);
  }

  update(state: State): void {
    this.lastState = state;
    this.list.setSelected(state.activeChatId ?? null);
    // The 2.5s poll re-renders the whole list; while the user is typing a new
    // title, defer that render so the input (and the caret) survives. The blur
    // handler re-renders with the latest state once the edit ends.
    if (this.renaming && this.editing()) return;
    this.render();
  }

  private render(): void {
    const state = this.lastState;
    if (!state) return;
    const needle = this.query.trim().toLowerCase();
    const chats = needle ? state.chats.filter((chat) => chat.title.toLowerCase().includes(needle)) : state.chats;
    // The base keys its signature on the selection, so a changed active chat
    // re-applies the active row without the view tracking it.
    this.list.render(chats, `${this.query}|${this.renaming ?? ""}`);
  }

  private empty(): HTMLElement {
    const searching = (this.lastState?.chats.length ?? 0) > 0;
    return h(
      "div",
      { class: "empty" },
      h("h2", { text: searching ? "Nothing matches" : "No chats yet" }),
      h("p", {
        text: searching
          ? `No conversation contains “${this.query.trim()}”.`
          : "Start a conversation and it will appear here."
      })
    );
  }

  private rowContent(chat: Chat, context: ListContext): Array<HTMLElement | null> {
    const renaming = this.renaming === chat.id;

    let titleArea: HTMLElement;
    if (renaming) {
      const input = h("input", { class: "history-rename", value: chat.title, "aria-label": `Rename ${chat.title}` });
      input.addEventListener("click", (event: Event) => event.stopPropagation());
      input.addEventListener("blur", () => {
        if (this.renaming !== chat.id) return;
        this.renaming = null;
        void actions.renameChat(chat.id, input.value).catch(() => undefined);
        this.render();
      });
      input.addEventListener("keydown", (event: KeyboardEvent) => {
        event.stopPropagation();
        if (event.key === "Enter") input.blur();
        if (event.key === "Escape") {
          this.renaming = null;
          this.render();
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
              this.render();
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
            class: `act-btn${context.confirming ? " danger" : ""}`,
            type: "button",
            text: context.confirming ? "✓" : "🗑",
            title: context.confirming ? "Click again to delete" : "Delete chat",
            "aria-label": context.confirming ? `Confirm deleting ${chat.title}` : `Delete ${chat.title}`,
            onclick: () => context.armDelete()
          })
        );

    return [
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
    ];
  }
}
