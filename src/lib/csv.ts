/**
 * Minimal RFC-4180 CSV writer for the data tools.
 *
 * The agent extracts tables and hands them to the user as .csv files
 * (data_save); the only thing that goes wrong in practice is a cell with a
 * comma, quote, or newline in it, so the writer quotes exactly when required
 * and doubles any embedded quotes. Pure, no dependencies, testable
 * headlessly.
 */

export function csvCell(value: unknown): string {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Render rows (and an optional header row) as a CSV document with CRLF line
 * endings, the form Excel and Sheets both open cleanly.
 */
export function toCsv(rows: Array<Array<unknown>>, header?: string[]): string {
  const lines: string[] = [];
  if (header && header.length > 0) lines.push(header.map(csvCell).join(","));
  for (const row of rows) lines.push(row.map(csvCell).join(","));
  return lines.length > 0 ? `${lines.join("\r\n")}\r\n` : "";
}
