import { h } from "../dom";

/**
 * The notebook shell: a view head with a title, hint and count slot, then a
 * scrollable body. `ListDetail` puts a list (and optional detail) in the body;
 * `SectionList` puts sectioned rows there.
 */
export type ViewShell = {
  root: HTMLElement;
  count: HTMLElement;
};

export function viewShell(
  config: { rootClass: string; title: string; hint: string },
  ...body: Array<Node | null>
): ViewShell {
  const count = h("span", { class: "desk-mono", text: "" });
  const root = h(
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
      count
    ),
    h("div", { class: "scroller" }, ...body)
  );
  return { root, count };
}
