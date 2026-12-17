import { readZip } from "./zip";
import { cleanText, xmlEntities, type ParsedDocument } from "./text";

/** Pull paragraph text out of a .docx word/document.xml. */
export async function parseDocx(name: string, bytes: Uint8Array): Promise<ParsedDocument> {
  const files = await readZip(bytes);
  const document = files.get("word/document.xml");
  if (!document) throw new Error("This .docx has no word/document.xml — it may be encrypted or corrupt.");

  const xml = new TextDecoder().decode(document);
  const paragraphs: string[] = [];
  for (const match of xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
    const source = match[0];
    if (/<w:del\b/.test(source)) continue; // tracked deletions are not page content
    let line = "";
    for (const token of source.matchAll(/<w:(t|tab|br)\b([^>]*)>([\s\S]*?)<\/w:\1>|<w:(tab|br)\b[^>]*\/>/g)) {
      if (token[4]) line += token[4] === "tab" ? "\t" : "\n";
      else if (token[1] === "tab") line += "\t";
      else if (token[1] === "br") line += "\n";
      else line += xmlEntities(token[3] ?? "");
    }
    if (line.trim()) paragraphs.push(line.trim());
  }

  return {
    text: cleanText(paragraphs.join("\n")),
    title: name,
    format: "docx",
    warning: paragraphs.length === 0 ? "No paragraphs were found; the document may contain only images." : undefined
  };
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let index = 0;
  for (const char of letters) index = index * 26 + (char.charCodeAt(0) - 64);
  return Math.max(1, index);
}

/** Read .xlsx worksheets into tab-separated rows including shared strings. */
export async function parseXlsx(name: string, bytes: Uint8Array): Promise<ParsedDocument> {
  const files = await readZip(bytes);
  const shared: string[] = [];
  const strings = files.get("xl/sharedStrings.xml");
  if (strings) {
    const xml = new TextDecoder().decode(strings);
    for (const item of xml.matchAll(/<si\b[\s\S]*?<\/si>/g)) {
      const parts = [...item[0].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlEntities(m[1] ?? ""));
      shared.push(parts.join(""));
    }
  }

  const sheets = [...files.entries()]
    .filter(([path]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(path))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));

  if (sheets.length === 0) throw new Error("This .xlsx has no worksheets — it may be encrypted or corrupt.");

  const output: string[] = [];
  for (const [path, data] of sheets) {
    const xml = new TextDecoder().decode(data);
    output.push(`# ${path.split("/").pop()}`);
    for (const row of xml.matchAll(/<row\b[\s\S]*?<\/row>/g)) {
      const cells: Array<{ column: number; value: string }> = [];
      for (const cell of row[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g)) {
        const attributes = cell[1] ?? cell[3] ?? "";
        const body = cell[2] ?? "";
        const ref = /r="([A-Z]+\d+)"/.exec(attributes)?.[1] ?? "";
        const column = ref ? columnIndex(ref) : cells.length + 1;
        let value = "";
        if (/t="s"/.test(attributes)) {
          const index = Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? -1);
          value = shared[index] ?? "";
        } else if (/t="inlineStr"/.test(attributes)) {
          value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlEntities(m[1] ?? "")).join("");
        } else {
          value = xmlEntities(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "");
        }
        if (value) cells.push({ column, value });
      }
      if (cells.length === 0) continue;
      const width = Math.max(...cells.map((cell) => cell.column));
      const line = Array.from({ length: width }, (_, index) => cells.find((cell) => cell.column === index + 1)?.value ?? "");
      output.push(line.join("\t"));
    }
  }

  return {
    text: cleanText(output.join("\n")),
    title: name,
    format: "xlsx",
    warning: shared.length === 0 ? undefined : undefined
  };
}
