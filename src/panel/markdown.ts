/**
 * A small, dependency-free markdown renderer for the side panel.
 *
 * It deliberately builds DOM nodes instead of using innerHTML: model output is
 * untrusted text, and tool results frequently contain pasted HTML. Supported
 * blocks are fenced code, headings, lists, quotes, tables, rules and math;
 * inline spans cover code, links, emphasis, strikethrough and math.
 */

type Align = "left" | "center" | "right" | null;

type Block =
  | { kind: "code"; text: string }
  | { kind: "math"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; head: string[]; align: Align[]; rows: string[][] }
  | { kind: "rule" }
  | { kind: "para"; text: string };

const INLINE =
  /(`[^`\n]+`|\$[^$\n]+\$|~~[^~\n]+~~|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\))/g;

const MATH_SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", upsilon: "υ", phi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  times: "×", div: "÷", pm: "±", mp: "∓", cdot: "·", ast: "∗", le: "≤", leq: "≤", ge: "≥", geq: "≥",
  ne: "≠", neq: "≠", approx: "≈", sim: "∼", equiv: "≡", propto: "∝", to: "→", rightarrow: "→",
  leftarrow: "←", infty: "∞", sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇", in: "∈",
  notin: "∉", subset: "⊂", supset: "⊃", cup: "∪", cap: "∩", emptyset: "∅", forall: "∀", exists: "∃",
  neg: "¬", land: "∧", lor: "∨", ldots: "…", cdots: "⋯", angle: "∠", degree: "°", dollar: "$",
  R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ"
};

function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Guard against treating "$420" or "$5-$10" as inline math. */
function isMathy(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (/^[\d\s.,%+\-*/]+$/.test(value)) return false;
  return /[=^_{}\\]|[α-ωΑ-Ω∑∏∫√≤≥≠±×÷∞→∈∀∃]|[A-Za-z]\d|\d[A-Za-z]/.test(value);
}

function readGroup(source: string, start: number): { body: string; next: number } {
  if (source[start] !== "{") return { body: source[start] ?? "", next: start + 1 };
  let depth = 1;
  let index = start + 1;
  while (index < source.length && depth > 0) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") depth -= 1;
    if (depth > 0) index += 1;
  }
  return { body: source.slice(start + 1, Math.max(start + 1, index)), next: index + 1 };
}

/** Convert the useful subset of TeX into styled HTML nodes, never raw markup. */
function mathNodes(source: string, frag: DocumentFragment): void {
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";

    if (char === "\\") {
      const rest = source.slice(index + 1);
      const command = /^[A-Za-z]+/.exec(rest)?.[0] ?? rest.slice(0, 1);
      index += 1 + command.length;

      if (command === "frac" || command === "dfrac" || command === "tfrac") {
        const top = readGroup(source, index);
        const bottom = readGroup(source, top.next);
        const frac = document.createElement("span");
        frac.className = "math-frac";
        const numerator = document.createElement("span");
        const denominator = document.createElement("span");
        mathNodes(top.body, numerator as unknown as DocumentFragment);
        mathNodes(bottom.body, denominator as unknown as DocumentFragment);
        frac.append(numerator, denominator);
        frag.append(frac);
        index = bottom.next;
        continue;
      }

      if (command === "sqrt") {
        const radicand = readGroup(source, index);
        const root = document.createElement("span");
        root.className = "math-sqrt";
        const inner = document.createElement("span");
        mathNodes(radicand.body, inner as unknown as DocumentFragment);
        root.append(document.createTextNode("√"), inner);
        frag.append(root);
        index = radicand.next;
        continue;
      }

      if (command === "text" || command === "mathrm" || command === "operatorname") {
        const group = readGroup(source, index);
        const text = document.createElement("span");
        text.className = "math-text";
        text.textContent = group.body;
        frag.append(text);
        index = group.next;
        continue;
      }

      if (command === "left" || command === "right" || command === "displaystyle" || command === "limits") continue;

      const symbol = MATH_SYMBOLS[command];
      frag.append(document.createTextNode(symbol ?? command));
      continue;
    }

    if (char === "^" || char === "_") {
      const group = readGroup(source, index + 1);
      const script = document.createElement(char === "^" ? "sup" : "sub");
      mathNodes(group.body, script as unknown as DocumentFragment);
      frag.append(script);
      index = group.next;
      continue;
    }

    if (char === "{" || char === "}") {
      index += 1;
      continue;
    }

    let end = index;
    while (end < source.length && !"\\^_{}".includes(source[end] ?? "")) end += 1;
    frag.append(document.createTextNode(source.slice(index, end)));
    index = end;
  }
}

function renderMath(tex: string, display: boolean): HTMLElement {
  const host = document.createElement(display ? "div" : "span");
  host.className = display ? "math-block" : "math-inline";
  host.title = tex;
  const body = document.createDocumentFragment();
  mathNodes(tex, body);
  host.append(body);
  return host;
}

function renderInline(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  // A fresh regex per call: emphasis nests recursively, and a shared /g regex
  // would have its lastIndex reset underneath the outer loop.
  const pattern = new RegExp(INLINE.source, "g");
  let index = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > index) frag.append(text.slice(index, match.index));
    const token = match[0];

    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      frag.append(code);
    } else if (token.startsWith("$")) {
      const body = token.slice(1, -1);
      if (isMathy(body)) frag.append(renderMath(body, false));
      else frag.append(token);
    } else if (token.startsWith("~~")) {
      const strike = document.createElement("del");
      strike.append(renderInline(token.slice(2, -2)));
      frag.append(strike);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const strong = document.createElement("strong");
      strong.append(renderInline(token.slice(2, -2)));
      frag.append(strong);
    } else if (token.startsWith("*") || token.startsWith("_")) {
      const em = document.createElement("em");
      em.append(renderInline(token.slice(1, -1)));
      frag.append(em);
    } else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const href = link ? safeHref(link[2] ?? "") : null;
      if (link && href) {
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.target = "_blank";
        anchor.rel = "noreferrer noopener";
        anchor.textContent = link[1] ?? href;
        frag.append(anchor);
      } else {
        frag.append(token);
      }
    }
    index = match.index + token.length;
  }

  if (index < text.length) frag.append(text.slice(index));
  return frag;
}

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .map((cell) => cell.replace(/\u0000/g, "|").trim());
}

function delimiterAlign(line: string): Align[] | null {
  if (!line.includes("|")) return null;
  const cells = splitRow(line);
  if (cells.length === 0) return null;
  const align = cells.map((cell): Align | "invalid" => {
    if (!/^:?-{3,}:?$/.test(cell)) return "invalid";
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    return left && right ? "center" : left ? "left" : right ? "right" : null;
  });
  return align.includes("invalid") ? null : align as Align[];
}

/** A table starts only when the delimiter row has the same width as the header. */
function tableStart(lines: string[], index: number): { head: string[]; align: Align[] } | null {
  const line = lines[index] ?? "";
  if (!line.includes("|")) return null;
  const align = delimiterAlign(lines[index + 1] ?? "");
  if (!align) return null;
  const head = splitRow(line);
  return align.length === head.length ? { head, align } : null;
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.trimStart().startsWith("```")) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }

    if (line.trim() === "$$") {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && (lines[i] ?? "").trim() !== "$$") {
        body.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push({ kind: "math", text: body.join(" ").trim() });
      continue;
    }

    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      i += 1;
      continue;
    }

    const table = tableStart(lines, i);
    if (table) {
      const { head, align } = table;
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").trim() && (lines[i] ?? "").includes("|")) {
        const cells = splitRow(lines[i] ?? "");
        rows.push(head.map((_, column) => cells[column] ?? ""));
        i += 1;
      }
      blocks.push({ kind: "table", head, align, rows });
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, text: heading[2] ?? "" });
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? "")) {
        body.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", text: body.join("\n") });
      continue;
    }

    const listMatch = /^(\s*)([-*+]|\d+\.)\s+/.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[2] ?? "-");
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const item = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(current);
        if (!item) break;
        items.push(item[3] ?? "");
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i] ?? "") && !/^(\s*)([-*+]|\d+\.)\s+/.test(lines[i] ?? "")) {
          items[items.length - 1] = `${items[items.length - 1]} ${(lines[i] ?? "").trim()}`;
          i += 1;
        }
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const para: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? "";
      if (!current.trim()) break;
      if (/^(#{1,4})\s/.test(current) || /^>\s?/.test(current)) break;
      if (/^(\s*)([-*+]|\d+\.)\s+/.test(current)) break;
      if (current.trimStart().startsWith("```")) break;
      if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(current)) break;
      if (tableStart(lines, i)) break;
      para.push(current);
      i += 1;
    }
    // Defensive: every branch above must consume input. If a malformed line
    // somehow breaks the paragraph immediately, consume it as text so parsing
    // can never spin forever on a stored message.
    if (para.length === 0) {
      para.push(line);
      i += 1;
    }
    blocks.push({ kind: "para", text: para.join("\n") });
  }

  return blocks;
}

