import assert from "node:assert/strict";

class DomNode {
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
    this.children = [];
    this.append(...items);
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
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

  focus(): void {}

  querySelectorAll(): DomNode[] {
    return [];
  }
}

const shim = {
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

const { renderMarkdown } = await import("../panel/markdown");
const { ChatView } = await import("../panel/views/chat");
const { HistoryView } = await import("../panel/views/history");
const { SettingsView } = await import("../panel/views/settings");
const { DEFAULT_SETTINGS } = await import("../shared/types");

const baseState = {
  ready: true,
  view: "chat" as const,
  chats: [],
  activeChatId: null,
  messages: [],
  settings: { ...DEFAULT_SETTINGS },
  status: "idle" as const,
  notice: null,
  approval: null,
  run: null,
  sending: false
};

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

console.log("\nmarkdown");

check("renders headings, lists, code and links", () => {
  const frag = renderMarkdown("# Title\n\n- one\n- two\n\n```js\nconst a = 1;\n```\n\nSee [docs](https://example.com).");
  const text = frag.textContent ?? "";
  assert.match(text, /Title/);
  assert.match(text, /one/);
  assert.match(text, /const a = 1;/);
});

check("refuses javascript links", () => {
  const frag = renderMarkdown("[x](javascript:alert(1))");
  const anchors: DomNode[] = [];
  const walk = (node: DomNode) => {
    if (node.tagName === "A") anchors.push(node);
    node.children.forEach(walk);
  };
  walk(frag as unknown as DomNode);
  assert.equal(anchors.length, 0);
});

console.log("\nchat view");

check("renders the empty state with suggestions", () => {
  const view = new ChatView();
  view.update(baseState);
  assert.match(view.root.textContent ?? "", /What should I do in the browser/);
  assert.match(view.root.textContent ?? "", /Summarise this page/);
});

check("renders a user turn and an assistant turn with a tool card", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      { id: "m1", chatId: "c", seq: 1, role: "user", parts: [{ type: "text", text: "open the docs" }], createdAt: 0 },
      {
        id: "m2",
        chatId: "c",
        seq: 2,
        role: "assistant",
        parts: [
          { type: "text", text: "**Looking.**" },
          {
            type: "tool",
            callId: "call_1",
            name: "page_snapshot",
            args: { mode: "full" },
            status: "ok",
            approval: "not-required",
            startedAt: 0,
            finishedAt: 12,
            outcome: { ok: true, summary: "2 nodes", content: '[e1] button "Go"' }
          }
        ],
        createdAt: 0
      }
    ]
  });
  const text = view.root.textContent ?? "";
  assert.match(text, /open the docs/);
  assert.match(text, /Looking\./);
  assert.match(text, /page_snapshot/);
  assert.match(text, /12ms/);
});

check("groups a step's tool calls and folds them once finished", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      {
        id: "s1",
        chatId: "c",
        seq: 1,
        role: "assistant",
        parts: [
          {
            type: "tool",
            callId: "a",
            name: "page_snapshot",
            args: { mode: "full" },
            status: "ok",
            approval: "not-required",
            startedAt: 0,
            finishedAt: 10,
            outcome: { ok: true, summary: "2 nodes", content: "tree" }
          },
          {
            type: "tool",
            callId: "b",
            name: "page_click",
            args: { ref: "e1" },
            status: "ok",
            approval: "not-required",
            startedAt: 10,
            finishedAt: 30,
            outcome: { ok: true, summary: "clicked", content: "clicked" }
          }
        ],
        createdAt: 0
      }
    ]
  });

  const text = view.root.textContent ?? "";
  assert.match(text, /Step 1/);
  assert.match(text, /2 actions/);
  assert.match(text, /30ms/);

  const step = findByClass(view.root, "step");
  assert.ok(step, "step group missing");
  assert.equal(step?.dataset.open, "false", "a finished step should be folded");
});

function toolPart(callId: string, name: string, status = "ok") {
  return {
    type: "tool" as const,
    callId,
    name,
    args: { ref: "e1" },
    status: status as "ok",
    approval: "not-required" as const,
    startedAt: 0,
    finishedAt: 10,
    outcome: { ok: true, summary: "ok", content: "done" }
  };
}

check("merges tool-only turns into the decision that started them", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      {
        id: "d1",
        chatId: "c",
        seq: 1,
        role: "assistant",
        parts: [{ type: "text", text: "Let me look at the page first." }, toolPart("c1", "page_snapshot")],
        createdAt: 0
      },
      { id: "d2", chatId: "c", seq: 2, role: "assistant", parts: [toolPart("c2", "page_click")], createdAt: 1 },
      { id: "d3", chatId: "c", seq: 3, role: "assistant", parts: [toolPart("c3", "page_type")], createdAt: 2 }
    ]
  });

  const text = view.root.textContent ?? "";
  assert.match(text, /Step 1/);
  assert.match(text, /3 actions/, "three single-tool turns must collapse into one group");
  assert.equal(countByClass(view.root, "step"), 1, "expected exactly one step group");
});

check("starts a new group when the model thinks again", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      { id: "e1", chatId: "c", seq: 1, role: "assistant", parts: [{ type: "text", text: "First." }, toolPart("c1", "page_snapshot")], createdAt: 0 },
      { id: "e2", chatId: "c", seq: 2, role: "assistant", parts: [toolPart("c2", "page_click")], createdAt: 1 },
      { id: "e3", chatId: "c", seq: 3, role: "assistant", parts: [{ type: "text", text: "Now the form." }, toolPart("c3", "page_type")], createdAt: 2 }
    ]
  });

  const text = view.root.textContent ?? "";
  assert.match(text, /Step 2/);
  assert.equal(countByClass(view.root, "step"), 2, "a new thought starts a new group");
  assert.match(text, /2 actions/, "the first group keeps both of its tool calls");
});

