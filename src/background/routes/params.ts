// Shared parameter helpers for service-worker routes.

import { getTab } from "../tabs";

export type RouteHandler = (params: Record<string, unknown>) => Promise<unknown>;

export function num(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

export function reqNum(params: Record<string, unknown>, key: string): number {
  const value = num(params, key);
  if (value === undefined) throw new Error(`"${key}" must be a number (received ${JSON.stringify(params[key] ?? null)}).`);
  return value;
}

export function str(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

export function reqStr(params: Record<string, unknown>, key: string): string {
  const value = str(params, key);
  if (value === undefined || value.trim() === "") {
    throw new Error(`"${key}" is required and must be a non-empty string.`);
  }
  return value;
}

export function bool(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  return typeof value === "boolean" ? value : undefined;
}

export function strList(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

export function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}

export function requireTabId(params: Record<string, unknown>): number {
  const tabId = num(params, "tabId");
  if (tabId === undefined) {
    throw new Error('"tabId" is required here — the debugger cannot guess a tab. Call tab_list to find the id.');
  }
  return tabId;
}

/** Resolve a tab id (explicit or active) and confirm it still exists. */
export async function tabIdOf(params: Record<string, unknown>): Promise<number> {
  const tab = await getTab(num(params, "tabId"));
  if (typeof tab.id !== "number") throw new Error("That tab has no id — it may be a devtools or popup target.");
  return tab.id;
}

export function absoluteUrl(raw: string, key = "url"): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`"${key}" must be an absolute URL such as https://example.com/page (received "${raw}").`);
  }
  return parsed.toString();
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function short(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
