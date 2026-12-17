import assert from "node:assert/strict";
import { parseDelimited, extractRows, type FieldSpec } from "../runtime/structured";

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

console.log("\ndelimited parsing: RFC-4180 quirks");

await check("quoted fields with commas, escaped quotes and newlines survive", () => {
  const grid = parseDelimited('name,note\n"Ada","said ""hi""\nnext line"', ",");
  assert.deepEqual(grid, [["name", "note"], ["Ada", 'said "hi"\nnext line']]);
});

await check("a bare trailing newline does not add an empty row", () => {
  const grid = parseDelimited("a,b\n1,2\n", ",");
  assert.deepEqual(grid, [["a", "b"], ["1", "2"]]);
});

await check("a fully blank row is dropped", () => {
  const grid = parseDelimited("a,b\n1,2\n\n3,4\n", ",");
  assert.deepEqual(grid, [["a", "b"], ["1", "2"], ["3", "4"]]);
});

console.log("header detection vs positional mapping");

await check("a first row that names every field is used as a header", () => {
  const fields: FieldSpec[] = [
    { name: "city", type: "string" },
    { name: "temp", type: "number" }
  ];
  const result = extractRows({ format: "csv", text: "city,temp\nParis,4.2\nLima,17" }, fields);
  assert.equal(result.usedHeader, true);
  assert.deepEqual(result.rows, [
    { city: "Paris", temp: 4.2 },
    { city: "Lima", temp: 17 }
  ]);
});

await check("when the first row is data, fields map positionally", () => {
  const fields: FieldSpec[] = [
    { name: "city", type: "string" },
    { name: "temp", type: "number" }
  ];
  const result = extractRows({ format: "csv", text: "Paris,4.2\nLima,17" }, fields);
  assert.equal(result.usedHeader, false);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].city, "Paris");
  assert.equal(result.rows[0].temp, 4.2);
});

console.log("type coercion and required flags");

await check("integers, booleans and dates coerce to clean JSON values", () => {
  const fields: FieldSpec[] = [
    { name: "count", type: "integer" },
    { name: "active", type: "boolean" },
    { name: "started", type: "date" }
  ];
  const result = extractRows({ format: "json", text: '[{"count":"3","active":"on","started":"2026-01-02"}]' }, fields);
  assert.deepEqual(result.rows[0], {
    count: 3,
    active: true,
    started: new Date("2026-01-02").toISOString()
  });
});

await check("a required blank field rejects its row, keeping the rest clean", () => {
  const fields: FieldSpec[] = [
    { name: "name", type: "string", required: true },
    { name: "price", type: "number" }
  ];
  const result = extractRows({ format: "csv", text: "name,price\n,9.9\nBolt,2" }, fields);
  assert.equal(result.accepted, 1);
  assert.equal(result.rejected, 1);
  assert.deepEqual(result.rows, [{ name: "Bolt", price: 2 }]);
  assert.match(result.rejects[0].reason, /required "name"/);
});

await check("a value that fails its type is rejected with the row number and reason", () => {
  const fields: FieldSpec[] = [{ name: "qty", type: "integer" }];
  const result = extractRows({ format: "csv", text: "qty\n5\n1.5\n7" }, fields);
  assert.equal(result.accepted, 2);
  assert.equal(result.rejected, 1);
  assert.equal(result.rejects[0].index, 1);
  assert.match(result.rejects[0].reason, /not an integer/);
});

await check("an unknown JSON source yields a clean empty result, not a throw", () => {
  const fields: FieldSpec[] = [{ name: "x", type: "string" }];
  const result = extractRows({ format: "json", text: "not json at all" }, fields);
  assert.equal(result.accepted, 0);
  assert.equal(result.rejected, 0);
});

console.log("the spreadsheet path: xlsx flattens to TSV, same core as page text");

await check("tab-separated worksheet rows extract through the same path", () => {
  const fields: FieldSpec[] = [
    { name: "item", type: "string" },
    { name: "stock", type: "number" }
  ];
  // office.ts flattens each worksheet to tab-separated rows.
  const tsv = "item\tstock\nwidget\t120\nwidget, deluxe\t40";
  const result = extractRows({ format: "tsv", text: tsv }, fields);
  assert.equal(result.usedHeader, true);
  assert.deepEqual(result.rows, [
    { item: "widget", stock: 120 },
    { item: "widget, deluxe", stock: 40 }
  ]);
});

await check("an attached .xlsx's sheet-marker line does not poison header detection", () => {
  const fields: FieldSpec[] = [
    { name: "item", type: "string" },
    { name: "stock", type: "number" }
  ];
  // This is the exact shape parseDocument emits for an .xlsx: one `# sheet1.xml`
  // marker line per worksheet, then the tab-separated rows (header + data).
  const xlsxText = "# sheet1.xml\nitem\tstock\nwidget\t120\nwidget, deluxe\t40";
  const result = extractRows({ format: "tsv", text: xlsxText }, fields);
  assert.equal(result.usedHeader, true, "the marker line must not be read as data");
  assert.deepEqual(result.rows, [
    { item: "widget", stock: 120 },
    { item: "widget, deluxe", stock: 40 }
  ]);
  assert.equal(result.rejected, 0, "the marker must not reject the real header");
});

console.log(`\n${passed} structured checks passed${process.exitCode ? " (with failures)" : ""}\n`);
