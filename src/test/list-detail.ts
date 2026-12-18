import assert from "node:assert/strict";
import "./dom-shim";
import { installIdbShim } from "./idb-shim";
import { DomNode, collectButtons, countByClass, findByClass, textsByClass } from "./dom-shim";
import { h } from "../panel/dom";

installIdbShim();

const { ListDetail } = await import("../panel/components/listDetail");
type ListDetailConfig<T> = import("../panel/components/listDetail").ListDetailConfig<T>;
const { FlatList } = await import("../panel/components/flatList");
type FlatListConfig<T> = import("../panel/components/flatList").FlatListConfig<T>;
const { SectionList } = await import("../panel/components/sectionList");
type SectionListConfig<T> = import("../panel/components/sectionList").SectionListConfig<T>;
const { HistoryView } = await import("../panel/views/history");
const { ArtifactsView } = await import("../panel/views/artifacts");
const { commitAttachments } = await import("../panel/attachmentStore");
const { db } = await import("../lib/db");

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const asDom = (node: HTMLElement) => node as unknown as DomNode;

type Row = { id: string; label: string };
const rows: Row[] = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Bravo" },
  { id: "c", label: "Charlie" }
];

function makeList(overrides: Partial<ListDetailConfig<Row>> = {}) {
  const events: string[] = [];
  const list = new ListDetail<Row>({
    rootClass: "view-root test-list",
    title: "Test list",
    hint: "A test hint",
    idOf: (row) => row.id,
    count: (items) => `${items.length} row${items.length === 1 ? "" : "s"}`,
    rowClass: (_row, selected) => `list-row${selected ? " active" : ""}`,
    rowAttributes: (_row, selected) => ({ "aria-current": selected ? "true" : undefined }),
    rowContent: (row, context) => [
      h("span", { class: "list-title", text: row.label }),
      context.confirming ? h("span", { class: "confirm-flag", text: "confirm" }) : null,
      h("button", { class: "act-btn", type: "button", text: "del", onclick: context.armDelete })
    ],
    empty: () => h("div", { class: "empty" }, h("p", { text: "nothing here" })),
    onActivate: (row) => events.push(`open:${row.id}`),
    onDelete: (row) => events.push(`delete:${row.id}`),
    ...overrides
  });
  return { list, root: asDom(list.root), events };
}

console.log("\nlist/detail base");

await check("renders the header, count and one row per item", () => {
  const { list, root } = makeList();
  list.render(rows);
  assert.equal(countByClass(root, "view-head"), 1);
  assert.match(root.textContent ?? "", /Test list/);
  assert.match(root.textContent ?? "", /A test hint/);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "3 rows");
  assert.equal(countByClass(root, "list-row"), 3);
  assert.equal(findByClass(root, "list-title")?.textContent, "Alpha");
});

await check("selection marks one active row and drives the detail pane", () => {
  const { list, root } = makeList({
    detail: (row) => h("div", { class: "detail" }, h("span", { class: "detail-title", text: row.label }))
  });
  list.render(rows);
  list.select("b");
  assert.equal(countByClass(root, "active"), 1);
  assert.equal(findByClass(root, "active")?.getAttribute("aria-current"), "true");
  assert.equal(findByClass(root, "detail-title")?.textContent, "Bravo");
  list.select("c");
  assert.equal(findByClass(root, "detail-title")?.textContent, "Charlie");
  assert.equal(list.selected, "c");
  list.select(null);
  assert.equal(findByClass(root, "detail"), null, "no selection, no detail");
});

await check("setSelected followed by an unchanged render re-applies the active row", () => {
  const { list, root } = makeList();
  list.render(rows);
  list.setSelected("c");
  list.render(rows);
  assert.match(findByClass(root, "active")?.textContent ?? "", /Charlie/);
});

await check("the empty state replaces the list and clears the detail", () => {
  const { list, root } = makeList({
    detail: (row) => h("div", { class: "detail", text: row.label })
  });
  list.render(rows);
  list.select("a");
  list.render([]);
  assert.equal(countByClass(root, "list-row"), 0);
  assert.equal(findByClass(root, "empty")?.textContent, "nothing here");
  assert.equal(findByClass(root, "detail"), null);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "0 rows");
});

await check("delete arms first, shows the confirming context, then fires", () => {
  const { list, root, events } = makeList();
  list.render(rows);
  collectButtons(root)[0]?.dispatch("click");
  assert.deepEqual(events, [], "first click only arms");
  assert.equal(countByClass(root, "confirm-flag"), 1, "the row redraws in confirming state");
  collectButtons(root)[0]?.dispatch("click");
  assert.deepEqual(events, ["delete:a"], "second click deletes the armed row");
  assert.equal(countByClass(root, "confirm-flag"), 0, "delete disarms after firing");
});

