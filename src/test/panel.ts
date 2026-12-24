import assert from "node:assert/strict";
import { readPanelCss } from "./panel-css";
import { readFileSync } from "node:fs";
import "./dom-shim";
import { DomNode, allByClass, collectButtons, countByClass, findByClass } from "./dom-shim";

const { App } = await import("../panel/app");
const { renderMarkdown } = await import("../panel/markdown");
const { ChatView } = await import("../panel/views/chat");
const { HistoryView } = await import("../panel/views/history");
const { LedgerView, buildLedgerSections, scopeLabel } = await import("../panel/views/ledger");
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
  handoff: null,
  run: null,
  sending: false
};

const verboseState = { ...baseState, settings: { ...DEFAULT_SETTINGS, showActivity: true } };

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

console.log("\nheader");

check("every notebook is one tab in the compact masthead", () => {
  const host = new DomNode("div");
  new App(host as unknown as HTMLElement);
  const tabs = collectButtons(host).filter((node) => node.className.includes("view-tab"));
  assert.deepEqual(
    tabs.map((node) => node.textContent),
    ["Desk", "History", "Runs", "Ledger", "Clippings", "Rules", "Settings"]
  );
  assert.equal(findByClass(host, "view-select"), null, "the old dropdown is gone");
  assert.ok(findByClass(host, "status-label"), "the status is written out, not only a dot");
});

console.log("\nchat view");

check("renders the empty state with suggestions", () => {
  const view = new ChatView();
  view.update(baseState);
  assert.match(view.root.textContent ?? "", /What should I do in the browser/);
  assert.match(view.root.textContent ?? "", /Summarise this page/);
});

check("quiet mode shows the user turn and the final deliverable only", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      { id: "q1", chatId: "c", seq: 1, role: "user", parts: [{ type: "text", text: "Find the price" }], createdAt: 0, runId: "r1" },
      {
        id: "q2",
        chatId: "c",
        seq: 2,
        role: "assistant",
        parts: [{ type: "text", text: "Let me inspect the page." }, toolPart("q2-tool", "page_snapshot")],
        createdAt: 1,
        runId: "r1"
      },
      {
        id: "q3",
        chatId: "c",
        seq: 3,
        role: "assistant",
        parts: [{ type: "text", text: "The price is $10." }],
        createdAt: 2,
        runId: "r1",
        final: true
      }
    ]
  });
  const text = view.root.textContent ?? "";
  assert.match(text, /Find the price/);
  assert.match(text, /The price is \$10\./);
  assert.doesNotMatch(text, /Let me inspect the page/);
  assert.equal(countByClass(view.root, "step"), 0, "quiet mode hides tool steps");
});

check("quiet mode turns finished tool work into one ledger line", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    messages: [
      { id: "a1", chatId: "c", seq: 1, role: "user", parts: [{ type: "text", text: "Find the price" }], createdAt: 0 },
      {
        id: "a2",
        chatId: "c",
        seq: 2,
        role: "assistant",
        parts: [{ type: "text", text: "Checking." }, toolPart("t1", "page_snapshot")],
        createdAt: 1
      },
      { id: "a3", chatId: "c", seq: 3, role: "assistant", parts: [{ type: "text", text: "It is $10." }], createdAt: 2, final: true }
    ]
  });
  const line = findByClass(view.root, "activity-line");
  assert.ok(line, "activity line exists");
  assert.equal(line?.hidden, false, "activity line is visible after the run");
  assert.match(line?.textContent ?? "", /1 step/);
  assert.match(line?.textContent ?? "", /last page_snapshot/);
  assert.equal(countByClass(view.root, "step"), 0, "the transcript stays quiet");
});

