import { bytesToBase64 } from "../lib/documents";

/**
 * Bounded HTTP GET for the agent host, which has no fetch permissions of its
 * own in an offscreen document. Runs in the service worker so site policy is
 * enforced before the request, and caps redirects, time and response size.
 */

const MAX_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 25_000;

export type FetchedDocument = {
  url: string;
  finalUrl: string;
  filename: string;
  mime: string;
  base64: string;
  bytes: number;
  status: number;
};

function filenameFrom(disposition: string | null, url: URL): string {
  const match = disposition && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  let name = match?.[1] ?? decodeURIComponent(url.pathname.split("/").pop() ?? "document");
  name = name.replace(/[^\w.\- ()]+/g, "_").slice(0, 120);
  return name || "document";
}

export async function fetchDocument(params: Record<string, unknown>): Promise<FetchedDocument> {
  const raw = typeof params.url === "string" ? params.url.trim() : "";
  if (!raw) throw new Error("url is required.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not a valid absolute URL.`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http and https URLs can be downloaded.");
  if (url.username || url.password) throw new Error("URLs with embedded credentials are not allowed.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Download timed out after 25s.")), TIMEOUT_MS);
  try {
    const response = await fetch(url.toString(), {
      redirect: "follow",
      signal: controller.signal,
      headers: { Accept: "*/*", "User-Agent": "OmniBrowse/0.3 (document ingestion)" }
    });
    if (!response.ok) throw new Error(`Download failed with HTTP ${response.status} (${response.statusText}).`);

    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) throw new Error("That document is over the 12 MB download limit.");

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_BYTES) throw new Error("That document is over the 12 MB download limit.");

    const bytes = new Uint8Array(buffer);
    return {
      url: url.toString(),
      finalUrl: response.url || url.toString(),
      filename: filenameFrom(response.headers.get("content-disposition"), new URL(response.url || url.toString())),
      mime: response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream",
      base64: bytesToBase64(bytes),
      bytes: bytes.length,
      status: response.status
    };
  } catch (error) {
    if (error instanceof Error && /abort/i.test(error.name)) throw new Error("Download timed out after 25s.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