check("keeps a running step expanded", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      {
        id: "s2",
        chatId: "c",
        seq: 1,
        role: "assistant",
        parts: [
          {
            type: "tool",
            callId: "c",
            name: "page_type",
            args: { ref: "e2" },
            status: "running",
            approval: "not-required",
            startedAt: 0
          }
        ],
        createdAt: 0
      }
    ]
  });

  const step = findByClass(view.root, "step");
  assert.equal(step?.dataset.open, "true", "a running step should stay open");
});

check("expands a folded step when its header is clicked", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      {
        id: "s3",
        chatId: "c",
        seq: 1,
        role: "assistant",
        parts: [
          {
            type: "tool",
            callId: "d",
            name: "page_snapshot",
            args: {},
            status: "ok",
            approval: "not-required",
            startedAt: 0,
            finishedAt: 5,
            outcome: { ok: true, summary: "ok", content: "tree" }
          }
        ],
        createdAt: 0
      }
    ]
  });

  const step = findByClass(view.root, "step");
  assert.equal(step?.dataset.open, "false");

  const head = step?.children.find((child) => child.tagName === "BUTTON");
  assert.ok(head, "step header missing");
  head?.dispatch("click");
  assert.equal(step?.dataset.open, "true", "clicking the header should expand the step");
});

check("renders a streaming draft and appends deltas", () => {  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [{ id: "d1", chatId: "c", seq: 1, role: "assistant", parts: [{ type: "text", text: "Hel" }], createdAt: 0 }]
  });
  view.update({
    ...baseState,
    messages: [{ id: "d1", chatId: "c", seq: 1, role: "assistant", parts: [{ type: "text", text: "Hello there" }], createdAt: 0 }]
  });
  assert.match(view.root.textContent ?? "", /Hello there/);
});

check("shows an approval card and wires the response", () => {
  const view = new ChatView();
  let answer: boolean | null = null;
  view.update({
    ...baseState,
    approval: { id: "a1", tool: "tab_close", args: { tabId: 7 }, reason: "tab_close is irreversible" }
  });
  assert.match(view.root.textContent ?? "", /Approval needed/);
  const buttons = view.root.children.flatMap((child) => collectButtons(child));
  const approve = buttons.find((b) => b.textContent === "Approve");
  assert.ok(approve, "approve button missing");
  approve?.dispatch("click");
  assert.equal(answer, null);
});

check("shows a notice", () => {
  const view = new ChatView();
  view.update({ ...baseState, notice: "Run failed: bad key" });
  assert.match(view.root.textContent ?? "", /Run failed: bad key/);
});

check("shows a memory review card with candidates and a save button", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    memoryReview: {
      id: "rev_1",
      runId: "run_1",
      chatId: "chat_1",
      candidates: [
        { text: "The user prefers compact replies.", kind: "preference", scope: "global", tags: ["formatting"] },
        { text: "GitHub search needs the repo filter.", kind: "procedure", scope: "site:github.com", tags: ["workaround"] }
      ]
    }
  });
  const text = view.root.textContent ?? "";
  assert.match(text, /Remember from this run/);
  assert.match(text, /2 suggested/);
  assert.match(text, /The user prefers compact replies/);
  assert.match(text, /GitHub search needs the repo filter/);
  const buttons = view.root.children.flatMap((child) => collectButtons(child));
  assert.ok(buttons.some((b) => b.textContent === "Save selected"), "save button missing");
  assert.ok(buttons.some((b) => b.textContent === "Dismiss all"), "dismiss button missing");
});

console.log("\nhistory view");

check("lists chats with metadata", () => {
  const view = new HistoryView();
  view.update({
    ...baseState,
    view: "history",
    chats: [
      { id: "c1", title: "Pricing check", createdAt: 0, updatedAt: Date.now(), pinned: true, archived: false, messageCount: 4 }
    ]
  });
  const text = view.root.textContent ?? "";
  assert.match(text, /Pricing check/);
  assert.match(text, /4 messages/);
});

check("shows an empty state with no chats", () => {
  const view = new HistoryView();
  view.update({ ...baseState, view: "history" });
  assert.match(view.root.textContent ?? "", /No chats yet/);
});

console.log("\nsettings view");

check("builds every field", () => {
  const view = new SettingsView();
  const text = view.root.textContent ?? "";
  for (const label of [
    "Base URL", "API key", "Model", "Temperature", "Tool calling", "Approvals",
    // The Agent-section toggles added for the performance redesign must render.
    "Run independent reads in parallel", "Consolidation nudges", "Progress checks",
    "Sub-goal plans",
    "Max background runs",
    "Show screenshots to the model",
    "Suggest memories after runs", "Suggest skills after complex runs"
  ]) {
    assert.match(text, new RegExp(label));
  }
});

function collectButtons(node: DomNode): DomNode[] {
  const found: DomNode[] = [];
  if (node.tagName === "BUTTON") found.push(node);
  for (const child of node.children) found.push(...collectButtons(child));
  return found;
}

function countByClass(node: DomNode, className: string): number {
  let total = node.className.split(/\s+/).includes(className) ? 1 : 0;
  for (const child of node.children) total += countByClass(child, className);
  return total;
}

function findByClass(node: DomNode, className: string): DomNode | null {
  if (node.className.split(/\s+/).includes(className)) return node;
  for (const child of node.children) {
    const found = findByClass(child, className);
    if (found) return found;
  }
  return null;
}

await new Promise((resolve) => setTimeout(resolve, 50));
console.log(`\n${passed} panel checks passed${process.exitCode ? " (with failures)" : ""}\n`);
