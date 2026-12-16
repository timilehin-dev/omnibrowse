import assert from "node:assert/strict";
import { csvCell, toCsv } from "../lib/csv";
import { TOOLS } from "../tools/impl/breadth";
import type { ToolContext } from "../tools/defs";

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

console.log("\ncsv writer");

await check("plain cells pass through unquoted", () => {
  assert.equal(csvCell("hello"), "hello");
  assert.equal(csvCell(42), "42");
  assert.equal(csvCell(null), "", "a null cell becomes an empty string");
});

await check("cells with commas, quotes and newlines are quoted and escaped", () => {
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("line1\nline2"), '"line1\nline2"');
  assert.equal(csvCell('x,"y",z'), '"x,""y"",z"');
});

await check("a full table renders with a header and CRLF endings", () => {
  const out = toCsv(
    [
      ["Apple", "1,000", "2026"],
      ['Bread "soft"', "2,400", "2026"]
    ],
    ["name", "price_cents", "year"]
  );
  assert.equal(
    out,
    'name,price_cents,year\r\nApple,"1,000",2026\r\n"Bread ""soft""","2,400",2026\r\n'
  );
});

await check("an empty table writes only the header row, if any", () => {
  assert.equal(toCsv([], ["name", "price"]), "name,price\r\n", "a header-only file is valid and useful");
  assert.equal(toCsv([]), "", "no header, no rows -> empty");
});

// --- data_save: the tool that hands collected data back to the user as a file. ---

const dataSave = TOOLS.find((tool) => tool.name === "data_save")!;

function fakeCtx(calls: Array<{ url: string; filename: string }>): ToolContext {
  const rpc: ToolContext["rpc"] = async (method, params) => {
    if (method === "downloads.start") {
      calls.push({ url: String(params?.url ?? ""), filename: String(params?.filename ?? "") });
      return { id: 42, url: String(params?.url ?? ""), filename: String(params?.filename ?? "") };
    }
    return {} as never;
  };
  return {
    rpc,
    settings: undefined as unknown as ToolContext["settings"],
    signal: new AbortController().signal,
    run: { id: "run-x", chatId: "chat-x", source: "panel" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  };
}

await check("data_save hands the agent's text to the downloads RPC as a UTF-8 data URL", async () => {
  const calls: Array<{ url: string; filename: string }> = [];
  const ctx = fakeCtx(calls);
  const content = 'name,price\r\nA,"1,000"\r\n';
  const result = await dataSave.handler({ filename: "reports/prices.csv", content, mime: "text/csv" }, ctx);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1, "exactly one download was started");
  assert.match(calls[0].url, /^data:text\/csv;base64,/);
  const base64 = calls[0].url.slice(calls[0].url.indexOf("base64,") + 7);
  assert.equal(Buffer.from(base64, "base64").toString("utf8"), content, "UTF-8 round-trips");
  assert.equal(calls[0].filename, "reports/prices.csv");
});

await check("data_save refuses absolute paths and parent traversal", async () => {
  const mk = () => fakeCtx([]);
  assert.equal((await dataSave.handler({ filename: "/etc/passwd", content: "x" }, mk())).ok, false, "absolute path refused");
  assert.equal((await dataSave.handler({ filename: "reports/../secrets.csv", content: "x" }, mk())).ok, false, "'..' refused");
  assert.equal((await dataSave.handler({ filename: "C:\\evil.csv", content: "x" }, mk())).ok, false, "drive-letter refused");
});

await check("data_save refuses an over-size export and says how to shrink it", async () => {
  const result = await dataSave.handler({ filename: "big.csv", content: "x".repeat(5 * 1024 * 1024) }, fakeCtx([]));
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /limit/i);
});

console.log(`\n${passed} csv checks passed${process.exitCode ? " (with failures)" : ""}\n`);
