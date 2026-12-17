type Child = Node | string | number | null | undefined | false;

export type Props = Record<string, unknown>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);

  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;

      if (key === "class") {
        el.className = String(value);
      } else if (key === "text") {
        el.textContent = String(value);
      } else if (key.startsWith("on") && typeof value === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      } else if (key === "style" && typeof value === "object") {
        Object.assign(el.style, value as Partial<CSSStyleDeclaration>);
      } else if (key === "dataset" && typeof value === "object") {
        Object.assign(el.dataset, value as Record<string, string>);
      } else if (key in el) {
        (el as unknown as Record<string, unknown>)[key] = value;
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }

  append(el, children);
  return el;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(node: Node): void {
  // replaceChildren detaches the whole subtree in one step. A manual
  // firstChild/removeChild loop can throw NotFoundError: removing a focused
  // input fires `blur` synchronously, and a blur handler that re-renders into
  // the same host mutates the child list mid-loop.
  const host = node as Partial<Pick<Element, "replaceChildren">>;
  if (typeof host.replaceChildren === "function") {
    host.replaceChildren();
    return;
  }
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function button(label: string, props: Props, onClick: () => void): HTMLButtonElement {
  return h("button", { ...props, type: "button", onclick: onClick, text: label });
}
