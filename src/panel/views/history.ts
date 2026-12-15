import { actions, type State } from "../store";
import { clear, h } from "../dom";

function when(timestamp: number): string {
  const date = new Date(timestamp);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export class HistoryView {
  readonly root: HTMLElement;
  private readonly listHost: HTMLElement;
  private readonly search: HTMLInputElement;
  private query = "";
  private signature = "";
  private renaming: string | null = null;

  constructor() {
    this.search = h("input", { placeholder: "Search chats", "aria-label": "Search chats" });
    this.search.addEventListener("input", () => {
      this.query = this.search.value;
      this.signature = "";
      this.render(this.lastState);
    });

    this.listHost = h("div", { class: "list" });

    this.root = h(
      "div",
      { class: "view-root" },
      h("div", { class: "scroller" }, h("div", { class: "search" }, this.search), this.listHost)
    );
  }

  private lastState: State | null = null;

  update(state: State): void {
    this.lastState = state;
    const signature = [
      this.query,
      state.activeChatId ?? "",
      ...state.chats.map((chat) => `${chat.id}:${chat.updatedAt}:${chat.title}:${chat.pinned ? 1 : 0}:${chat.messageCount}`)
    ].join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    this.render(state);
  }

  private render(state: State | null): void {
    if (!state) return;
    clear(this.listHost);

    const needle = this.query.trim().toLowerCase();
    const chats = needle ? state.chats.filter((chat) => chat.title.toLowerCase().includes(needle)) : state.chats;

    if (chats.length === 0) {
      this.listHost.append(
        h(
          "div",
          { class: "empty" },
          h("h2", { text: state.chats.length === 0 ? "No chats yet" : "Nothing matches" }),
          h("p", {
            text: state.chats.length === 0 ? "Start a conversation and it will appear here." : "Try a different search."
          })
        )
      );
      return;
    }

    for (const chat of chats) {
      const titleArea =
        this.renaming === chat.id
          ? (() => {
              const input = h("input", { value: chat.title });
              input.addEventListener("click", (event) => event.stopPropagation());
              input.addEventListener("blur", () => {
                void actions.renameChat(chat.id, input.value);
                this.renaming = null;
                this.signature = "";
                this.render(this.lastState);
              });
              input.addEventListener("keydown", (event) => {
                event.stopPropagation();
                if (event.key === "Enter") input.blur();
                if (event.key === "Escape") {
                  this.renaming = null;
                  this.signature = "";
                  this.render(this.lastState);
                }
              });
              queueMicrotask(() => input.focus());
              return input;
            })()
          : h("span", { class: "list-title", text: `${chat.pinned ? "★ " : ""}${chat.title}` });

      const row = h(
        "div",
        {
          class: `list-row${chat.id === state.activeChatId ? " active" : ""}`,
          role: "button",
          tabindex: 0,
          onclick: () => void actions.openChat(chat.id),
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === "Enter") void actions.openChat(chat.id);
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
            h("span", { text: "·" }),
            h("span", { text: `${chat.messageCount} message${chat.messageCount === 1 ? "" : "s"}` })
          )
        ),
        h(
          "div",
          { class: "list-actions", onclick: (event: Event) => event.stopPropagation() },
          h("button", {
            class: "icon-btn",
            type: "button",
            title: "Rename",
            text: "Edit",
            onclick: () => {
              this.renaming = chat.id;
              this.signature = "";
              this.render(this.lastState);
            }
          }),
          h("button", {
            class: "icon-btn",
            type: "button",
            title: "Pin",
            text: chat.pinned ? "Unpin" : "Pin",
            onclick: () => void actions.togglePin(chat.id)
          }),
          h("button", {
            class: "icon-btn",
            type: "button",
            title: "Delete",
            text: "Del",
            onclick: () => void actions.deleteChat(chat.id)
          })
        )
      );

      this.listHost.append(row);
    }
  }
}