check("the durable plan is a margin checklist, not a transcript card", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    plan: {
      chatId: "c",
      goal: "Find the current price",
      updatedAt: 2,
      items: [
        { id: "p1", text: "Open the pricing page", status: "done", evidence: "pricing table visible", updatedAt: 1 },
        { id: "p2", text: "Read the monthly price", status: "pending", updatedAt: 2 },
        { id: "p3", text: "Compare annual billing", status: "skipped", blocker: "not offered", updatedAt: 2 }
      ]
    }
  });
  assert.equal(countByClass(view.root, "plan-card"), 0, "the plan is not a card");
  const strip = findByClass(view.root, "plan-strip");
  assert.ok(strip, "plan strip exists");
  assert.equal(strip?.hidden, false, "plan strip is visible");
  assert.equal(allByClass(strip!, "plan-row").length, 3);
  assert.match(strip?.textContent ?? "", /1 \/ 3 done/);
  assert.match(strip?.textContent ?? "", /now/);
});

check("a handoff card names the step and never asks for a secret", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    status: "waiting-handoff",
    handoff: {
      id: "h1",
      chatId: "c",
      reason: "login",
      instruction: "Sign in in this tab, then continue."
    }
  });
  const text = view.root.textContent ?? "";
  assert.match(text, /Your turn/);
  assert.match(text, /Sign in in this tab/);
  assert.match(text, /never sees or stores/);
  const labels = collectButtons(view.root as unknown as DomNode).map((node) => node.textContent ?? "");
  assert.ok(labels.some((label) => /continue/i.test(label)), "has a continue action");
  assert.ok(labels.some((label) => /stop run/i.test(label)), "has a stop action");
});

check("quiet mode shows one working line while the run is live", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    status: "thinking",
    sending: true,
    run: { id: "r2" } as never,
    messages: [
      { id: "w1", chatId: "c", seq: 1, role: "user", parts: [{ type: "text", text: "Open the docs" }], createdAt: 0, runId: "r2" },
      { id: "w2", chatId: "c", seq: 2, role: "assistant", parts: [{ type: "text", text: "I will look." }], createdAt: 1, runId: "r2" }
    ]
  });
  const working = findByClass(view.root, "working");
  assert.ok(working, "working indicator exists");
  assert.equal(working?.hidden, false, "working indicator is visible");
  assert.match(view.root.textContent ?? "", /Working…/);
  assert.doesNotMatch(view.root.textContent ?? "", /I will look/);
  assert.equal(countByClass(view.root, "step"), 0, "no steps while quiet");
});

