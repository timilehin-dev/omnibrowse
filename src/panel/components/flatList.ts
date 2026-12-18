import { clear, h, type Props } from "../dom";

/**
 * The panel's flat row list: a host element, identity-keyed redraw, an empty
 * state and view-supplied rows.
 *
 * `FlatList` is the primitive under the notebook lists. `ListDetail` wraps it
 * with a view head, selection, a detail pane and the two-step delete; Jobs uses
 * it directly for its two read-only runs, which have no selection or detail.
 * A row becomes a button (role, tab stop, activation keys) only when the view
 * supplies `onActivate`, so a read-only list never steals keyboard focus.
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

const INERT: ListContext = { selected: false, confirming: false, armDelete: () => {} };

export type FlatListConfig<T> = {
  /** Host classes; defaults to the `.list` column. */
  rootClass?: string;
  /** Stable identity: redraw and lookup key on it. */
  idOf: (item: T) => string;
  /** Per-item render signature; defaults to `idOf`. */
  signatureOf?: (item: T) => string;
  groups?: (items: T[]) => ListGroup<T>[];
  groupClass?: string;
  groupLabelClass?: string;
  rowClass: (item: T, context: ListContext) => string;
  /** Extra attributes, e.g. `aria-current` or `aria-pressed`. */
  rowAttributes?: (item: T, context: ListContext) => Record<string, string | undefined>;
  rowContent: (item: T, context: ListContext) => Array<HTMLElement | null>;
  /** Per-row state for views that track selection; defaults to inert. */
  context?: (item: T) => ListContext;
  /** Omitted views render plain rows; present views render button rows. */
  onActivate?: (item: T) => void;
  /** Keys that activate a row; defaults to Enter. */
  activateKeys?: string[];
  /** Blocks keyboard activation only, so a click can still activate the row. */
  canActivate?: (item: T) => boolean;
  empty: () => HTMLElement;
  /** Runs after every paint, for a view that owns markup around the rows. */
  afterDraw?: () => void;
};

/**
 * Coalesces a redraw requested while one is already running. Removing a focused
 * input blurs it synchronously, and a blur handler can ask for another render
 * from inside the first; nesting a second clear/append corrupts the list.
 */
export class Redraw {
  private active = false;
  private queued = false;

  constructor(private readonly paint: () => void) {}

  run(): void {
    if (this.active) {
      this.queued = true;
      return;
    }
    this.active = true;
    try {
      this.paint();
    } finally {
      this.active = false;
    }
    if (this.queued) {
      this.queued = false;
      this.run();
    }
  }
}

export class FlatList<T> {
  readonly root: HTMLElement;
  private entries: T[] = [];
  private signature: string | null = null;
  private readonly redraw: Redraw;

  constructor(private readonly config: FlatListConfig<T>) {
    this.root = h("div", { class: config.rootClass ?? "list" });
    this.redraw = new Redraw(() => this.draw());
  }

  get items(): T[] {
    return this.entries;
  }

  find(id: string): T | undefined {
    return this.entries.find((item) => this.config.idOf(item) === id);
  }

  /**
   * Draw the rows when their signature changes. `extra` carries view-level
   * state that is not part of an item (a query, a selection, an inline editor).
   */
  render(items: T[], extra = ""): void {
    this.entries = items;
    const identity = this.config.signatureOf ?? this.config.idOf;
    const signature = `${extra}|${items.map((item) => identity(item)).join(",")}`;
    if (signature === this.signature) return;
    this.signature = signature;
    this.redraw.run();
  }

  private draw(): void {
    clear(this.root);
    if (this.entries.length === 0) {
      this.root.append(this.config.empty());
    } else {
      const groups = this.config.groups ? this.config.groups(this.entries) : [{ items: this.entries }];
      for (const group of groups) this.root.append(...this.group(group));
    }
    this.config.afterDraw?.();
  }

  private group(group: ListGroup<T>): HTMLElement[] {
    const rows = group.items.map((item) => this.row(item));
    if (group.label === undefined) return rows;
    return [
      h(
        "div",
        { class: this.config.groupClass },
        h("div", { class: this.config.groupLabelClass, text: group.label }),
        ...rows
      )
    ];
  }

  private row(item: T): HTMLElement {
    const context = this.config.context?.(item) ?? INERT;
    const activate = this.config.onActivate;
    const props: Props = {
      class: this.config.rowClass(item, context),
      ...(activate ? { role: "button", tabindex: 0 } : {}),
      ...(this.config.rowAttributes?.(item, context) ?? {}),
      ...(activate
        ? { onclick: () => activate(item), onkeydown: (event: KeyboardEvent) => this.keydown(item, event) }
        : {})
    };
    return h("div", props, ...this.config.rowContent(item, context));
  }

  private keydown(item: T, event: KeyboardEvent): void {
    const keys = this.config.activateKeys ?? ["Enter"];
    if (!keys.includes(event.key)) return;
    if (this.config.canActivate && !this.config.canActivate(item)) return;
    if (event.key === " ") event.preventDefault();
    this.config.onActivate?.(item);
  }
}
