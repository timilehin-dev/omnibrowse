import { redactSecrets } from "../redact";

export type ParsedDocument = {
  text: string;
  title: string;
  format: string;
  pages?: number;
  /** True when a PDF has no usable text layer (scanned, image-only, or unreadable fonts). */
  scanned?: boolean;
  /** True when the PDF dictionary marks it encrypted; text cannot be read. */
  encrypted?: boolean;
  warning?: string;
};

const MAX_CHARS = 1_500_000;

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function cleanText(text: string): string {
  return redactSecrets(
    text
      .replace(/\r\n?/g, "\n")
      .replace(/\u0000/g, "")
      .replace(/[^\S\n\t]+/g, " ")
      .replace(/\n{4,}/g, "\n\n\n")
  ).slice(0, MAX_CHARS);
}

/** Plain text, Markdown and CSV all arrive as UTF-8 with no container parsing. */
export function parsePlainDocument(name: string, bytes: Uint8Array): ParsedDocument {
  const raw = decodeUtf8(bytes);
  const extension = name.toLowerCase().split(".").pop() ?? "txt";
  return {
    text: cleanText(raw),
    title: name,
    format: extension,
    warning: raw.includes("\ufffd") ? "Some bytes were not valid UTF-8 and were replaced." : undefined
  };
}

export function xmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10) || 0))
    .replace(/&amp;/g, "&");
}
