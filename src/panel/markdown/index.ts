// Entry point for the markdown renderer.

import type { Block } from "./types";
import { renderMath } from "./math";
import { renderInline } from "./inline";
import { parseBlocks, renderTable } from "./blocks";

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
