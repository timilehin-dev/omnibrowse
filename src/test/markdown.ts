import assert from "node:assert/strict";

/** Minimal DOM for the panel renderer: nodes, fragments, text and properties. */
class TestNode {
  children: TestNode[] = [];
  tagName: string;
  text = "";
  isText: boolean;
  className = "";
  title = "";
  href = "";
  target = "";
  rel = "";
  style: Record<string, string> = {};

  constructor(tag = "#text", isText = false) {
    this.tagName = tag.toUpperCase();
    this.isText = isText;
  }

  append(...items: Array<TestNode | string>): void {
    for (const item of items) {
      if (typeof item === "string") {
        const text = new TestNode("#text", true);
        text.text = item;
        this.children.push(text);
      } else {
        this.children.push(item);
      }
    }
  }

  get textContent(): string {
    return this.isText ? this.text : this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.children = [];
    if (value) {
      const text = new TestNode("#text", true);
      text.text = value;
      this.children.push(text);
    }
  }
}

const documentShim = {
  createElement: (tag: string) => new TestNode(tag),
  createTextNode: (text: string) => {
    const node = new TestNode("#text", true);
    node.text = text;
    return node;
  },
  createDocumentFragment: () => new TestNode("#fragment")
};

Object.assign(globalThis, { document: documentShim, Node: TestNode });

const { renderMarkdown } = await import("../panel/markdown");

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

function find(node: TestNode, predicate: (child: TestNode) => boolean): TestNode[] {
  const found: TestNode[] = [];
  if (predicate(node)) found.push(node);
  for (const child of node.children) found.push(...find(child, predicate));
  return found;
}

const byTag = (node: TestNode, tag: string) => find(node, (child) => child.tagName === tag);
const byClass = (node: TestNode, className: string) =>
  find(node, (child) => child.className.split(/\s+/).includes(className));

const TABLE = [
  "| Element | Typical chat | This design |",
  "|---|---|---|",
  "| Layout | Scrolling | Three-pane |",
  "| Theme | Light | Dark |"
].join("\n");

console.log("\nmarkdown rendering");

check("renders a GFM table as a real table", () => {
  const frag = renderMarkdown(TABLE) as unknown as TestNode;
  const tables = byTag(frag, "TABLE");
  assert.equal(tables.length, 1, "expected one table element");
  const th = byTag(tables[0], "TH");
  const td = byTag(tables[0], "TD");
  assert.deepEqual(th.map((cell) => cell.textContent), ["Element", "Typical chat", "This design"]);
  assert.deepEqual(td.map((cell) => cell.textContent), ["Layout", "Scrolling", "Three-pane", "Theme", "Light", "Dark"]);
  assert.equal(byTag(frag, "P").length, 0, "table rows must not become paragraphs");
  assert.doesNotMatch(frag.textContent, /\|---\|/, "no raw delimiter row survives");
});

check("honours column alignment markers", () => {
  const frag = renderMarkdown("| a | b | c |\n|:---|:---:|---:|\n| 1 | 2 | 3 |") as unknown as TestNode;
  const cells = byTag(frag, "TD");
  assert.deepEqual(cells.map((cell) => cell.style.textAlign), ["left", "center", "right"]);
});

check("escaped pipes inside a cell stay content", () => {
  const frag = renderMarkdown("| name | value |\n|---|---|\n| a \\| b | ok |") as unknown as TestNode;
  assert.equal(byTag(frag, "TD")[0].textContent, "a | b");
});

check("renders block math with fractions, scripts and symbols", () => {
  const frag = renderMarkdown("$$\nE = mc^2, \\frac{a}{b}, \\alpha_{i}\n$$") as unknown as TestNode;
  const blocks = byClass(frag, "math-block");
  assert.equal(blocks.length, 1);
  const text = blocks[0].textContent;
  assert.match(text, /α/);
  assert.match(text, /E = mc2/);
  assert.equal(byClass(blocks[0], "math-frac").length, 1);
  assert.equal(byTag(blocks[0], "SUP").length, 1);
  assert.equal(byTag(blocks[0], "SUB").length, 1);
});

check("renders inline math but leaves currency alone", () => {
  const frag = renderMarkdown("The area is $x^2$ and the fare is $420, not $5-$10.") as unknown as TestNode;
  assert.equal(byClass(frag, "math-inline").length, 1);
  assert.match(frag.textContent, /the fare is \$420, not \$5-\$10/);
});

check("renders rules, strikethrough and hard line breaks", () => {
  const frag = renderMarkdown("~~old~~\nnext\n\n---") as unknown as TestNode;
  assert.equal(byTag(frag, "DEL").length, 1);
  assert.equal(byTag(frag, "BR").length, 1);
  assert.equal(byTag(frag, "HR").length, 1);
});

check("malformed tables never hang the parser", () => {
  const mismatched = renderMarkdown("| a | b |\n|---|---|---|\n| 1 | 2 |") as unknown as TestNode;
  assert.match(mismatched.textContent, /a/);
  assert.equal(byTag(mismatched, "TABLE").length, 0, "a mismatched delimiter is not a table");

  const pipeOnly = renderMarkdown("a | b\nnot a delimiter\nnext line") as unknown as TestNode;
  assert.match(pipeOnly.textContent, /next line/);

  const trailing = renderMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| x |\n|---|") as unknown as TestNode;
  assert.equal(byTag(trailing, "TABLE").length, 2, "valid tables after malformed-looking lines still render");
});

check("keeps existing code, emphasis and link rendering safe", () => {
  const frag = renderMarkdown("`code` **bold** *em* [site](https://example.com) <script>alert(1)</script>") as unknown as TestNode;
  assert.equal(byTag(frag, "CODE").length, 1);
  assert.equal(byTag(frag, "STRONG").length, 1);
  assert.equal(byTag(frag, "EM").length, 1);
  assert.equal(byTag(frag, "A").length, 1);
  assert.equal(byTag(frag, "SCRIPT").length, 0, "HTML from the model stays text");
  assert.match(frag.textContent, /<script>/);
});

console.log(`\n${passed} markdown checks passed${process.exitCode ? " (with failures)" : ""}\n`);
