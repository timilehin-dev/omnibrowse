import { clear, h } from "../dom";
import { Redraw } from "./flatList";
import { viewShell } from "./viewShell";

/**
 * Read-only sectioned list for the Ledger notebook: a view head, then sections
 * with a title and full count over a bounded run of rows, each expandable with
 * a show-more control, plus the notebook's empty state.
 *
 * It deliberately does not build on `ListDetail`: ledger rows carry no
 * selection, detail pane or per-row delete, so wrapping them in a selectable
 * scaffold would invent state the notebook never had. What is worth sharing is
 * the section mechanics (limits, expansion, the bounded run of rows) and the
 * view shell, which live here. The view keeps its own item markup and classes.
 */

export type SectionGroup<T> = {
  key: string;
  title: string;
  items: T[];
};

export type SectionListClasses = {
  root: string;
  sections: string;
  section: string;
  head: string;
  title: string;
  count: string;
  group: string;
  more: string;
};

export type SectionListConfig<T> = {
  title: string;
  hint: string;
  classes: SectionListClasses;
  /** Rows shown per section before the show-more control. */
  limit: number;
  /** Rows shown when a section is expanded; defaults to 60. */
  expandedLimit?: number;
  count: (groups: SectionGroup<T>[]) => string;
  item: (item: T) => HTMLElement;
  empty: () => HTMLElement;
};

export class SectionList<T> {
  readonly root: HTMLElement;
  private readonly count: HTMLElement;
  private readonly sections: HTMLElement;
  private readonly redraw: Redraw;
  private groups: SectionGroup<T>[] = [];
  private readonly expanded = new Set<string>();

  constructor(private readonly config: SectionListConfig<T>) {
    this.sections = h("div", { class: config.classes.sections });
    const shell = viewShell({ rootClass: config.classes.root, title: config.title, hint: config.hint }, this.sections);
    this.root = shell.root;
    this.count = shell.count;
    this.redraw = new Redraw(() => this.draw());
  }

  /** Draw the current sections; the view calls this when its data changes. */
  render(groups: SectionGroup<T>[]): void {
    this.groups = groups;
    this.redraw.run();
  }

  private draw(): void {
    this.count.textContent = this.config.count(this.groups);
    clear(this.sections);
    if (this.groups.length === 0) {
      this.sections.append(this.config.empty());
      return;
    }
    for (const group of this.groups) this.sections.append(this.section(group));
  }

  private section(group: SectionGroup<T>): HTMLElement {
    const { classes, limit } = this.config;
    const expanded = this.expanded.has(group.key);
    const visible = group.items.slice(0, expanded ? (this.config.expandedLimit ?? 60) : limit);
    const host = h("div", { class: classes.group }, ...visible.map((item) => this.config.item(item)));

    const hidden = group.items.length - limit;
    if (hidden > 0) {
      host.append(
        h("button", {
          class: classes.more,
          type: "button",
          text: expanded ? "Show less" : `Show ${hidden} more`,
          "aria-expanded": String(expanded),
          "aria-label": expanded ? `Collapse ${group.title}` : `Show all ${group.title}`,
          onclick: () => this.toggle(group.key)
        })
      );
    }

    return h(
      "section",
      { class: classes.section },
      h(
        "div",
        { class: classes.head },
        h("h3", { class: classes.title, text: group.title }),
        h("span", { class: classes.count, text: String(group.items.length) })
      ),
      host
    );
  }

  private toggle(key: string): void {
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    this.draw();
  }
}
