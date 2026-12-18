import { clear, h } from "../dom";
import { FlatList } from "./flatList";
import type { ListContext, ListGroup } from "./flatList";
import { viewShell } from "./viewShell";

/**
 * Shared scaffold for the panel's notebook views: a header, a scrollable list
 * with selection, an optional detail pane, and the two-step delete used by the
 * History and Clippings notebooks.
 *
 * Rows and their redraw are `FlatList`'s job; this class adds the view head,
 * the count, selection, the detail pane and delete arming. The view still
 * supplies the row and detail markup through callbacks, so each notebook keeps
 * its own classes, labels and empty state while the repeated wiring lives here.
 */

export type { ListContext, ListGroup } from "./flatList";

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
  private readonly count: HTMLElement;
  private readonly list: FlatList<T>;
  private readonly detailHost: HTMLElement | null;
  private extra = "";
  private selectedId: string | null = null;
  private pendingDelete: string | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly config: ListDetailConfig<T>) {
    this.list = new FlatList<T>({
      idOf: config.idOf,
      signatureOf: config.signatureOf,
      groups: config.groups,
      groupClass: config.groupClass,
      groupLabelClass: config.groupLabelClass,
      rowClass: (item, context) => config.rowClass(item, context.selected),
      rowAttributes: (item, context) => config.rowAttributes?.(item, context.selected) ?? {},
      rowContent: config.rowContent,
      context: (item) => this.context(item),
      onActivate: config.onActivate,
      activateKeys: config.activateKeys,
      canActivate: config.canActivate,
      empty: config.empty,
      afterDraw: () => this.afterDraw()
    });
    this.listHost = this.list.root;
    this.detailHost = config.detail ? h("div") : null;
    const shell = viewShell(
      { rootClass: config.rootClass, title: config.title, hint: config.hint },
      config.header ?? null,
      this.listHost,
      this.detailHost
    );
    this.root = shell.root;
    this.count = shell.count;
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
    this.repaint();
  }

  /**
   * Draw the list and detail when the signature changes. `extra` carries
   * view-level state that is not part of an item (a query, an inline editor).
   */
  render(items: T[], extra = ""): void {
    this.extra = extra;
    // A row that vanished while armed (deleted elsewhere) must not stay armed.
    // Selection is left to the view: History filters its list without losing
    // the active chat.
    if (this.pendingDelete && !items.some((item) => this.config.idOf(item) === this.pendingDelete)) {
      this.disarm();
    }
    this.list.render(items, this.stateKey());
  }

  /** Arm the delete, or run it when the same row is clicked again. */
  armDelete(id: string): void {
    if (this.deleteTimer) clearTimeout(this.deleteTimer);
    if (this.pendingDelete === id) {
      const item = this.list.find(id);
      this.disarm();
      if (item) void this.config.onDelete?.(item);
      // Redraw un-armed now: an async delete may take a moment, and a failed
      // one must not leave the row looking like it is still confirming.
      this.repaint();
      return;
    }
    this.pendingDelete = id;
    this.deleteTimer = setTimeout(() => {
      this.disarm();
      this.repaint();
    }, this.config.deleteDelayMs ?? 3000);
    this.repaint();
  }

  private repaint(): void {
    this.list.render(this.list.items, this.stateKey());
  }

  private stateKey(): string {
    return `${this.selectedId ?? ""}|${this.pendingDelete ?? ""}|${this.extra}`;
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

  private afterDraw(): void {
    this.count.textContent = this.config.count(this.list.items);
    if (!this.detailHost) return;
    clear(this.detailHost);
    if (!this.config.detail) return;
    const selected = this.selectedId ? this.list.find(this.selectedId) : undefined;
    if (selected) this.detailHost.append(this.config.detail(selected, this.context(selected)));
  }
}
