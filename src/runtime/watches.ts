import { chatStore, db } from "../lib/db";
import { busRequest, publish } from "../shared/bus";
import type { Watch } from "../shared/types";

/**
 * Page watches live in the service worker, next to the other auto-start
 * surfaces (schedules, triggers). A watch observes a selector's text on a
 * matching page; when that text actually changes, a debounced observation
 * reaches the store and, subject to the watch's own cooldown and a
 * "has it really changed since the last fire" check, starts a normal detached
 * agent run carrying the diff. The content observer (content/observer.ts)
 * does the DOM work; everything testable about the decision — store, cooldown,
 * diff, fire-once — lives here, headless.
 */

const KEY_PREFIX = "watch:";
const DEFAULT_COOLDOWN_MS = 5 * 60_000;

function id(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

async function loadAll(): Promise<Watch[]> {
  const rows = await db.all<{ key: string; value: Watch }>("kv");
  return rows.filter((row) => row.key.startsWith(KEY_PREFIX)).map((row) => row.value);
}

export async function listWatches(): Promise<Watch[]> {
  return loadAll();
}

/**
 * The enabled watches that apply to a URL, with just what the content observer
 * needs to start watching: the target to observe and the baseline it should
 * compare against. Disabled watches and URL-scoped misses are left out.
 */
export async function watchesForUrl(url: string): Promise<Array<Pick<Watch, "id" | "target" | "lastSeen">>> {
  const watches = await loadAll();
  return watches
    .filter((watch) => watch.enabled && matches(watch, url))
    .map((watch) => ({ id: watch.id, target: watch.target, lastSeen: watch.lastSeen }));
}

export async function getWatch(watchId: string): Promise<Watch | undefined> {
  const row = await db.get<{ key: string; value: Watch }>("kv", `${KEY_PREFIX}${watchId}`);
  return row?.value;
}

export async function saveWatch(input: {
  name: string;
  target: string;
  prompt: string;
  pattern?: string;
  cooldownMs?: number;
  enabled?: boolean;
}): Promise<Watch> {
  const target = String(input.target ?? "").trim();
  const prompt = String(input.prompt ?? "").trim();
  if (!target) throw new Error("target is required — a CSS selector or a text pattern to watch.");
  if (!prompt) throw new Error("prompt is required — the watch needs an instruction to run.");

  const watch: Watch = {
    id: id(),
    name: String(input.name ?? "").trim() || "Untitled watch",
    target,
    prompt,
    pattern: String(input.pattern ?? "").trim(),
    cooldownMs: Math.max(30_000, Math.min(24 * 60 * 60_000, Number(input.cooldownMs) || DEFAULT_COOLDOWN_MS)),
    enabled: input.enabled !== false,
    createdAt: Date.now()
  };
  await db.put("kv", { key: `${KEY_PREFIX}${watch.id}`, value: watch });
  return watch;
}

export async function setWatchEnabled(watchId: string, enabled: boolean): Promise<void> {
  const row = await db.get<{ key: string; value: Watch }>("kv", `${KEY_PREFIX}${watchId}`);
  if (!row) return;
  row.value.enabled = enabled;
  await db.put("kv", row);
}

export async function deleteWatch(watchId: string): Promise<void> {
  await db.delete("kv", `${KEY_PREFIX}${watchId}`);
}

function matches(watch: Watch, url: string): boolean {
  if (!watch.pattern) return true;
  const needle = watch.pattern.toLowerCase();
  return url.toLowerCase().includes(needle);
}

/**
 * A compact line diff: the changed region between two snapshots, rendered as
 * "-" (removed) and "+" (added) lines. Pure and bounded, so it can be unit
 * tested and never floods a run with a huge transcript.
 */
export function diffText(before: string, after: string, maxLines = 24): string {
  const a = String(before ?? "").split("\n");
  const b = String(after ?? "").split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const lines: string[] = [];
  for (let i = start; i < endA; i += 1) lines.push(`- ${a[i]}`);
  for (let i = start; i < endB; i += 1) lines.push(`+ ${b[i]}`);
  const trimmed = lines.slice(0, maxLines);
  if (lines.length > maxLines) trimmed.push(`… ${lines.length - maxLines} more line${lines.length - maxLines === 1 ? "" : "s"}`);
  return trimmed.join("\n");
}

export type WatchDecision =
  | { action: "skip"; reason: "disabled" | "url-mismatch" | "in-cooldown" | "unchanged" | "in-flight" }
  | { action: "seed" }
  | { action: "fire"; diff: string };

/**
 * The whole "fire exactly one run per real change" guarantee, decided from
 * persisted state and a pure clock:
 *   - disabled watches and non-matching pages never fire;
 *   - a first sighting seeds the baseline without firing (a watch does not fire
 *     just because text exists on load);
 *   - text identical to the last firing is a no-op, so a re-observe of the same
 *     value after a debounce burst does not re-start a run;
 *   - within the cooldown window a change is held, not queued.
 */
export function decideWatch(
  watch: Watch,
  url: string,
  observed: string,
  now: number
): WatchDecision {
  if (!watch.enabled) return { action: "skip", reason: "disabled" };
  if (!matches(watch, url)) return { action: "skip", reason: "url-mismatch" };
  if (watch.lastFiredAt && now - watch.lastFiredAt < watch.cooldownMs) {
    return { action: "skip", reason: "in-cooldown" };
  }
  if (watch.lastSeen !== undefined) {
    if (watch.lastSeen === observed) return { action: "skip", reason: "unchanged" };
    return { action: "fire", diff: diffText(watch.lastSeen, observed) };
  }
  // No baseline yet: this is the first sighting on this page — record it, don't fire.
  return { action: "seed" };
}

/**
 * Record an observation. Seeds the baseline or, when the text genuinely
 * changed, starts one run carrying the diff and persists the new baseline and
 * fire time. Returns what happened so the caller can report or log it.
 *
 * Overlapping observations of the same watch (two frames, a mutation burst
 * racing a debounce timer, a retried RPC) are serialised through an in-flight
 * set: only the first runs the read-decide-write sequence, the rest are told
 * "in-flight" instead of both deciding to fire from the same stale row.
 */
const inFlight = new Set<string>();

export async function observe(
  watch: Watch,
  url: string,
  observed: string,
  now = Date.now()
): Promise<WatchDecision & { started: boolean }> {
  if (inFlight.has(watch.id)) return { action: "skip", reason: "in-flight", started: false };
  inFlight.add(watch.id);
  try {
    return await observeNow(watch, url, observed, now);
  } finally {
    inFlight.delete(watch.id);
  }
}

async function observeNow(
  watch: Watch,
  url: string,
  observed: string,
  now: number
): Promise<WatchDecision & { started: boolean }> {
  const decision = decideWatch(watch, url, observed, now);

  if (decision.action === "skip") return { ...decision, started: false };

  if (decision.action === "seed") {
    const row = await db.get<{ key: string; value: Watch }>("kv", `${KEY_PREFIX}${watch.id}`);
    if (row) {
      row.value.lastSeen = observed;
      await db.put("kv", row);
    }
    return { ...decision, started: false };
  }

  // action === "fire"
  const chatId = id();
  const created = now;
  await chatStore.save({
    id: chatId,
    title: `${watch.name} · ${new Date(created).toLocaleString()}`,
    createdAt: created,
    updatedAt: created,
    pinned: false,
    archived: false,
    messageCount: 0,
    model: ""
  });

  const row = await db.get<{ key: string; value: Watch }>("kv", `${KEY_PREFIX}${watch.id}`);
  if (row) {
    row.value.lastFiredAt = now;
    row.value.lastSeen = observed;
    await db.put("kv", row);
  }

  const diff = decision.diff || "(changed)";
  const text = `${watch.prompt}\n\nWatch "${watch.name}" on ${url} — the watched text changed:\n${diff}`;
  await publish(busRequest({ kind: "run.start", chatId, text, source: "watch" }));
  return { ...decision, started: true };
}
