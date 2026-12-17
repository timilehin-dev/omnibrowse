import { parseDocx, parseXlsx } from "./office";
import { parsePdf } from "./pdf";
import { parsePlainDocument, type ParsedDocument } from "./text";

export type { ParsedDocument } from "./text";

export const SUPPORTED_DOCUMENT_EXTENSIONS = ["txt", "md", "csv", "json", "log", "docx", "xlsx", "pdf"] as const;

export function documentExtension(name: string): string {
  return (String(name ?? "").toLowerCase().split(".").pop() ?? "").replace(/[^a-z0-9]/g, "");
}

export function isSupportedDocument(name: string): boolean {
  return (SUPPORTED_DOCUMENT_EXTENSIONS as readonly string[]).includes(documentExtension(name));
}

/** Parse an in-memory document into readable text for the agent. */
export async function parseDocument(name: string, bytes: Uint8Array): Promise<ParsedDocument> {
  const extension = documentExtension(name);
  if (!isSupportedDocument(name)) {
    throw new Error(
      `Cannot ingest .${extension || "?"} files. Supported: ${SUPPORTED_DOCUMENT_EXTENSIONS.join(", ")}.`
    );
  }
  switch (extension) {
    case "docx": return parseDocx(name, bytes);
    case "xlsx": return parseXlsx(name, bytes);
    case "pdf": return parsePdf(name, bytes);
    default: return parsePlainDocument(name, bytes);
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(String(value ?? ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
