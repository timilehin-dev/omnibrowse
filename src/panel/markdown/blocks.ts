// Block parsing and table rendering.

import type { Align, Block } from "./types";
import { delimiterAlign, renderInline, splitRow, tableStart } from "./inline";

export function parseBlocks(source: string): Block[] {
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

export function renderTable(block: Extract<Block, { kind: "table" }>): HTMLElement {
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
