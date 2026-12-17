/**
 * Provenance-tagged exfiltration guard.
 *
 * Page text is untrusted. We keep a bounded, normalised fingerprint ring per
 * run for excerpts returned by page-reading tools. Before a tool call, any
 * argument string that contains a page excerpt is allowed only when it stays
 * on the same host; sending it to another host or through an outbound channel
 * is blocked or escalated to approval by the agent loop.
 */

import type { Settings } from "../shared/types";

export type ProvenanceVerdict = "allow" | "ask" | "deny" | "notify";

export type ProvenanceHit = {
  sourceHost: string;
  targetHost: string;
  excerpt: string;
  tool: string;
};

type Entry = { value: string; host: string };

const MAX_ENTRIES_PER_RUN = 400;
const MAX_VALUE_LENGTH = 180;
const MIN_SEGMENT_LENGTH = 24;
const MIN_SHINGLE_LENGTH = 30;
const SHINGLE_WORDS = 7;

/** Tools whose output is page-derived and therefore gets tagged. */
export const PAGE_READ_TOOLS = new Set([
  "page_text",
  "page_snapshot",
  "page_find",
  "page_node",
  "page_attrs",
  "page_ax",
  "page_frames",
  "page_eval"
]);

/** Channels that leave the page even when their target host looks local. */
const EXFIL_CHANNELS = new Set([
  "clipboard_write",
  "download_start",
  "data_save",
  "web_search",
  "page_upload"
]);

const runs = new Map<string, Entry[]>();

export function normalizeForProvenance(text: string): string {
  return String(text ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function addEntry(entries: Entry[], value: string, host: string): void {
  const clean = value.slice(0, MAX_VALUE_LENGTH).trim();
  if (clean.length < MIN_SEGMENT_LENGTH) return;
  if (entries.some((entry) => entry.value === clean && entry.host === host)) return;
  entries.push({ value: clean, host });
  if (entries.length > MAX_ENTRIES_PER_RUN) entries.splice(0, entries.length - MAX_ENTRIES_PER_RUN);
}

/** Remember excerpts from page text for the lifetime of one run. */
export function tagPageText(runId: string, text: string, sourceHost: string): void {
  if (!runId || !text) return;
  const host = sourceHost.trim().toLowerCase();
  if (!host) return;

  const entries = runs.get(runId) ?? [];
  const rawSegments = String(text).split(/\r?\n|(?<=[.!?;])\s+/);
  for (const segment of rawSegments) {
    const normalized = normalizeForProvenance(segment);
    if (normalized.length < MIN_SEGMENT_LENGTH) continue;
    addEntry(entries, normalized, host);

    const words = normalized.split(" ");
    if (words.length >= SHINGLE_WORDS) {
      for (let index = 0; index + SHINGLE_WORDS <= words.length; index += 1) {
        const shingle = words.slice(index, index + SHINGLE_WORDS).join(" ");
        if (shingle.length >= MIN_SHINGLE_LENGTH) addEntry(entries, shingle, host);
      }
    }
  }
  runs.set(runId, entries);
}

export function clearProvenance(runId: string): void {
  runs.delete(runId);
}

export function provenanceSize(runId: string): number {
  return runs.get(runId)?.length ?? 0;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 24) return;
  if (typeof value === "string") {
    out.push(value.slice(0, 8000));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out, depth + 1);
  }
}

function candidateForms(value: string): string[] {
  const forms = [normalizeForProvenance(value)];
  if (/%[0-9a-f]{2}/i.test(value) || value.includes("+")) {
    try {
      forms.push(normalizeForProvenance(decodeURIComponent(value.replace(/\+/g, " "))));
    } catch {
      /* not valid percent-encoding */
    }
  }
  const compact = value.replace(/\s+/g, "");
  if (compact.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    try {
      const binary = atob(compact.replace(/-/g, "+").replace(/_/g, "/"));
      const decoded = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
      forms.push(normalizeForProvenance(decoded));
    } catch {
      /* not valid base64 */
    }
  }
  return forms;
}

/** Policy decision for a provenance hit. Kept pure so it can be tested. */
export function provenanceVerdict(
  hit: ProvenanceHit | null,
  settings: Pick<Settings, "autonomy" | "exfiltrationGuard">,
  unattended: boolean
): ProvenanceVerdict {
  if (!hit || settings.exfiltrationGuard === false) return "allow";
  if (!unattended) return "ask";
  return settings.autonomy === "full" ? "notify" : "deny";
}

/**
 * Check whether a tool call would move page text off its origin. Same-host
 * actions (for example typing a quoted line into the page it came from) pass;
 * outbound channels and other hosts return a hit.
 */
export function checkExfiltration(
  runId: string,
  tool: string,
  args: Record<string, unknown>,
  targetHost: string
): ProvenanceHit | null {
  const entries = runs.get(runId);
  if (!entries || entries.length === 0) return null;

  const strings: string[] = [];
  collectStrings(args, strings);
  if (strings.length === 0) return null;

  const target = targetHost.trim().toLowerCase();
  const channel = EXFIL_CHANNELS.has(tool);
  const normalizedArgs = strings
    .flatMap((value) => candidateForms(value))
    .filter((value) => value.length >= MIN_SEGMENT_LENGTH);

  for (const arg of normalizedArgs) {
    for (const entry of entries) {
      if (entry.value.length < MIN_SEGMENT_LENGTH) continue;
      if (!arg.includes(entry.value)) continue;
      if (!channel && target && entry.host && target === entry.host) continue;
      return {
        sourceHost: entry.host,
        targetHost: channel ? "outbound channel" : target || "another origin",
        excerpt: entry.value,
        tool
      };
    }
  }
  return null;
}
