import assert from "node:assert/strict";

class FakeShadowRoot {
  host: FakeNode;
  parentNode: FakeNode | null = null;
  constructor(host: FakeNode) {
    this.host = host;
  }

  getRootNode(): FakeShadowRoot {
    return this;
  }
}

class FakeNode {
  parentNode: FakeNode | null = null;
  shadowRoot: FakeShadowRoot | null = null;
  children: FakeNode[] = [];
  tagName = "DIV";
  disabled = false;
  attrs: Record<string, string> = {};
  box = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  pointerEvents = "auto";
  parentElement: FakeNode | null = null;
  fieldsetDisabled = false;

  constructor(tag = "DIV") {
    this.tagName = tag;
  }

  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getRootNode(): FakeNode | FakeShadowRoot {
    let current: FakeNode | FakeShadowRoot = this;
    while (current.parentNode) current = current.parentNode;
    return current;
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  closest(selector: string): FakeNode | null {
    if (selector === "fieldset[disabled]") {
      let current: FakeNode | null = this;
      while (current) {
        if (current.tagName === "FIELDSET" && current.disabled) return current;
        current = current.parentElement;
      }
      return null;
    }
    return null;
  }

  getBoundingClientRect() {
    return this.box;
  }
}

const elementAt = new Map<string, FakeNode>();

Object.assign(globalThis, {
  ShadowRoot: FakeShadowRoot,
  window: { innerWidth: 1000, innerHeight: 800, scrollX: 0, scrollY: 0 },
  getComputedStyle: (el: FakeNode) => ({ pointerEvents: el.pointerEvents }),
  document: {
    elementFromPoint: (x: number, y: number) => elementAt.get(`${Math.round(x)},${Math.round(y)}`) ?? null
  }
});

const { composedContains, deepElementFromPoint, isDisabled, pointerEventsBlocked, visibleRect } = await import(
  "../content/dom"
);

let passed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

const asNode = (node: FakeNode | FakeShadowRoot): Node => node as unknown as Node;
const asElement = (node: FakeNode): Element => node as unknown as Element;

console.log("\ncomposed containment");

check("finds a direct child", () => {
  const parent = new FakeNode();
  const child = parent.appendChild(new FakeNode());
  assert.equal(composedContains(asNode(parent), asNode(child)), true);
});

check("rejects an unrelated node", () => {
  const a = new FakeNode();
  const b = new FakeNode();
  assert.equal(composedContains(asNode(a), asNode(b)), false);
});

check("crosses a shadow boundary to the host", () => {
  const host = new FakeNode();
  const shadow = new FakeShadowRoot(host);
  host.shadowRoot = shadow;
  const inner = new FakeNode("BUTTON");
  inner.parentNode = shadow as unknown as FakeNode;

  assert.equal(composedContains(asNode(host), asNode(inner)), true, "host should contain its shadow content");
  assert.equal(composedContains(asNode(inner), asNode(host)), false, "shadow content does not contain the host");
});

check("handles nested shadow roots", () => {
  const outerHost = new FakeNode();
  const outerShadow = new FakeShadowRoot(outerHost);
  const innerHost = new FakeNode();
  innerHost.parentNode = outerShadow as unknown as FakeNode;
  const innerShadow = new FakeShadowRoot(innerHost);
  innerHost.shadowRoot = innerShadow;
  const deep = new FakeNode("SPAN");
  deep.parentNode = innerShadow as unknown as FakeNode;

  assert.equal(composedContains(asNode(outerHost), asNode(deep)), true);
});

check("stops at a detached subtree", () => {
  const detached = new FakeNode();
  const child = detached.appendChild(new FakeNode());
  assert.equal(composedContains(asNode(detached), asNode(child)), true);
  assert.equal(composedContains(asNode(new FakeNode()), asNode(child)), false);
});

console.log("\nshadow-piercing hit test");

check("descends into a shadow root", () => {
  const host = new FakeNode();
  const inner = new FakeNode("BUTTON");
  host.shadowRoot = {
    host,
    elementFromPoint: () => inner
  } as unknown as FakeShadowRoot;
  elementAt.set("10,10", host);

  const hit = deepElementFromPoint(10, 10);
  assert.equal(hit, asElement(inner));
});

check("returns the host when the shadow root has no hit", () => {
  const host = new FakeNode();
  host.shadowRoot = {
    host,
    elementFromPoint: () => null
  } as unknown as FakeShadowRoot;
  elementAt.set("20,20", host);

  const hit = deepElementFromPoint(20, 20);
  assert.equal(hit, asElement(host));
});

check("returns null for empty space", () => {
  assert.equal(deepElementFromPoint(999, 999), null);
});

console.log("\ndisabled detection");

check("detects the disabled attribute", () => {
  const button = new FakeNode("BUTTON");
  button.disabled = true;
  assert.equal(isDisabled(asElement(button)), true);
});

check("detects aria-disabled", () => {
  const div = new FakeNode("DIV");
  div.attrs["aria-disabled"] = "true";
  assert.equal(isDisabled(asElement(div)), true);
});

check("detects a disabled fieldset", () => {
  const fieldset = new FakeNode("FIELDSET");
  fieldset.disabled = true;
  const input = fieldset.appendChild(new FakeNode("INPUT"));
  assert.equal(isDisabled(asElement(input)), true);
});

check("allows an ordinary control", () => {
  assert.equal(isDisabled(asElement(new FakeNode("BUTTON"))), false);
});

console.log("\npointer-events suppression");

check("reports the suppressing ancestor", () => {
  const outer = new FakeNode();
  outer.pointerEvents = "none";
  const inner = outer.appendChild(new FakeNode("SPAN"));
  assert.equal(pointerEventsBlocked(asElement(inner)), asElement(outer));
});

check("returns null when nothing suppresses", () => {
  assert.equal(pointerEventsBlocked(asElement(new FakeNode("BUTTON"))), null);
});

console.log("\nvisible rect");

check("clips to the viewport", () => {
  const el = new FakeNode();
  el.box = { left: -50, top: -20, right: 200, bottom: 100, width: 250, height: 120, x: -50, y: -20 };
  const rect = visibleRect(asElement(el));
  assert.ok(rect);
  assert.equal(rect.left, 0);
  assert.equal(rect.top, 0);
  assert.equal(rect.right, 200);
  assert.equal(rect.bottom, 100);
});

check("returns null when fully off-screen", () => {
  const el = new FakeNode();
  el.box = { left: 1200, top: 0, right: 1300, bottom: 50, width: 100, height: 50, x: 1200, y: 0 };
  assert.equal(visibleRect(asElement(el)), null);
});

check("returns null for a zero-size box", () => {
  assert.equal(visibleRect(asElement(new FakeNode())), null);
});

console.log(`\n${passed} dom checks passed${process.exitCode ? " (with failures)" : ""}\n`);
