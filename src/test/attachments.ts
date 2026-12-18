import assert from "node:assert/strict";
import { readPanelCss } from "./panel-css";
import { installIdbShim } from "./idb-shim";

installIdbShim();

// Minimal element shim for fileBadge (the view itself runs in the browser).
Object.assign(globalThis, {
  document: {
    createElement: () => {
      const el = { className: "", textContent: "", setAttribute() {} };
      return el;
    }
  }
});

const { fileBadge, fileKind, fileLabel } = await import("../panel/fileIcon");
const { artifactBlob } = await import("../panel/views/artifacts");
const { bytesToBase64 } = await import("../lib/documents");
const { db } = await import("../lib/db");
const { commitAttachments, discardAttachments, removeArtifact } = await import("../panel/attachmentStore");
const { readFileSync } = await import("node:fs");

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

console.log("\nattachments and clippings");

await check("file types map to labelled badges", () => {
  assert.equal(fileKind("report.pdf"), "pdf");
  assert.equal(fileKind("brief.docx"), "doc");
  assert.equal(fileKind("costs.xlsx"), "sheet");
  assert.equal(fileKind("rows.csv"), "csv");
  assert.equal(fileLabel("notes.md"), "MD");
  assert.equal(fileLabel("archive.bin"), "BIN");
  const badge = fileBadge("report.pdf") as unknown as { className: string; textContent: string };
  assert.match(badge.className, /kind-pdf/);
  assert.equal(badge.textContent, "PDF");
});

await check("binary artifacts rebuild the original bytes for download", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
  const blob = artifactBlob({
    id: "a1", name: "doc.pdf", mime: "application/pdf", kind: "file", size: bytes.length,
    base64: bytesToBase64(bytes), createdAt: 1
  });
  assert.ok(blob);
  assert.equal(blob.type, "application/pdf");
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...bytes]);
});

await check("text artifacts download from stored text", async () => {
  const blob = artifactBlob({
    id: "a2", name: "notes.txt", mime: "text/plain", kind: "text", size: 5,
    text: "hello", createdAt: 1
  });
  assert.ok(blob);
  assert.equal(await blob.text(), "hello");
  assert.equal(artifactBlob({ id: "a3", name: "empty", mime: "", kind: "file", size: 0, createdAt: 1 }), null);
});

await check("draft attachments stay out of Clippings until committed", async () => {
  const draft = { id: "draft-1", name: "draft.pdf", mime: "application/pdf", kind: "file" as const, size: 4, createdAt: 1 };
  assert.equal((await db.all<{ id: string }>("artifacts")).some((entry) => entry.id === draft.id), false);
  await commitAttachments([draft]);
  assert.equal((await db.all<{ id: string }>("artifacts")).some((entry) => entry.id === draft.id), true);
  await discardAttachments([draft]);
  assert.equal((await db.all<{ id: string }>("artifacts")).some((entry) => entry.id === draft.id), false);
});

await check("the composer does not write artifacts at attach time", () => {
  const chat = readFileSync("src/panel/views/chat.ts", "utf8");
  assert.doesNotMatch(chat, /db\.put\("artifacts"/, "attachFile must not persist to the artifacts store");
  assert.match(chat, /commitAttachments\(pending\)/, "files are committed only when the message is sent");
  assert.match(chat, /discardAttachments\(pending\)/, "a failed send rolls the commit back");
});

await check("clippings can be deleted and stay deleted", async () => {
  const keep = { id: "keep-1", name: "keep.pdf", mime: "application/pdf", kind: "file" as const, size: 4, createdAt: 1 };
  const drop = { id: "drop-1", name: "drop.pdf", mime: "application/pdf", kind: "file" as const, size: 4, createdAt: 2 };
  await commitAttachments([keep, drop]);
  await removeArtifact(drop.id);
  const rows = await db.all<{ id: string }>("artifacts");
  assert.equal(rows.some((entry) => entry.id === drop.id), false, "deleted clipping must be gone from the store");
  assert.equal(rows.some((entry) => entry.id === keep.id), true, "other clippings must be untouched");
  await removeArtifact(keep.id);
});

await check("the clippings view exposes a two-step delete control", () => {
  const view = readFileSync("src/panel/views/artifacts.ts", "utf8");
  assert.match(view, /removeArtifact\(/, "view must call the store delete helper");
  assert.match(view, /armDelete\(/, "delete is armed before it fires");
  assert.match(view, /Confirm deleting/, "confirming state is labelled for assistive tech");
  const css = readPanelCss();
  assert.match(css, /\.act-btn\s*\{/, "compact row action button style exists");
  assert.match(css, /\.list-title\s*\{[^}]*display:\s*block/, "titles must be block-level so ellipsis works");
  assert.match(css, /\.list-main\s*\{[^}]*display:\s*flex/, "row text column stacks title over meta");
});

console.log(`\n${passed} attachment checks passed${process.exitCode ? " (with failures)" : ""}\n`);