await check("the confirm state expires without deleting", async () => {
  const { list, root, events } = makeList({ deleteDelayMs: 5 });
  list.render(rows);
  collectButtons(root)[0]?.dispatch("click");
  assert.equal(countByClass(root, "confirm-flag"), 1);
  await sleep(20);
  assert.equal(countByClass(root, "confirm-flag"), 0, "the timer disarms the row");
  assert.deepEqual(events, [], "expiry must not delete");
});

await check("a row that vanishes while armed is disarmed on the next render", async () => {
  const { list, root, events } = makeList({ deleteDelayMs: 5 });
  list.render(rows);
  collectButtons(root)[0]?.dispatch("click");
  list.render(rows.slice(1));
  assert.equal(countByClass(root, "confirm-flag"), 0);
  await sleep(20);
  assert.deepEqual(events, []);
});

await check("Enter and Space activate, other keys and canActivate do not", () => {
  const { list, root, events } = makeList({ activateKeys: ["Enter", " "] });
  list.render(rows);
  const first = findByClass(root, "list-row");
  assert.ok(first);
  first.dispatch("keydown", { key: "Enter" });
  first.dispatch("keydown", { key: " ", preventDefault() {} });
  first.dispatch("keydown", { key: "a" });
  assert.deepEqual(events, ["open:a", "open:a"]);

  const gated = makeList({ canActivate: () => false });
  gated.list.render(rows);
  const gatedRow = findByClass(gated.root, "list-row");
  gatedRow?.dispatch("keydown", { key: "Enter" });
  assert.deepEqual(gated.events, []);
  // The guard is keyboard-only: a click still activates, which is how History
  // opens a chat while another row is being renamed.
  gatedRow?.dispatch("click");
  assert.deepEqual(gated.events, ["open:a"]);
});

await check("groups render labelled sections over the same rows", () => {
  const { list, root } = makeList({
    groups: (items) => [
      { label: "Section X", items: items.slice(0, 1) },
      { items: items.slice(1) }
    ],
    groupClass: "group",
    groupLabelClass: "group-title"
  });
  list.render(rows);
  assert.equal(countByClass(root, "group"), 1, "only labelled groups get a wrapper");
  assert.equal(findByClass(root, "group-title")?.textContent, "Section X");
  assert.equal(countByClass(root, "list-row"), 3);
});

await check("an unchanged signature keeps the existing rows", () => {
  const { list, root } = makeList({ signatureOf: (row) => row.label });
  list.render(rows);
  const first = findByClass(root, "list-row");
  list.render(rows.map((row) => ({ ...row })));
  assert.equal(findByClass(root, "list-row"), first, "same data is not rebuilt");
  list.render([{ id: "a", label: "Alpha 2" }, rows[1]!, rows[2]!]);
  assert.notEqual(findByClass(root, "list-row"), first, "changed data rebuilds");
});

await check("a list without a detail pane never creates one", () => {
  const { list, root } = makeList();
  list.render(rows);
  list.select("a");
  assert.equal(countByClass(root, "detail"), 0);
  assert.equal(countByClass(root, "list-row"), 3);
});

console.log("\nflat list base");

type FlatRow = { id: string; label: string };
const flatRows: FlatRow[] = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Bravo" },
  { id: "c", label: "Charlie" }
];

function makeFlat(overrides: Partial<FlatListConfig<FlatRow>> = {}) {
  const list = new FlatList<FlatRow>({
    idOf: (row) => row.id,
    rowClass: () => "list-row",
    rowContent: (row, context) => [
      h("span", { class: "list-title", text: row.label }),
      context.confirming ? h("span", { class: "confirm-flag", text: "confirm" }) : null
    ],
    empty: () => h("div", { class: "empty" }, h("p", { text: "nothing here" })),
    ...overrides
  });
  return { list, root: asDom(list.root) };
}

await check("a flat list is just rows, with no header, count or detail", () => {
  const { list, root } = makeFlat();
  assert.equal(root.className, "list");
  assert.equal(countByClass(root, "view-head"), 0);
  assert.equal(countByClass(root, "desk-mono"), 0);
  list.render(flatRows);
  assert.equal(countByClass(root, "list-row"), 3);
  assert.equal(findByClass(root, "list-title")?.textContent, "Alpha");
  list.render([]);
  assert.equal(countByClass(root, "list-row"), 0);
  assert.equal(findByClass(root, "empty")?.textContent, "nothing here");
});

