import { chatStore, db } from "../lib/db";
import { busRequest, publish } from "../shared/bus";
import type { Trigger } from "../shared/types";

/**
 * Event triggers live in the service worker, where webNavigation, bookmarks
 * and idle are available. Each trigger starts a normal detached agent run with
 * its own chat, so the transcript is inspectable like any other run.
 */

const KEY_PREFIX = "trigger:";
const DEFAULT_COOLDOWN_MS = 5 * 60_000;

function id(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

async function loadAll(): Promise<Trigger[]> {
  const rows = await db.all<{ key: string; value: Trigger }>("kv");
  return rows.filter((row) => row.key.startsWith(KEY_PREFIX)).map((row) => row.value);
}

export async function listTriggers(): Promise<Trigger[]> {
  return loadAll();
}

export async function saveTrigger(input: {
  name: string;
  event: Trigger["event"];
  prompt: string;
  pattern?: string;
  cooldownMs?: number;
  enabled?: boolean;
}): Promise<Trigger> {
  const trigger: Trigger = {
    id: id(),
    name: String(input.name ?? "").trim() || "Untitled trigger",
    event: input.event,
    prompt: String(input.prompt ?? "").trim(),
    pattern: String(input.pattern ?? "").trim(),
    cooldownMs: Math.max(30_000, Math.min(24 * 60 * 60_000, Number(input.cooldownMs) || DEFAULT_COOLDOWN_MS)),
    enabled: input.enabled !== false,
    createdAt: Date.now()
  };
  if (!trigger.prompt) throw new Error("prompt is required — the trigger needs an instruction to run.");
  await db.put("kv", { key: `${KEY_PREFIX}${trigger.id}`, value: trigger });
  return trigger;
}

export async function setTriggerEnabled(triggerId: string, enabled: boolean): Promise<void> {
  const row = await db.get<{ key: string; value: Trigger }>("kv", `${KEY_PREFIX}${triggerId}`);
  if (!row) return;
  row.value.enabled = enabled;
  await db.put("kv", row);
}

export async function deleteTrigger(triggerId: string): Promise<void> {
  await db.delete("kv", `${KEY_PREFIX}${triggerId}`);
}

function matches(trigger: Trigger, url: string): boolean {
  if (!trigger.pattern) return true;
  const needle = trigger.pattern.toLowerCase();
  return url.toLowerCase().includes(needle);
}

/** Start one run for a firing trigger, respecting its cooldown. */
export async function fireTrigger(trigger: Trigger, detail: string): Promise<boolean> {
  if (!trigger.enabled) return false;
  const now = Date.now();
  if (trigger.lastFiredAt && now - trigger.lastFiredAt < trigger.cooldownMs) return false;

  const chatId = id();
  const created = Date.now();
  await chatStore.save({
    id: chatId,
    title: `${trigger.name} · ${new Date(created).toLocaleString()}`,
    createdAt: created,
    updatedAt: created,
    pinned: false,
    archived: false,
    messageCount: 0,
    model: ""
  });
  trigger.lastFiredAt = now;
  await db.put("kv", { key: `${KEY_PREFIX}${trigger.id}`, value: trigger });

  const text = `${trigger.prompt}\n\nTrigger: ${trigger.event}${detail ? ` — ${detail}` : ""}`;
  await publish(busRequest({ kind: "run.start", chatId, text, source: "trigger" }));
  return true;
}

export async function onNavigation(details: chrome.webNavigation.WebNavigationFramedCallbackDetails): Promise<void> {
  if (details.frameId !== 0 || !details.url.startsWith("http")) return;
  for (const trigger of await loadAll()) {
    if (trigger.event !== "navigation" || !matches(trigger, details.url)) continue;
    await fireTrigger(trigger, details.url).catch(() => undefined);
  }
}

export async function onBookmarkCreated(_id: string, bookmark: chrome.bookmarks.BookmarkTreeNode): Promise<void> {
  if (!bookmark.url) return;
  for (const trigger of await loadAll()) {
    if (trigger.event !== "bookmark" || !matches(trigger, bookmark.url)) continue;
    await fireTrigger(trigger, `${bookmark.title || "Bookmark"} — ${bookmark.url}`).catch(() => undefined);
  }
}

export async function onIdleStateChanged(state: chrome.idle.IdleState): Promise<void> {
  if (state !== "active") return;
  for (const trigger of await loadAll()) {
    if (trigger.event !== "idle") continue;
    await fireTrigger(trigger, "Browser became active").catch(() => undefined);
  }
}
