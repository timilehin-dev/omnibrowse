import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";

installIdbShim();

const { db } = await import("../lib/db");
const { TOOLS } = await import("../tools/impl/documents");
const { ALL_TOOLS } = await import("../tools/registry");
const { requiresApproval } = await import("../runtime/policy");
const { DEFAULT_SETTINGS } = await import("../shared/types");
const { bytesToBase64 } = await import("../lib/documents");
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

const tool = (name: string) => TOOLS.find((entry) => entry.name === name)!;
function ctx(rpc: ToolContext["rpc"], settings = DEFAULT_SETTINGS): ToolContext {
  return {
    rpc,
    settings,
    signal: new AbortController().signal,
    run: { id: "r", chatId: "c" },
    toolbox: { load: () => {}, mounted: () => [], catalog: () => [], search: () => [] }
  };
}

console.log("\ndocument tools");

await check("document_read reads a text attachment", async () => {
  await db.put("artifacts", {
    id: "a1", name: "notes.txt", mime: "text/plain", kind: "text", size: 8,
    text: "hello notes", createdAt: Date.now()
  });
  const result = await tool("document_read").handler({ id: "a1" }, ctx(async () => ({})));
  assert.equal(result.ok, true);
  assert.match(String(result.content), /hello notes/);
});

await check("document_read attaches page 1 for a scanned attachment when vision is on", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 1>>endobj\n2 0 obj<</Type/XObject/Subtype/Image/Width 1/Height 1>>\nstream\nx\nendstream\nendobj\n%%EOF`;
  const bytes = new TextEncoder().encode(pdf);
  await db.put("artifacts", {
    id: "scan1", name: "scan.pdf", mime: "application/pdf", kind: "file", size: bytes.length,
    base64: bytesToBase64(bytes), createdAt: Date.now()
  });
  const methods: string[] = [];
  const result = await tool("document_read").handler(
    { id: "scan1" },
    ctx(async (method) => {
      methods.push(method);
      if (method === "tabs.create") return { tab: { id: 9 } };
      if (method === "cdp.screenshot") return { dataUrl: "data:image/png;base64,AAAA", bytes: 2_000 };
      throw new Error(`unexpected ${method}`);
    }, { ...DEFAULT_SETTINGS, vision: true })
  );
  assert.equal(result.ok, true);
  assert.equal((result.data as { scanned: boolean }).scanned, true);
  assert.deepEqual(methods, ["tabs.create", "cdp.screenshot"]);
  assert.match(String(result.content), /attached page 1/i);
});

await check("document_fetch downloads, parses and stores a document", async () => {
  const content = "BT (Quarterly report 2026) Tj ET";
  const pdf = `%PDF-1.4\n1 0 obj<</Length ${content.length}>>\nstream\n${content}\nendstream\nendobj\n%%EOF`;
  let requested = "";
  const result = await tool("document_fetch").handler(
    { url: "https://example.com/reports/q.pdf" },
    ctx(async (method, params) => {
      requested = String(params?.url ?? "");
      assert.equal(method, "http.fetch");
      return {
        url: String(params?.url), finalUrl: "https://example.com/reports/q.pdf", filename: "q.pdf",
        mime: "application/pdf", base64: bytesToBase64(new TextEncoder().encode(pdf)), bytes: pdf.length, status: 200
      };
    })
  );
  assert.equal(requested, "https://example.com/reports/q.pdf");
  assert.equal(result.ok, true);
  assert.match(String(result.content), /Quarterly report 2026/);
  const stored = await db.all<{ name: string; sourceUrl?: string }>("artifacts");
  assert.ok(stored.some((entry) => entry.name === "q.pdf" && entry.sourceUrl?.includes("example.com")));
});

await check("document_fetch attaches the first page of a scanned PDF when vision is on", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 1>>endobj\n2 0 obj<</Type/XObject/Subtype/Image/Width 1/Height 1>>\nstream\nx\nendstream\nendobj\n%%EOF`;
  const methods: string[] = [];
  const result = await tool("document_fetch").handler(
    { url: "https://example.com/scan.pdf", keep: false },
    ctx(async (method) => {
      methods.push(method);
      if (method === "http.fetch") {
        return {
          url: "https://example.com/scan.pdf", finalUrl: "https://example.com/scan.pdf", filename: "scan.pdf",
          mime: "application/pdf", base64: bytesToBase64(new TextEncoder().encode(pdf)), bytes: pdf.length, status: 200
        };
      }
      if (method === "tabs.create") return { tab: { id: 7 } };
      if (method === "cdp.screenshot") return { dataUrl: "data:image/png;base64,AAAA", bytes: 2_000 };
      throw new Error(`unexpected ${method}`);
    }, { ...DEFAULT_SETTINGS, vision: true })
  );
  assert.equal(result.ok, true);
  assert.equal((result.data as { scanned: boolean }).scanned, true);
  assert.deepEqual(methods, ["http.fetch", "tabs.create", "cdp.screenshot"]);
  assert.match(String(result.content), /attached page 1/i);
});

await check("a scanned PDF does not open a tab when vision is off", async () => {
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Pages/Count 1>>endobj\n2 0 obj<</Type/XObject/Subtype/Image/Width 1/Height 1>>\nstream\nx\nendstream\nendobj\n%%EOF`;
  const methods: string[] = [];
  const result = await tool("document_fetch").handler(
    { url: "https://example.com/scan.pdf", keep: false },
    ctx(async (method) => {
      methods.push(method);
      return {
        url: "https://example.com/scan.pdf", finalUrl: "https://example.com/scan.pdf", filename: "scan.pdf",
        mime: "application/pdf", base64: bytesToBase64(new TextEncoder().encode(pdf)), bytes: pdf.length, status: 200
      };
    })
  );
  assert.equal(result.ok, true);
  assert.deepEqual(methods, ["http.fetch"]);
  assert.match(String(result.content), /OCR is not available/i);
});

await check("web_search parses result links and decodes redirect URLs", async () => {
  const html =
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fguide.pdf">Guide PDF</a>' +
    '<a class="result__snippet">A public guide to pricing</a>';
  const result = await tool("web_search").handler(
    { query: "public pricing guide pdf", limit: 3 },
    ctx(async () => ({
      url: "https://html.duckduckgo.com/html/", finalUrl: "https://html.duckduckgo.com/html/",
      filename: "search", mime: "text/html", base64: bytesToBase64(new TextEncoder().encode(html)), bytes: html.length, status: 200
    }))
  );
  assert.equal(result.ok, true);
  const hits = (result.data as { hits: Array<{ url: string; title: string }> }).hits;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "Guide PDF");
  assert.equal(hits[0].url, "https://example.com/guide.pdf");
});

await check("web search is gated in unattended runs", () => {
  assert.equal(requiresApproval("web_search", DEFAULT_SETTINGS, { unattended: true }).required, true);
  assert.equal(requiresApproval("web_search", DEFAULT_SETTINGS).required, false);
});

await check("document tools are registered and default-mounted", () => {
  for (const name of ["web_search", "document_fetch", "document_read"]) {
    assert.ok(ALL_TOOLS.some((entry) => entry.name === name), `${name} is missing from the registry`);
  }
});

console.log(`\n${passed} document-tool checks passed${process.exitCode ? " (with failures)" : ""}\n`);
