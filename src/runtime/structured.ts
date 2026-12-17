/**
 * Structured extraction core: turn delimited/JSON text into validated rows
 * that match a declared field schema, with every rejected row explained.
 *
 * Pure and headless-testable, so it lives next to the other runtime checks
 * (drift, budget, evidence). A tool or the agent loop feeds it already-parsed
 * text — a page's readable text, or an attached CSV/XLSX that the document
 * layer has flattened to text — and the schema decides the shape of the result.
 * No DOM, no chrome, no I/O here: this module only ever reads strings.
 */

export type FieldSpec = {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "date";
  required?: boolean;
};

export type RawSource = {
  /** "json" is an array of objects; "csv"/"tsv" are delimited rows. */
  format: "csv" | "tsv" | "json";
  text: string;
};

export type ExtractionReject = {
  /** 0-based position in the source (data rows only, header not counted). */
  index: number;
  /** The raw values that were attempted, for the user to see what failed. */
  values: Record<string, unknown>;
  reason: string;
};

export type ExtractionResult = {
  rows: Array<Record<string, unknown>>;
  rejects: ExtractionReject[];
  accepted: number;
  rejected: number;
  /** True when the first data row was treated as a column header. */
  usedHeader: boolean;
};

/**
 * Parse a delimited string (RFC-4180): quoted fields, escaped "" quotes, and
 * newlines inside quoted fields all survive. A bare trailing newline does not
 * produce an empty row.
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const source = String(text ?? "").replace(/\r\n/g, "\n");
  const rows: string[][] = [];
  let current: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (inQuotes) {
      if (c === '"') {
        if (i + 1 < source.length && source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === delimiter) {
      current.push(field);
      field = "";
    } else if (c === "\n") {
      current.push(field);
      field = "";
      if (current.some((cell) => cell.trim() !== "")) rows.push(current);
      current = [];
    } else {
      field += c;
    }
  }
  // Flush the final field and row (input without a trailing newline).
  if (field.length > 0 || current.length > 0) {
    current.push(field);
    if (current.some((cell) => cell.trim() !== "")) rows.push(current);
  }
  return rows;
}

export function coerceCell(
  value: unknown,
  type: FieldSpec["type"]
): { ok: true; value: unknown } | { ok: false; reason: string } {
  const raw = value == null ? "" : String(value).trim();
  switch (type) {
    case "string":
      return { ok: true, value: raw };
    case "number": {
      if (raw === "") return { ok: false, reason: "blank number" };
      const n = Number(raw);
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, reason: `not a number ("${raw}")` };
    }
    case "integer": {
      if (raw === "") return { ok: false, reason: "blank integer" };
      const n = Number(raw);
      return Number.isInteger(n) ? { ok: true, value: n } : { ok: false, reason: `not an integer ("${raw}")` };
    }
    case "boolean": {
      const v = raw.toLowerCase();
      if (v === "true" || v === "1" || v === "yes" || v === "on") return { ok: true, value: true };
      if (v === "false" || v === "0" || v === "no" || v === "off") return { ok: true, value: false };
      return { ok: false, reason: `not a boolean ("${raw}")` };
    }
    case "date": {
      if (raw === "") return { ok: false, reason: "blank date" };
      const iso = normalizeDate(raw);
      return iso ? { ok: true, value: iso } : { ok: false, reason: `not a date ("${raw}")` };
    }
  }
}

/** Accept epoch seconds/milliseconds or common date text; return ISO 8601 or null. */
function normalizeDate(raw: string): string | null {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    const ms = n < 1e12 ? n * 1000 : n; // small = seconds, large = milliseconds
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * If the first row's cells (case-insensitively) name every declared field, it
 * is a header and data rows map by name. Otherwise rows are mapped
 * positionally — field i takes column i.
 */
function detectHeaderMap(row: string[], fields: FieldSpec[]): Map<string, number> | null {
  const lowered = row.map((cell) => cell.trim().toLowerCase());
  const map = new Map<string, number>();
  for (const field of fields) {
    const idx = lowered.indexOf(field.name.trim().toLowerCase());
    if (idx >= 0) map.set(field.name, idx);
  }
  return map.size === fields.length ? map : null;
}

/** Materialise raw rows keyed by field name (as strings, before coercion). */
function rowsFromSource(source: RawSource, fields: FieldSpec[]): { records: Array<Record<string, unknown>>; usedHeader: boolean } {
  const text = source.text ?? "";
  if (source.format === "json") {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = [];
    }
    const arr = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
    return {
      records: arr.map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>) : {})),
      usedHeader: false
    };
  }

  const delimiter = source.format === "tsv" ? "\t" : ",";
  let grid = parseDelimited(text, delimiter);
  // An attached .xlsx flattens to TSV with one `# sheetN.xml` marker line per
  // worksheet ahead of its data (office.parseXlsx). Those markers are not data
  // and would otherwise poison header detection, so drop them before reading
  // the first row as a header. A marker is always a single leading cell.
  if (source.format === "tsv") {
    grid = grid.filter((row) => !(row.length === 1 && /^\s*#\s/.test(row[0])));
  }
  if (grid.length === 0) return { records: [], usedHeader: false };

  const headerMap = detectHeaderMap(grid[0], fields);
  const usedHeader = headerMap !== null;
  const start = usedHeader ? 1 : 0;
  const records: Array<Record<string, unknown>> = [];

  for (let r = start; r < grid.length; r += 1) {
    const cells = grid[r];
    const record: Record<string, unknown> = {};
    fields.forEach((field, index) => {
      record[field.name] = usedHeader ? cells[headerMap!.get(field.name)!] ?? "" : cells[index] ?? "";
    });
    records.push(record);
  }
  return { records, usedHeader };
}

/** Coerce and validate every row against the schema, keeping rejects explained. */
export function extractRows(source: RawSource, fields: FieldSpec[]): ExtractionResult {
  const prepared = rowsFromSource(source, fields);
  const rows: Array<Record<string, unknown>> = [];
  const rejects: ExtractionReject[] = [];

  prepared.records.forEach((raw, index) => {
    const record: Record<string, unknown> = {};
    const problems: string[] = [];

    for (const field of fields) {
      const rawValue = raw[field.name];
      const blank = rawValue == null || String(rawValue).trim() === "";
      if (blank) {
        record[field.name] = null;
        if (field.required) problems.push(`missing required "${field.name}"`);
        continue;
      }
      const coerced = coerceCell(rawValue, field.type);
      if (coerced.ok) record[field.name] = coerced.value;
      else {
        record[field.name] = rawValue;
        problems.push(`${field.name}: ${coerced.reason}`);
      }
    }

    if (problems.length > 0) rejects.push({ index, values: record, reason: problems.join("; ") });
    else rows.push(record);
  });

  return {
    rows,
    rejects,
    accepted: rows.length,
    rejected: rejects.length,
    usedHeader: prepared.usedHeader
  };
}
