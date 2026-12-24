// Shared DOM stand-in for panel suites: installs the globals the panel
// modules expect at import time. Kept dependency-free like the code it fakes.
export class DomNode {
  children: DomNode[] = [];
  parent: DomNode | null = null;
  readonly isText: boolean;
  text = "";
  hidden = false;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = "";
  placeholder = "";
  disabled = false;
  title = "";
  id = "";
  type = "";
  rows = 1;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  readonly tagName: string;

  constructor(tagName = "#text", isText = false) {
    this.tagName = tagName.toUpperCase();
    this.isText = isText;
  }

  appendChild(child: DomNode): DomNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  append(...items: Array<DomNode | string>): void {
    for (const item of items) {
      if (typeof item === "string") {
        const textNode = new DomNode("#text", true);
        textNode.text = item;
        this.appendChild(textNode);
      } else {
        this.appendChild(item);
      }
    }
  }

  replaceChildren(...items: Array<DomNode | string>): void {
    // Mirror Chrome: detaching the focused element fires `blur` synchronously,
    // after the subtree is gone and before the new children are attached.
    const active = shim.activeElement;
    const removingActive = !!active && active !== this && this.contains(active);
    const removed = this.children;
    this.children = [];
    for (const child of removed) child.parent = null;
    if (removingActive && active) {
      shim.activeElement = null;
      active.dispatch("blur", {});
    }
    this.append(...items);
  }

  contains(node: DomNode | null): boolean {
    for (let current = node; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  get firstChild(): DomNode | null {
    return this.children[0] ?? null;
  }

  removeChild(child: DomNode): DomNode {
    this.children = this.children.filter((entry) => entry !== child);
    if (child.parent === this) child.parent = null;
    return child;
  }

  get textContent(): string {
    if (this.isText) return this.text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.children = [];
    if (value) {
      const textNode = new DomNode("#text", true);
      textNode.text = value;
      this.appendChild(textNode);
    }
  }

  get classList() {
    const self = this;
    return {
      toggle(name: string, force?: boolean) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        const shouldAdd = force ?? !set.has(name);
        if (shouldAdd) set.add(name);
        else set.delete(name);
        self.className = [...set].join(" ");
      },
      add(name: string) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        set.add(name);
        self.className = [...set].join(" ");
      }
    };
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "src") this.srcValue = value;
    if (name === "class") this.className = value;
    if (name === "value") this.value = value;
  }

  getAttribute(name: string): string | null {
    if (name === "src") return this.srcValue ?? null;
    return this.attributes.get(name) ?? null;
  }

  srcValue: string | undefined;

  get src(): string {
    return this.srcValue ?? "";
  }

  set src(value: string) {
    this.srcValue = value;
    this.attributes.set("src", value);
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(handler);
    this.listeners.set(type, existing);
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  focus(): void {
    shim.activeElement = this;
  }

  blur(): void {
    if (shim.activeElement === this) shim.activeElement = null;
    this.dispatch("blur", {});
  }

  querySelectorAll(): DomNode[] {
    return [];
  }
}

export const shim = {
  activeElement: null as DomNode | null,
  createElement(tag: string) {
    return new DomNode(tag);
  },
  createTextNode(text: string) {
    const node = new DomNode("#text", true);
    node.text = text;
    return node;
  },
  createDocumentFragment() {
    return new DomNode("#fragment");
  },
  getElementById() {
    return null;
  },
  addEventListener() {
    /* the panel only uses this for click-outside menu dismissal */
  }
};

Object.assign(globalThis, {
  document: shim,
  Node: DomNode,
  chrome: {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: async () => undefined,
      lastError: undefined
    }
  },
  window: {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
    innerHeight: 800
  },
  requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0)
});

export function collectButtons(node: DomNode): DomNode[] {
  const found: DomNode[] = [];
  if (node.tagName === "BUTTON") found.push(node);
  for (const child of node.children) found.push(...collectButtons(child));
  return found;
}

export function countByClass(node: DomNode, className: string): number {
  let total = node.className.split(/\s+/).includes(className) ? 1 : 0;
  for (const child of node.children) total += countByClass(child, className);
  return total;
}

export function findByClass(node: DomNode, className: string): DomNode | null {
  if (node.className.split(/\s+/).includes(className)) return node;
  for (const child of node.children) {
    const found = findByClass(child, className);
    if (found) return found;
  }
  return null;
}

export function allByClass(node: DomNode, className: string): DomNode[] {
  const found = node.className.split(/\s+/).includes(className) ? [node] : [];
  for (const child of node.children) found.push(...allByClass(child, className));
  return found;
}

export function textsByClass(node: DomNode, className: string): string[] {
  return allByClass(node, className).map((match) => match.textContent ?? "");
}
