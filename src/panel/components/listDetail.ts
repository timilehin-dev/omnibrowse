import { clear, h } from "../dom";

/**
 * Shared scaffold for the panel's notebook views: a header, a scrollable list
 * with selection, an optional detail pane, and the two-step delete used by the
 * History and Clippings notebooks.
 *
 * The component owns structure and state only. A view supplies the row and
 * detail markup through callbacks, so each notebook keeps its own classes,
 * labels and empty state while the repeated wiring lives here.
 */

export type ListGroup<T> = {
  /** Section heading; a group without one renders as a flat run of rows. */
  label?: string;
  items: T[];
};

export type ListContext = {
  selected: boolean;
  confirming: boolean;
  /** Arm or confirm the two-step delete for this row. */
  armDelete: () => void;
};

export type ListDetailConfig<T> = {
  /** Root classes, e.g. `"view-root history-view"`. */
  rootClass: string;
  title: string;
  hint: string;
  /** Controls pinned above the list, such as a search field. */
  header?: HTMLElement;
  /** Stable identity: selection, delete and the render signature key on it. */
  idOf: (item: T) => string;
  /** Per-item render signature; defaults to `idOf`. */
  signatureOf?: (item: T) => string;
  count: (items: T[]) => string;
  groups?: (items: T[]) => ListGroup<T>[];
  groupClass?: string;
  groupLabelClass?: string;
  rowClass: (item: T, selected: boolean) => string;
  /** Extra attributes, e.g. `aria-current` or `aria-pressed`. */
  rowAttributes?: (item: T, selected: boolean) => Record<string, string | undefined>;
  rowContent: (item: T, context: ListContext) => Array<HTMLElement | null>;
  /** Detail pane markup; omitted views are list-only. */
  detail?: (item: T, context: ListContext) => HTMLElement;
  empty: () => HTMLElement;
  onActivate?: (item: T) => void;
  /** Keys that activate a row; defaults to Enter. */
  activateKeys?: string[];
  /** Blocks keyboard activation only, so a click can still activate the row. */
  canActivate?: (item: T) => boolean;
  /** Runs on the second delete click. The view refreshes its own items. */
  onDelete?: (item: T) => void | Promise<void>;
  deleteDelayMs?: number;
};

export class ListDetail<T> {
  readonly root: HTMLElement;
  readonly listHost: HTMLElement;
  private readonly detailHost: HTMLElement | null;
  private readonly count: HTMLElement;
  private items: T[] = [];
  private extra = "";
  private selectedId: string | null = null;
  private pendingDelete: string | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | null = null;
  private signature: string | null = null;
  private rendering = false;
  private pendingRender = false;

  constructor(private readonly config: ListDetailConfig<T>) {
    this.count = h("span", { class: "desk-mono", text: "" });
    this.listHost = h("div", { class: "list" });
    this.detailHost = config.detail ? h("div") : null;
    this.root = h(
      "div",
      { class: config.rootClass },
      h(
        "div",
        { class: "view-head" },
        h(
          "div",
          {},
          h("h2", { class: "view-title", text: config.title }),
          h("p", { class: "view-hint", text: config.hint })
        ),
        this.count
      ),
      h("div", { class: "scroller" }, config.header ?? null, this.listHost, this.detailHost)
    );
  }

  get selected(): string | null {
    return this.selectedId;
  }

  /** Set selection without drawing; the next render picks it up. */
  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  /** Select and redraw, for views that own their selection. */
  select(id: string | null): void {
    this.selectedId = id;
    this.render(this.items, this.extra);
  }

