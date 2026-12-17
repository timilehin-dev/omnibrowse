import { db } from "../lib/db";
import { redactClip } from "../lib/redact";

/**
 * A bounded, append-only action history. It lives in `kv` so it needs no
 * schema migration, and every value is redacted before it is stored: an audit
 * trail must never become a second copy of the user's API key.
 */

export type AuditEntry = {
  id: string;
  at: number;
  kind: "tool" | "run" | "policy" | "trigger";
  name: string;
  detail: string;
  ok: boolean;
  runId?: string;
  chatId?: string;
};

const KEY = "audit:log";
const MAX_ENTRIES = 500;

function id(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readLog(): Promise<AuditEntry[]> {
  const row = await db.get<{ key: string; value: AuditEntry[] }>("kv", KEY);
  return Array.isArray(row?.value) ? row.value : [];
}

export async function recordAudit(input: Omit<AuditEntry, "id" | "at" | "detail"> & { detail: string }): Promise<void> {
  const entry: AuditEntry = {
    ...input,
    id: id(),
    at: Date.now(),
    name: redactClip(input.name, 80),
    detail: redactClip(input.detail, 240)
  };
  const log = await readLog();
  log.push(entry);
  const kept = log.length > MAX_ENTRIES ? log.slice(log.length - MAX_ENTRIES) : log;
  await db.put("kv", { key: KEY, value: kept });
}

export async function searchAudit(query: string, limit = 20): Promise<AuditEntry[]> {
  const needle = query.trim().toLowerCase();
  const log = await readLog();
  const hits = needle
    ? log.filter((entry) => `${entry.name} ${entry.detail} ${entry.kind}`.toLowerCase().includes(needle))
    : log;
  return hits.slice(-Math.max(1, Math.min(limit, 100))).reverse();
}

export async function clearAudit(): Promise<number> {
  const log = await readLog();
  await db.delete("kv", KEY);
  return log.length;
}