await check("flat rows are inert unless the view makes them activatable", () => {
  const readonly = makeFlat({ rowAttributes: () => ({ "aria-label": "row" }) });
  readonly.list.render(flatRows);
  const plain = findByClass(readonly.root, "list-row");
  assert.equal(plain?.getAttribute("role"), null, "no button role on a read-only row");
  assert.equal(plain?.getAttribute("tabindex"), null, "no tab stop on a read-only row");
  assert.equal(plain?.getAttribute("aria-label"), "row", "view attributes still apply");

  const opened: string[] = [];
  const active = makeFlat({ onActivate: (row) => opened.push(row.id), activateKeys: ["Enter", " "] });
  active.list.render(flatRows);
  const button = findByClass(active.root, "list-row");
  assert.equal(button?.getAttribute("role"), "button");
  assert.equal(button?.getAttribute("tabindex"), "0");
  button?.dispatch("click");
  button?.dispatch("keydown", { key: "Enter" });
  button?.dispatch("keydown", { key: " ", preventDefault() {} });
  button?.dispatch("keydown", { key: "x" });
  assert.deepEqual(opened, ["a", "a", "a"]);
});

await check("a read-only row sees an inert context", () => {
  const seen: Array<Record<string, unknown>> = [];
  const { list } = makeFlat({
    rowContent: (row, context) => {
      context.armDelete();
      seen.push({ id: row.id, selected: context.selected, confirming: context.confirming });
      return [];
    }
  });
  list.render(flatRows);
  assert.deepEqual(seen, [
    { id: "a", selected: false, confirming: false },
    { id: "b", selected: false, confirming: false },
    { id: "c", selected: false, confirming: false }
  ]);
});

await check("a flat list redraws only when its own signature or extra changes", () => {
  const { list, root } = makeFlat({ signatureOf: (row) => row.label });
  list.render(flatRows);
  const first = findByClass(root, "list-row");
  list.render(flatRows.map((row) => ({ ...row })));
  assert.equal(findByClass(root, "list-row"), first, "same data is not rebuilt");
  list.render(flatRows, "filtered");
  const redrawn = findByClass(root, "list-row");
  assert.notEqual(redrawn, first, "view-level state redraws");
  list.render(flatRows, "filtered");
  assert.equal(findByClass(root, "list-row"), redrawn, "same state is not rebuilt");
  assert.equal(list.find("b")?.label, "Bravo", "lookup goes through idOf");
  assert.equal(list.find("zzz"), undefined);
});

console.log("\nsection list base");

type SecRow = { id: string; label: string };
const sectionClasses = {
  root: "view-root test-sections",
  sections: "sections",
  section: "sec",
  head: "sec-head",
  title: "sec-title",
  count: "sec-count",
  group: "sec-group",
  more: "sec-more"
};

function sectionRows(count: number, prefix = "row"): SecRow[] {
  return Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, label: `${prefix} ${index}` }));
}

function makeSections(overrides: Partial<SectionListConfig<SecRow>> = {}) {
  const list = new SectionList<SecRow>({
    title: "Test sections",
    hint: "A test hint",
    classes: sectionClasses,
    limit: 3,
    count: (groups) => `${groups.reduce((sum, group) => sum + group.items.length, 0)} entries`,
    item: (item) => h("div", { class: "sec-item" }, h("span", { class: "list-title", text: item.label })),
    empty: () => h("div", { class: "empty" }, h("p", { text: "nothing here" })),
    ...overrides
  });
  return { list, root: asDom(list.root) };
}

await check("a section list renders the view head, section heads and counts", () => {
  const { list, root } = makeSections();
  list.render([
    { key: "one", title: "One", items: sectionRows(2, "a") },
    { key: "two", title: "Two", items: sectionRows(4, "b") }
  ]);
  assert.equal(countByClass(root, "view-head"), 1);
  assert.match(root.textContent ?? "", /Test sections/);
  assert.match(root.textContent ?? "", /A test hint/);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "6 entries");
  assert.equal(countByClass(root, "sec"), 2);
  assert.deepEqual(textsByClass(root, "sec-title"), ["One", "Two"]);
  assert.deepEqual(textsByClass(root, "sec-count"), ["2", "4"]);
  assert.equal(countByClass(root, "sec-item"), 5, "the second section stops at the limit");
});