function renderTable(block: Extract<Block, { kind: "table" }>): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");

  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  block.head.forEach((cell, column) => {
    const th = document.createElement("th");
    const align = block.align[column];
    if (align) th.style.textAlign = align;
    th.append(renderInline(cell));
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head);

  const body = document.createElement("tbody");
  for (const row of block.rows) {
    const tr = document.createElement("tr");
    row.forEach((cell, column) => {
      const td = document.createElement("td");
      const align = block.align[column];
      if (align) td.style.textAlign = align;
      td.append(renderInline(cell));
      tr.append(td);
    });
    body.append(tr);
  }
  table.append(body);
  wrap.append(table);
  return wrap;
}

export function renderMarkdown(source: string): DocumentFragment {
  const frag = document.createDocumentFragment();

  for (const block of parseBlocks(source)) {
    switch (block.kind) {
      case "code": {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = block.text;
        pre.append(code);
        frag.append(pre);
        break;
      }
      case "math": {
        frag.append(renderMath(block.text, true));
        break;
      }
      case "rule": {
        frag.append(document.createElement("hr"));
        break;
      }
      case "table": {
        frag.append(renderTable(block));
        break;
      }
      case "heading": {
        const tag = block.level <= 1 ? "h1" : block.level === 2 ? "h2" : "h3";
        const heading = document.createElement(tag);
        heading.append(renderInline(block.text));
        frag.append(heading);
        break;
      }
      case "list": {
        const list = document.createElement(block.ordered ? "ol" : "ul");
        for (const item of block.items) {
          const li = document.createElement("li");
          li.append(renderInline(item));
          list.append(li);
        }
        frag.append(list);
        break;
      }
      case "quote": {
        const quote = document.createElement("blockquote");
        quote.append(renderInline(block.text));
        frag.append(quote);
        break;
      }
      default: {
        const p = document.createElement("p");
        block.text.split("\n").forEach((line, index) => {
          if (index > 0) p.append(document.createElement("br"));
          p.append(renderInline(line));
        });
        frag.append(p);
      }
    }
  }

  return frag;
}
