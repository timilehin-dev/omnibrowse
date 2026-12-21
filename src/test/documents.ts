import assert from "node:assert/strict";

const { parseDocument, isSupportedDocument, bytesToBase64, base64ToBytes } = await import("../lib/documents");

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

function word(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function dword(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

async function zip(entries: Array<{ name: string; body: string; deflate?: boolean }>): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const locals: number[] = [];
  const centrals: number[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = [...encoder.encode(entry.name)];
    const raw = encoder.encode(entry.body);
    let data = raw;
    let method = 0;
    if (entry.deflate) {
      const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
      data = new Uint8Array(await new Response(stream).arrayBuffer());
      method = 8;
    }
    const local = [
      ...dword(0x04034b50), ...word(20), ...word(0), ...word(method), ...word(0), ...word(0),
      ...dword(0), ...dword(data.length), ...dword(raw.length), ...word(name.length), ...word(0),
      ...name, ...data
    ];
    const central = [
      ...dword(0x02014b50), ...word(20), ...word(20), ...word(0), ...word(method), ...word(0), ...word(0),
      ...dword(0), ...dword(data.length), ...dword(raw.length), ...word(name.length), ...word(0), ...word(0),
      ...word(0), ...word(0), ...dword(0), ...dword(offset), ...name
    ];
    locals.push(...local);
    centrals.push(...central);
    offset += local.length;
  }

  const cdOffset = offset;
  const eocd = [
    ...dword(0x06054b50), ...word(0), ...word(0), ...word(entries.length), ...word(entries.length),
    ...dword(centrals.length), ...dword(cdOffset), ...word(0)
  ];
  return new Uint8Array([...locals, ...centrals, ...eocd]);
}

console.log("\ndocument ingestion");

await check("plain text, markdown and CSV decode without a container", async () => {
  const bytes = new TextEncoder().encode("name,price\nA,10\nB,20");
  const csv = await parseDocument("prices.csv", bytes);
  assert.equal(csv.format, "csv");
  assert.match(csv.text, /name,price/);
  const md = await parseDocument("notes.md", new TextEncoder().encode("# Heading\nBody"));
  assert.match(md.text, /# Heading/);
});

await check(".docx paragraphs are extracted, including DEFLATE entries", async () => {
  const xml = `<?xml version="1.0"?><w:document><w:body>` +
    `<w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>Second line</w:t><w:tab/><w:t>tabbed</w:t></w:r></w:p>` +
    `<w:p><w:del><w:t>deleted</w:t></w:del></w:p></w:body></w:document>`;
  const bytes = await zip([{ name: "word/document.xml", body: xml, deflate: true }]);
  const result = await parseDocument("brief.docx", bytes);
  assert.equal(result.format, "docx");
  assert.match(result.text, /Hello & welcome/);
  assert.match(result.text, /Second line\ttabbed/);
  assert.doesNotMatch(result.text, /deleted/);
});

await check(".xlsx shared strings become rows", async () => {
  const strings = `<?xml version="1.0"?><sst><si><t>name</t></si><si><t>price</t></si><si><t>Widget</t></si></sst>`;
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12.5</v></c></row>` +
    `</sheetData></worksheet>`;
  const bytes = await zip([
    { name: "xl/sharedStrings.xml", body: strings },
    { name: "xl/worksheets/sheet1.xml", body: sheet }
  ]);
  const result = await parseDocument("costs.xlsx", bytes);
  assert.equal(result.format, "xlsx");
  assert.match(result.text, /name\tprice/);
  assert.match(result.text, /Widget\t12\.5/);
});

await check("PDF text operators are extracted", async () => {
  const content = `BT /F1 12 Tf 72 720 Td (Invoice total 42.00) Tj ET\nBT (Second line) Tj ET`;
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n2 0 obj<</Length ${content.length}>>\nstream\n${content}\nendstream\nendobj\n%%EOF`;
  const result = await parseDocument("invoice.pdf", new TextEncoder().encode(pdf));
  assert.equal(result.format, "pdf");
  assert.match(result.text, /Invoice total 42\.00/);
  assert.match(result.text, /Second line/);
  assert.match(result.warning ?? "", /reading order/);
});

await check("image-only PDFs are reported as scanned", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 2>>endobj\n2 0 obj<</Type/XObject/Subtype/Image/Width 1/Height 1>>\nstream\nx\nendstream\nendobj\n%%EOF`;
  const result = await parseDocument("scan.pdf", new TextEncoder().encode(pdf));
  assert.equal(result.format, "pdf");
  assert.equal(result.pages, 2);
  assert.equal(result.scanned, true);
  assert.equal(result.encrypted, undefined);
  assert.match(result.warning ?? "", /no text layer/i);
  assert.match(result.warning ?? "", /vision/i);
});

await check("low-text PDFs without an /Image marker still try vision", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 1>>endobj\n2 0 obj<</Length 0>>\nstream\n\nendstream\nendobj\n%%EOF`;
  const result = await parseDocument("fonts.pdf", new TextEncoder().encode(pdf));
  assert.equal(result.scanned, true);
  assert.match(result.warning ?? "", /no text layer/i);
});

await check("encrypted PDFs are flagged and never treated as scanned", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 4>>endobj\n2 0 obj<</Encrypt 3 0 R>>endobj\n%%EOF`;
  const result = await parseDocument("locked.pdf", new TextEncoder().encode(pdf));
  assert.equal(result.encrypted, true);
  assert.equal(result.scanned, false);
  assert.equal(result.pages, 4);
  assert.match(result.warning ?? "", /encrypted/i);
  assert.doesNotMatch(result.warning ?? "", /vision/i);
});

await check("page count prefers /Type /Page objects over a stale /Count", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 99>>endobj\n` +
    `2 0 obj<</Type/Page/Parent 1 0 R>>endobj\n3 0 obj<</Type/Page/Parent 1 0 R>>endobj\n` +
    `4 0 obj<</Type/Page/Parent 1 0 R>>endobj\n%%EOF`;
  const result = await parseDocument("pages.pdf", new TextEncoder().encode(pdf));
  assert.equal(result.pages, 3);
});

await check("unsupported formats fail with a useful message", async () => {
  assert.equal(isSupportedDocument("a.docx"), true);
  assert.equal(isSupportedDocument("a.exe"), false);
  await assert.rejects(parseDocument("a.exe", new Uint8Array([1, 2, 3])), /Cannot ingest/);
});

await check("binary documents survive a base64 round-trip", () => {
  const bytes = new Uint8Array([0, 255, 10, 200, 3]);
  assert.deepEqual([...base64ToBytes(bytesToBase64(bytes))], [...bytes]);
});

console.log(`\n${passed} document checks passed${process.exitCode ? " (with failures)" : ""}\n`);