await check("the show-more control expands and collapses a section", () => {
  const { list, root } = makeSections();
  list.render([{ key: "one", title: "One", items: sectionRows(5) }]);
  assert.equal(countByClass(root, "sec-item"), 3, "collapsed at the limit");
  const more = findByClass(root, "sec-more");
  assert.equal(more?.textContent, "Show 2 more");
  assert.equal(more?.getAttribute("aria-expanded"), "false");
  assert.equal(more?.getAttribute("aria-label"), "Show all One");
  more?.dispatch("click");
  assert.equal(countByClass(root, "sec-item"), 5);
  const less = findByClass(root, "sec-more");
  assert.equal(less?.textContent, "Show less");
  assert.equal(less?.getAttribute("aria-expanded"), "true");
  assert.equal(less?.getAttribute("aria-label"), "Collapse One");
  less?.dispatch("click");
  assert.equal(countByClass(root, "sec-item"), 3);
});

await check("a section that fits has no show-more control", () => {
  const { list, root } = makeSections();
  list.render([{ key: "one", title: "One", items: sectionRows(3) }]);
  assert.equal(countByClass(root, "sec-item"), 3);
  assert.equal(countByClass(root, "sec-more"), 0);
});

await check("an expanded section survives a data re-render and stays bounded", () => {
  const { list, root } = makeSections({ expandedLimit: 4 });
  list.render([{ key: "one", title: "One", items: sectionRows(9) }]);
  findByClass(root, "sec-more")?.dispatch("click");
  assert.equal(countByClass(root, "sec-item"), 4, "expanded runs stay bounded");
  assert.equal(findByClass(root, "sec-more")?.textContent, "Show less", "the control stays when rows remain");
  list.render([{ key: "one", title: "One", items: sectionRows(9) }]);
  assert.equal(countByClass(root, "sec-item"), 4, "expansion is keyed, not positional");
});

await check("the count covers hidden rows and the empty state replaces sections", () => {
  const { list, root } = makeSections();
  list.render([{ key: "one", title: "One", items: sectionRows(9) }]);
  assert.equal(findByClass(root, "desk-mono")?.textContent, "9 entries");
  list.render([]);
  assert.equal(countByClass(root, "sec"), 0);
  assert.equal(findByClass(root, "empty")?.textContent, "nothing here");
  assert.equal(findByClass(root, "desk-mono")?.textContent, "0 entries");
});

console.log("\nhistory on the shared base");

const now = Date.now();
const chats = [
  { id: "c1", title: "Alpha research", createdAt: now, updatedAt: now, pinned: true, messageCount: 2 },
  { id: "c2", title: "Beta plan", createdAt: now - 1000, updatedAt: now - 1000, pinned: false, messageCount: 1 },
  { id: "c3", title: "Gamma notes", createdAt: now - 10 * 86400000, updatedAt: now - 10 * 86400000, pinned: false, messageCount: 4 }
];
const historyState = (overrides: Record<string, unknown> = {}) =>
  ({ chats, activeChatId: "c2", ...overrides }) as never;

await check("history keeps its groups, count and active chat", () => {
  const view = new HistoryView();
  view.update(historyState());
  const root = asDom(view.root);
  assert.equal(countByClass(root, "history-group"), 3, "Pinned, Today and Older");
  assert.equal(findByClass(root, "history-group-title")?.textContent, "Pinned");
  assert.match(root.textContent ?? "", /3 chats/);
  const active = findByClass(root, "active");
  assert.equal(active?.getAttribute("aria-current"), "true");
  assert.match(active?.textContent ?? "", /Beta plan/);
});

await check("history search filters, counts and clears", () => {
  const view = new HistoryView();
  view.update(historyState());
  const root = asDom(view.root);
  const search = findByClass(root, "search") as DomNode;
  assert.ok(search);
  search.value = "alpha";
  search.dispatch("input");
  assert.equal(countByClass(root, "list-row"), 1);
  assert.match(root.textContent ?? "", /1 chat\b/);
  assert.equal(findByClass(root, "search-clear")?.hidden, false);

  search.value = "zzz";
  search.dispatch("input");
  assert.match(findByClass(root, "empty")?.textContent ?? "", /Nothing matches/);

  findByClass(root, "search-clear")?.dispatch("click");
  assert.equal(countByClass(root, "list-row"), 3);
  assert.equal(findByClass(root, "empty"), null);
});

