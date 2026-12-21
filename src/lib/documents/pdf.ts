import { inflateRaw } from "./zip";
import { cleanText, type ParsedDocument } from "./text";

/**
 * Best-effort PDF text extraction. It reads text operators from content
 * streams (uncompressed or FlateDecode) and does not need a dependency.
 *
 * Limits: no font CMaps, no layout reconstruction, no OCR. Scanned or
 * subset-encoded PDFs may yield little or no text — say so in `warning`
 * rather than pretending the document was empty.
 */

/** Cap the page count so a corrupt /Count cannot inflate it without bound. */
const MAX_PAGES = 10_000;

function latin1(bytes: Uint8Array): string {
  let text = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    text += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return text;
}

function decodePdfString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i] ?? "";
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(raw.slice(i + 1))?.[0] ?? next;
      out += String.fromCharCode(parseInt(octal, 8));
      i += octal.length;
      continue;
    }
    out += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next === "b" ? "\b" : next === "f" ? "\f" : next;
    i += 1;
  }
  return out;
}

function stringsIn(content: string): string {
  const lines: string[] = [];
  for (const block of content.matchAll(/BT([\s\S]*?)ET/g)) {
    const pieces: string[] = [];
    const source = block[1] ?? "";
    const pattern = /\(((?:\\.|[^\\()])*)\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g;
    for (const hit of source.matchAll(pattern)) {
      if (hit[1] !== undefined) {
        pieces.push(decodePdfString(hit[1]));
      } else if (hit[2] !== undefined) {
        const hex = (hit[2] ?? "").replace(/\s+/g, "");
        if (/^[0-9A-Fa-f]+$/.test(hex) && hex.length % 2 === 0) {
          let value = "";
          for (let i = 0; i < hex.length; i += 2) value += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
          pieces.push(decodePdfString(value));
        }
      } else {
        for (const part of (hit[3] ?? "").matchAll(/\(((?:\\.|[^\\()])*)\)/g)) {
          pieces.push(decodePdfString(part[1] ?? ""));
        }
      }
    }
    if (pieces.length > 0) lines.push(pieces.join(""));
  }
  return lines.join("\n");
}

export async function parsePdf(name: string, bytes: Uint8Array): Promise<ParsedDocument> {
  if (bytes.length > 32 * 1024 * 1024) throw new Error("This PDF is over 32 MB; extract the pages you need first.");

  const source = latin1(bytes);
  if (!source.startsWith("%PDF")) throw new Error("Not a PDF file (missing %PDF header).");

  const chunks: string[] = [];
  const marker = /stream\r?\n/g;
  let hit: RegExpExecArray | null;
  while ((hit = marker.exec(source)) !== null) {
    const start = hit.index + hit[0].length;
    const end = source.indexOf("endstream", start);
    if (end < 0) break;
    marker.lastIndex = end + 9;

    const dictionary = source.slice(Math.max(0, hit.index - 300), hit.index);
    let streamBytes = bytes.subarray(start, end);
    if (/\/(?:FlateDecode|Fl)/.test(dictionary)) {
      try {
        streamBytes = await inflateRaw(streamBytes);
      } catch {
        continue;
      }
    }
    const text = stringsIn(latin1(streamBytes));
    if (text) chunks.push(text);
    if (chunks.length > 500) break;
  }

  const encrypted = /\/Encrypt\b/.test(source);
  // Encrypted streams cannot be decrypted here, so any text scraped from them
  // is noise rather than content.
  const text = encrypted ? "" : cleanText(chunks.join("\n"));
  const pageObjects = (source.match(/\/Type\s*\/Page\b/g) ?? []).length;
  const maxCount = Math.max(0, ...[...source.matchAll(/\/Count\s+(\d+)/g)].map((hit) => Number(hit[1] ?? 0)));
  const pageCount = Math.min(MAX_PAGES, pageObjects || maxCount);
  // Object streams and broken font maps can hide both text and the /Image
  // marker, so little extracted text is itself the signal for a vision fallback.
  const scanned = !encrypted && text.length < 20;
  return {
    text,
    title: name,
    format: "pdf",
    pages: pageCount || undefined,
    scanned,
    ...(encrypted ? { encrypted: true } : {}),
    warning: encrypted
      ? "This PDF is encrypted (password-protected), so its text could not be extracted. Ask the user for the password or an unlocked copy; a screenshot cannot reveal encrypted content."
      : scanned
        ? "This PDF has no text layer (it looks scanned or image-only). OCR is not available. With vision enabled, open the PDF in a tab and use cdp page_fullshot to read the page image, or ask for a text version."
        : "Text was extracted from PDF content streams; reading order and tables may be imperfect."
  };
}
