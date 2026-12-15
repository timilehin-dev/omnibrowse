type Block =
  | { kind: "code"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "para"; text: string };

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)\s]+\))/g;

function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function renderInline(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let index = 0;
  let match: RegExpExecArray | null;
  INLINE.lastIndex = 0;

  while ((match = INLINE.exec(text)) !== null) {
    if (match.index > index) frag.append(text.slice(index, match.index));
    const token = match[0];

    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      frag.append(code);
    } else if (token.startsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      frag.append(strong);
    } else if (token.startsWith("*")) {
      const em = document.createElement("em");
      em.textContent = token.slice(1, -1);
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
      para.push(current);
      i += 1;
    }
    blocks.push({ kind: "para", text: para.join("\n") });
  }

  return blocks;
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
        p.append(renderInline(block.text));
        frag.append(p);
      }
    }
  }

  return frag;
}