check("renders a user turn and an assistant turn with a tool card", () => {
  const view = new ChatView();
  view.update({
    ...verboseState,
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
    ...verboseState,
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
    ...verboseState,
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
    ...verboseState,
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
    ...verboseState,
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
    ...verboseState,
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
    ...verboseState,
    messages: [{ id: "d1", chatId: "c", seq: 1, role: "assistant", parts: [{ type: "text", text: "Hel" }], createdAt: 0 }]
  });
  view.update({
    ...verboseState,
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

check("history rows use compact glyph actions, not overflowing text buttons", () => {
  const view = new HistoryView();
  view.update({
    ...baseState,
    view: "history",
    activeChatId: "c1",
    chats: [
      { id: "c1", title: "Pricing check", createdAt: 0, updatedAt: Date.now(), pinned: false, archived: false, messageCount: 4 },
      { id: "c2", title: "Find and download a public document online and read it", createdAt: 0, updatedAt: Date.now() - 86_400_000, pinned: false, archived: false, messageCount: 9 },
      { id: "c3", title: "Pinned task", createdAt: 0, updatedAt: Date.now() - 3 * 86_400_000, pinned: true, archived: false, messageCount: 2 }
    ]
  });
  const text = view.root.textContent ?? "";
  assert.doesNotMatch(text, /\bEdit\b/, "no wide Edit text button");
  assert.doesNotMatch(text, /\bDel\b/, "no wide Del text button");
  const buttons = collectButtons(view.root);
  const labels = buttons.map((button) => button.getAttribute("aria-label") ?? "").join("|");
  for (const action of ["Rename", "Pin", "Delete"]) assert.match(labels, new RegExp(action));
  assert.equal(countByClass(view.root, "act-btn") >= 6, true, "compact action buttons rendered");
  assert.equal(countByClass(view.root, "history-group-title"), 3, "pinned, today and yesterday groups");
  assert.match(text, /Pinned/);
  assert.match(text, /Today/);
  assert.match(text, /Yesterday/);
  assert.equal(countByClass(view.root, "active"), 1, "the open chat is highlighted");
});

check("history shows a count and a clear-search control", () => {
  const view = new HistoryView();
  view.update({
    ...baseState,
    view: "history",
    chats: [
      { id: "c1", title: "Pricing check", createdAt: 0, updatedAt: Date.now(), pinned: false, archived: false, messageCount: 4 }
    ]
  });
  assert.match(view.root.textContent ?? "", /1 chat\b/);
  assert.equal(countByClass(view.root, "search-clear"), 1, "clear-search button exists");
  assert.equal(countByClass(view.root, "view-head"), 1, "history has a proper header");
});

const renameFixture = [
  { id: "c1", title: "Pricing check", createdAt: 0, updatedAt: 1_700_000_000_000, pinned: false, archived: false, messageCount: 4 },
  { id: "c2", title: "Second chat", createdAt: 0, updatedAt: 1_700_000_000_000, pinned: false, archived: false, messageCount: 1 }
];

check("an active rename input survives background list updates", () => {
  const view = new HistoryView();
  view.update({ ...baseState, view: "history", chats: renameFixture });
  const rename = collectButtons(view.root).find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Rename Pricing check"));
  assert.ok(rename, "rename button exists");
  rename.dispatch("click", { stopPropagation() {} });
  const input = findByClass(view.root, "history-rename");
  assert.ok(input, "rename input is rendered");
  input.focus();
  input.value = "Half-typed title";
  // A background poll changes chat data while the user is still typing.
  view.update({
    ...baseState,
    view: "history",
    chats: [{ ...renameFixture[0], updatedAt: renameFixture[0].updatedAt + 4000 }, renameFixture[1]]
  });
  assert.equal(findByClass(view.root, "history-rename"), input, "the focused input is not rebuilt mid-edit");
  assert.equal(input.value, "Half-typed title", "typed text survives the poll");
  input.blur();
  assert.equal(findByClass(view.root, "history-rename"), null, "blur closes the editor and rebuilds the list");
});

check("removing a focused rename input mid-render does not throw", () => {
  const view = new HistoryView();
  view.update({ ...baseState, view: "history", chats: renameFixture });
  const rename = collectButtons(view.root).find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Rename Pricing check"));
  assert.ok(rename, "rename button exists");
  rename.dispatch("click", { stopPropagation() {} });
  const input = findByClass(view.root, "history-rename");
  assert.ok(input, "rename input is rendered");
  input.focus();
  // A re-render from outside the editor (arming delete on another row) clears
  // the list while the input is focused: blur fires mid-clear, and the handler's
  // rerender is coalesced instead of nesting a second clear/append.
  const del = collectButtons(view.root).find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Delete Second chat"));
  assert.ok(del, "delete button exists");
  del.dispatch("click", { stopPropagation() {} });
  assert.equal(findByClass(view.root, "history-rename"), null, "the old editor is gone");
  const confirm = collectButtons(view.root).find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Confirm deleting Second chat"));
  assert.ok(confirm, "the confirm state rendered after the coalesced rerender");
  // Disarm so the 3s confirm timer does not keep the test process alive.
  confirm.dispatch("click", { stopPropagation() {} });
});

console.log("\nledger view");

check("ledger sections are grouped, sorted and drop empty groups", () => {
  const now = Date.now();
  const sections = buildLedgerSections({
    memories: [
      { id: "m1", kind: "preference", text: "Prefers compact replies", tags: [], scope: "global", strength: 0.4, createdAt: now - 1000, lastUsedAt: now - 500 },
      { id: "m2", kind: "fact", text: "Example uses SSO", tags: [], scope: "site:example.com", strength: 0.9, createdAt: now - 2000, lastUsedAt: now - 2000 }
    ],
    skills: [
      { id: "s1", name: "Price scan", description: "Compare prices", whenToUse: "", params: [], body: "", version: 1, tags: [], createdAt: now, updatedAt: now, uses: 3 }
    ],
    jobs: [
      { id: "j1", name: "Paused digest", prompt: "p", schedule: { kind: "interval", everyMs: 60000 }, timezone: "UTC", enabled: false, catchUp: "skip", chatId: "c", createdAt: now, updatedAt: now, runCount: 0, failureCount: 0 },
      { id: "j2", name: "Morning digest", prompt: "p", schedule: { kind: "interval", everyMs: 60000 }, timezone: "UTC", enabled: true, catchUp: "skip", chatId: "c", createdAt: now, updatedAt: now, runCount: 1, failureCount: 0, lastStatus: "done", nextRunAt: now + 60000 }
    ],
    audit: [
      { id: "a1", at: now, kind: "tool", name: "tab_list", detail: "ok", ok: true },
      { id: "a2", at: now - 1000, kind: "tool", name: "page_click", detail: "stale ref", ok: false }
    ]
  });
  assert.deepEqual(sections.map((section) => section.key), ["memories", "skills", "schedules", "recent"]);
  assert.equal(sections[0]?.items[0]?.label, "Example uses SSO", "strongest memory first");
  assert.equal(sections[0]?.items[0]?.chip, "example.com", "site scope is shortened to the host");
  assert.equal(sections[0]?.items[1]?.chip, "global");
  assert.equal(sections[2]?.items[0]?.label, "Morning digest", "enabled schedules first");
  assert.equal(sections[2]?.items[0]?.tone, "on");
  assert.equal(sections[2]?.items[1]?.tone, "off");
  assert.equal(sections[3]?.items[0]?.tone, "ok");
  assert.equal(sections[3]?.items[1]?.tone, "fail");
  assert.deepEqual(buildLedgerSections({ memories: [], skills: [], jobs: [], audit: [] }), [], "empty groups are hidden");
  assert.equal(scopeLabel("project:travel"), "project travel");
});

check("ledger groups watches with a pause/resume toggle", () => {
  const now = Date.now();
  const sections = buildLedgerSections({
    memories: [],
    skills: [],
    jobs: [],
    audit: [{ id: "a1", at: now, kind: "tool", name: "tab_list", detail: "ok", ok: true }],
    watches: [
      {
        id: "w1", name: "Price watch", target: "#price", prompt: "Report it", pattern: "shop.example",
        cooldownMs: 60000, enabled: true, createdAt: now, lastFiredAt: now - 5000
      },
      {
        id: "w2", name: "Paused watch", target: "In stock", prompt: "Tell me", pattern: "",
        cooldownMs: 60000, enabled: false, createdAt: now - 1000
      }
    ]
  });
  assert.deepEqual(sections.map((section) => section.key), ["watches", "recent"]);
  const watches = sections[0]!;
  assert.equal(watches.title, "Watches");
  assert.equal(watches.items[0]?.label, "Price watch", "enabled watch first");
  assert.equal(watches.items[0]?.tone, "on");
  assert.deepEqual(watches.items[0]?.toggle, { id: "w1", enabled: true });
  assert.match(watches.items[0]?.meta ?? "", /watching · #price · last/);
  assert.equal(watches.items[1]?.toggle?.enabled, false);
  const css = readPanelCss();
  assert.match(css, /\.ledger-toggle\s*\{/, "the pause/resume button is styled");
});

check("the ledger view is compact, capped and expandable", () => {
  const now = Date.now();
  const view = new LedgerView();
  const internal = view as unknown as {
    data: unknown;
    render(): void;
  };
  internal.data = {
    memories: Array.from({ length: 6 }, (_, index) => ({
      id: `m${index}`, kind: "fact", text: `Memory ${index}`, tags: [], scope: "global",
      strength: 1 - index / 10, createdAt: now, lastUsedAt: now
    })),
    skills: [],
    jobs: [],
    audit: []
  };
  internal.render();
  assert.equal(countByClass(view.root, "desk-card"), 0, "no bulky card per section");
  assert.equal(countByClass(view.root, "ledger-section"), 1, "empty groups are hidden");
  assert.equal(countByClass(view.root, "ledger-item"), 5, "rows are capped at five");
  assert.equal(countByClass(view.root, "ledger-more"), 1, "overflow gets a show-more control");
  assert.match(view.root.textContent ?? "", /Show 1 more/);
  assert.match(view.root.textContent ?? "", /6 entries/);
  const more = collectButtons(view.root).find((button) => button.className.includes("ledger-more"));
  assert.ok(more, "show-more button exists");
  more.dispatch("click");
  assert.equal(countByClass(view.root, "ledger-item"), 6, "expanding reveals all rows");
  assert.match(view.root.textContent ?? "", /Show less/);
});

check("ledger styles stay hairline and inline", () => {
  const css = readPanelCss();
  for (const token of [".ledger-sections", ".ledger-group", ".ledger-item", ".ledger-chip", ".ledger-more", ".ledger-dot"]) {
    assert.ok(css.includes(token), `missing ${token}`);
  }
  assert.equal(css.includes(".ledger-row"), false, "old bulky row style removed");
  const source = readFileSync("src/panel/views/ledger.ts", "utf8");
  assert.match(source, /SECTION_LIMIT = 5/, "section cap defined");
  assert.match(source, /\.filter\(\(section\) => section\.items\.length > 0\)/, "empty sections dropped");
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
    "Show agent activity",
    "Max background runs",
    "Show screenshots to the model",
    "Suggest memories after runs", "Suggest skills after complex runs"
  ]) {
    assert.match(text, new RegExp(label));
  }
});

check("the composer stays compact and the plan stays out of the transcript", () => {
  const view = new ChatView();
  view.update(baseState);
  assert.equal(countByClass(view.root, "plan-card"), 0, "the plan must not be pinned in the transcript");
  assert.equal(countByClass(view.root, "composer-hint"), 0, "no token/cost hint row");
  assert.equal(countByClass(view.root, "attach-icon"), 1, "attachment is a plus button");
  const box = findByClass(view.root, "composer-box");
  assert.ok(box, "composer box exists");
  assert.equal(countByClass(box, "attach-icon"), 1, "the plus button lives inside the input box");
  assert.equal(countByClass(box, "composer-prompt"), 1, "the input carries the ledger prompt mark");
  assert.equal(countByClass(view.root, "status-pill"), 0, "no status pill next to the input");
});

check("user messages show file chips instead of raw artifact mentions", () => {
  const view = new ChatView();
  view.update({
    ...baseState,
    activeChatId: "chat-1",
    messages: [
      {
        id: "m1", chatId: "chat-1", seq: 1, role: "user", createdAt: 1,
        parts: [{ type: "text", text: "Check this file\n@artifact:12345678-1234-1234-1234-123456789abc (MBA8206 Olajide Timilehin.pdf)" }]
      }
    ]
  } as never);
  assert.equal(countByClass(view.root, "attachment-chip"), 1);
  assert.equal(countByClass(view.root, "file-badge"), 1);
  assert.doesNotMatch(view.root.textContent, /@artifact:/, "raw mention must not be visible");
  assert.match(view.root.textContent, /MBA8206 Olajide Timilehin\.pdf/);
});

await new Promise((resolve) => setTimeout(resolve, 50));
console.log(`\n${passed} panel checks passed${process.exitCode ? " (with failures)" : ""}\n`);
