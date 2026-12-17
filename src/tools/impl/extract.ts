import type { ToolDefinition } from "../defs";
import { db } from "../../lib/db";
import type { Artifact, ToolOutcome } from "../../shared/types";
import { base64ToBytes, parseDocument } from "../../lib/documents";
import { extractRows, type FieldSpec, type RawSource } from "../../runtime/structured";

/**
 * structured_extract: pull clean, typed rows out of page text or an attached
 * CSV/XLSX/JSON file, checked against a field schema the caller declares. The
 * document path reuses parseDocument exactly like document_read, so an attached
 * spreadsheet and a page's text go through the same extraction core.
 */

type ParsedFields = { ok: true; fields: FieldSpec[] } | { ok: false; error: string };

function parseFields(raw: unknown): ParsedFields {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "fields must be a non-empty array of { name, type, required? }." };
  }
  const types: Array<FieldSpec["type"]> = ["string", "number", "integer", "boolean", "date"];
  const fields: FieldSpec[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    if (item == null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `fields[${index}] must be an object { name, type, required? }.` } as ParsedFields;
    }
    const entry = item as Record<string, unknown>;
    const name = String(entry.name ?? "").trim();
    const type = String(entry.type ?? "string").toLowerCase() as FieldSpec["type"];
    if (!name) return { ok: false, error: `fields[${index}] is missing a name.` } as ParsedFields;
    if (!types.includes(type)) {
      return { ok: false, error: `fields[${index}] ("${name}") has a bad type "${type}"; use ${types.join(", ")}.` } as ParsedFields;
    }
    if (seen.has(name)) return { ok: false, error: `duplicate field name "${name}".` } as ParsedFields;
    seen.add(name);
    fields.push({ name, type, required: entry.required === true });
  });
  return { ok: true, fields };
}

/** Pick the delimited format the source text was flattened to. */
function formatFor(name: string): RawSource["format"] {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (ext === "tsv") return "tsv";
  if (ext === "xlsx") return "tsv"; // office.ts flattens worksheets to tab-separated rows
  if (ext === "json") return "json";
  return "csv";
}

async function sourceFromDocument(id: string, name: string): Promise<RawSource> {
  const artifacts = await db.all<Artifact>("artifacts");
  const found = id ? artifacts.find((entry) => entry.id === id) : artifacts.find((entry) => entry.name === name);
  if (!found) throw new Error(`No attached or downloaded document matches "${id || name}".`);

  const text =
    found.base64 || found.text === undefined
      ? (await parseDocument(found.name, base64ToBytes(found.base64 ?? ""))).text
      : (found.text as string);
  return { format: formatFor(found.name), text };
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "structured_extract",
    group: "data",
    effects: "read",
    approval: "never",
    description:
      "Extract clean, typed rows from page text or an attached CSV/XLSX/JSON file, checking them against a field schema you declare. Each field is { name, type, required? } where type is string, number, integer, boolean or date. Give the source as `text` (with `format`) or point at an attached document with `id` or `name`. Returns the accepted rows as JSON plus every rejected row with the reason it failed, so nothing valid is dropped silently.",
    parameters: {
      type: "object",
      properties: {
        fields: {
          type: "array",
          description: "The schema. A non-empty list of { name, type, required? }.",
          items: {
            type: "object",
            description: "A field: name, one of string/number/integer/boolean/date, and an optional required flag."
          }
        },
        text: { type: "string", description: "Raw source text (delimited or JSON). Use with format; omit when reading an attached document." },
        format: { type: "string", enum: ["csv", "tsv", "json"], description: "How to read `text`. Default csv." },
        id: { type: "string", description: "Attached document id (an @artifact: mention)." },
        name: { type: "string", description: "Attached document filename, alternative to id." }
      },
      required: ["fields"]
    },
    handler: async (args): Promise<ToolOutcome> => {
      const schema = parseFields(args.fields);
      if (!schema.ok) return { ok: false, summary: "bad schema", content: schema.error, error: schema.error };

      const hasText = typeof args.text === "string" && args.text.trim() !== "";
      const docRef = String(args.id ?? "").trim() || String(args.name ?? "").trim();
      if (!hasText && !docRef) {
        return {
          ok: false,
          summary: "no source",
          content: "structured_extract needs a source: pass text, or point at an attached document with id or name.",
          error: "no source"
        };
      }

      let source: RawSource;
      let sourceLabel = "text";
      if (hasText) {
        source = { format: (args.format as RawSource["format"]) ?? "csv", text: String(args.text) };
      } else {
        try {
          source = await sourceFromDocument(String(args.id ?? "").trim(), String(args.name ?? "").trim());
          sourceLabel = String(args.name ?? args.id ?? "document");
        } catch (error) {
          return { ok: false, summary: "no document", content: error instanceof Error ? error.message : String(error), error: String(error) };
        }
      }

      const result = extractRows(source, schema.fields);

      if (result.accepted === 0) {
        return {
          ok: false,
          summary: "0 rows matched",
          content:
            `No rows in ${sourceLabel} matched the schema.` +
            (result.rejects.length > 0 ? `\nRejected:\n${result.rejects.slice(0, 8).map((r) => `  - row ${r.index}: ${r.reason}`).join("\n")}` : "") +
            `\nCheck the field names against the source header, or the types against the values.`,
          error: "no matching rows",
          data: { rejects: result.rejects.slice(0, 20), usedHeader: result.usedHeader }
        };
      }

      const preview = result.rows.slice(0, 40);
      const note = result.rejects.length > 0 ? `\nRejected ${result.rejects.length} row${result.rejects.length === 1 ? "" : "s"} (first 8 below).` : "";
      const rejectLines = result.rejects.slice(0, 8).map((r) => `  - row ${r.index}: ${r.reason}`);
      return {
        ok: true,
        summary: `${result.accepted} rows from ${sourceLabel}`,
        content:
          `Extracted ${result.accepted} of ${result.accepted + result.rejected} rows from ${sourceLabel}` +
          (result.usedHeader ? " (matched a header row)." : " (positional fields).") +
          note +
          (rejectLines.length > 0 ? `\n${rejectLines.join("\n")}` : "") +
          `\n\n${JSON.stringify(preview, null, 2).slice(0, 8000)}`,
        data: {
          rows: result.rows,
          rejects: result.rejects,
          accepted: result.accepted,
          rejected: result.rejected,
          usedHeader: result.usedHeader
        }
      };
    }
  }
];