await check("history shows the no-chats empty state", () => {
  const view = new HistoryView();
  view.update(historyState({ chats: [], activeChatId: null }));
  const empty = findByClass(asDom(view.root), "empty");
  assert.match(empty?.textContent ?? "", /No chats yet/);
  assert.match(empty?.textContent ?? "", /Start a conversation/);
});

await check("history rename survives a background poll and closes on blur", () => {
  const view = new HistoryView();
  view.update(historyState());
  const root = asDom(view.root);
  const rename = collectButtons(root).find((b) => b.getAttribute("aria-label") === "Rename Beta plan");
  assert.ok(rename, "rename button exists");
  rename.dispatch("click");
  const input = findByClass(root, "history-rename");
  assert.ok(input, "rename input is rendered");
  input.focus();
  input.value = "Half-typed";
  view.update(historyState({ chats: chats.map((chat) => (chat.id === "c2" ? { ...chat, updatedAt: chat.updatedAt + 4000 } : chat)) }));
  assert.equal(findByClass(root, "history-rename"), input, "the focused input is not rebuilt");
  assert.equal(input.value, "Half-typed");
  input.blur();
  assert.equal(findByClass(root, "history-rename"), null, "blur closes the editor");
});

await check("history delete uses the shared two-step confirm", async () => {
  const view = new HistoryView();
  view.update(historyState());
  const root = asDom(view.root);
  const del = collectButtons(root).find((b) => b.getAttribute("aria-label") === "Delete Beta plan");
  assert.ok(del, "delete button exists");
  del.dispatch("click");
  const confirm = collectButtons(root).find((b) => b.getAttribute("aria-label") === "Confirm deleting Beta plan");
  assert.ok(confirm, "the confirm state is labelled");
  assert.match(confirm.className, /danger/);
  confirm.dispatch("click");
  await sleep(10);
});

console.log("\nclippings on the shared base");

await check("clippings list, select and two-step delete", async () => {
  const base = Date.now();
  await commitAttachments([
    { id: "clip-1", name: "notes.txt", mime: "text/plain", kind: "text", size: 11, text: "hello world", createdAt: base - 1000 },
    { id: "clip-2", name: "shot.png", mime: "image/png", kind: "file", size: 2048, createdAt: base }
  ]);
  const view = new ArtifactsView();
  await sleep(20);
  await view.refresh();
  const root = asDom(view.root);
  assert.equal(countByClass(root, "clipping-row"), 2);
  assert.match(root.textContent ?? "", /2 files/);
  assert.equal(findByClass(root, "empty"), null);

  const first = findByClass(root, "clipping-row");
  assert.equal(first?.getAttribute("aria-pressed"), "false");
  first?.dispatch("click");
  assert.match(findByClass(root, "active")?.className ?? "", /clipping-row/, "one row is active");
  const detail = findByClass(root, "clipping-detail");
  assert.ok(detail, "the detail pane opens");
  assert.match(detail.textContent ?? "", /shot\.png/);

  const del = collectButtons(detail).find((b) => b.className.includes("danger"));
  assert.ok(del);
  del.dispatch("click");
  const confirm = collectButtons(findByClass(root, "clipping-detail")!).find((b) => b.className.includes("armed"));
  assert.ok(confirm, "the detail delete arms before firing");
  assert.match(confirm.textContent ?? "", /Confirm delete/);
  confirm.dispatch("click");
  await sleep(20);

  assert.equal(countByClass(root, "clipping-row"), 1, "the deleted clipping leaves the list");
  assert.equal(findByClass(root, "clipping-detail"), null, "its detail pane closes");
  const stored = await db.all<{ id: string }>("artifacts");
  assert.equal(stored.some((artifact) => artifact.id === "clip-2"), false, "the store row is gone");
});

await check("clippings show the empty state once the last file is removed", async () => {
  const view = new ArtifactsView();
  await sleep(20);
  await view.refresh();
  const root = asDom(view.root);
  findByClass(root, "clipping-row")?.dispatch("click");
  const del = collectButtons(findByClass(root, "clipping-detail")!).find((b) => b.className.includes("danger"));
  del?.dispatch("click");
  collectButtons(findByClass(root, "clipping-detail")!).find((b) => b.className.includes("armed"))?.dispatch("click");
  await sleep(20);
  assert.equal(countByClass(root, "clipping-row"), 0);
  assert.match(findByClass(root, "empty")?.textContent ?? "", /No clippings yet/);
  assert.equal((await db.all("artifacts")).length, 0);
});

console.log(`\n${passed} list/detail checks passed${process.exitCode ? " (with failures)" : ""}\n`);