  /**
   * Draw the list and detail when the signature changes. `extra` carries
   * view-level state that is not part of an item (a query, an inline editor).
   */
  render(items: T[], extra = ""): void {
    this.items = items;
    this.extra = extra;
    // A row that vanished while armed (deleted elsewhere) must not stay armed.
    // Selection is left to the view: History filters its list without losing
    // the active chat.
    if (this.pendingDelete && !items.some((item) => this.config.idOf(item) === this.pendingDelete)) {
      this.disarm();
    }
    const signature = [
      this.selectedId ?? "",
      this.pendingDelete ?? "",
      extra,
      items.map((item) => (this.config.signatureOf ?? this.config.idOf)(item)).join(",")
    ].join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    this.draw();
  }

  /** Arm the delete, or run it when the same row is clicked again. */
  armDelete(id: string): void {
    if (this.deleteTimer) clearTimeout(this.deleteTimer);
    if (this.pendingDelete === id) {
      const item = this.items.find((entry) => this.config.idOf(entry) === id);
      this.disarm();
      if (item) void this.config.onDelete?.(item);
      // Redraw un-armed now: an async delete may take a moment, and a failed
      // one must not leave the row looking like it is still confirming.
      this.render(this.items, this.extra);
      return;
    }
    this.pendingDelete = id;
    this.deleteTimer = setTimeout(() => {
      this.disarm();
      this.render(this.items, this.extra);
    }, this.config.deleteDelayMs ?? 3000);
    this.render(this.items, this.extra);
  }

  private disarm(): void {
    if (this.deleteTimer) clearTimeout(this.deleteTimer);
    this.deleteTimer = null;
    this.pendingDelete = null;
  }

  private context(item: T): ListContext {
    const id = this.config.idOf(item);
    return {
      selected: id === this.selectedId,
      confirming: id === this.pendingDelete,
      armDelete: () => this.armDelete(id)
    };
  }

  private groups(items: T[]): ListGroup<T>[] {
    return this.config.groups ? this.config.groups(items) : [{ items }];
  }

  private draw(): void {
    // A redraw can fire from a listener while this one is still rebuilding the
    // list (removing a focused input blurs it synchronously). Coalesce that
    // into one follow-up pass instead of nesting a second clear/append.
    if (this.rendering) {
      this.pendingRender = true;
      return;
    }
    this.rendering = true;
    try {
      this.drawNow();
    } finally {
      this.rendering = false;
    }
    if (this.pendingRender) {
      this.pendingRender = false;
      this.draw();
    }
  }

  private drawNow(): void {
    this.count.textContent = this.config.count(this.items);
    clear(this.listHost);
    if (this.detailHost) clear(this.detailHost);

    if (this.items.length === 0) {
      this.listHost.append(this.config.empty());
      return;
    }

    for (const group of this.groups(this.items)) {
      const rows = group.items.map((item) => this.row(item));
      if (group.label === undefined) {
        this.listHost.append(...rows);
      } else {
        this.listHost.append(
          h(
            "div",
            { class: this.config.groupClass },
            h("div", { class: this.config.groupLabelClass, text: group.label }),
            ...rows
          )
        );
      }
    }

    const selected = this.items.find((item) => this.config.idOf(item) === this.selectedId);
    if (selected && this.detailHost && this.config.detail) {
      this.detailHost.append(this.config.detail(selected, this.context(selected)));
    }
  }

  private row(item: T): HTMLElement {
    const context = this.context(item);
    return h(
      "div",
      {
        class: this.config.rowClass(item, context.selected),
        role: "button",
        tabindex: 0,
        ...(this.config.rowAttributes?.(item, context.selected) ?? {}),
        onclick: () => this.config.onActivate?.(item),
        onkeydown: (event: KeyboardEvent) => this.keydown(item, event)
      },
      ...this.config.rowContent(item, context)
    );
  }

  private keydown(item: T, event: KeyboardEvent): void {
    const keys = this.config.activateKeys ?? ["Enter"];
    if (!keys.includes(event.key)) return;
    if (this.config.canActivate && !this.config.canActivate(item)) return;
    if (event.key === " ") event.preventDefault();
    this.config.onActivate?.(item);
  }
}
