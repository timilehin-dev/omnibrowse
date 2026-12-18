// Shared helpers for the schedule tools.

import type { Job, Schedule } from "../../../shared/types";
import { db } from "../../../lib/db";
import { describeSchedule, parseCron } from "../../../lib/cron";

export const MIN_INTERVAL_MS = 30_000;

export function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function formatInZone(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export function relativeTo(now: number, at: number): string {
  const delta = at - now;
  if (delta <= 0) return "now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "in under a minute";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

export const INTERVAL_PATTERN = /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;

/** Accepts a 5-field cron expression, "every 30m"/"every 2h", or an ISO timestamp. */
export function parseWhen(when: string): Schedule {
  const text = when.trim();
  if (!text) throw new Error('"when" is empty. Pass a cron expression, "every 30m", or an ISO timestamp.');

  const interval = INTERVAL_PATTERN.exec(text);
  if (interval) {
    const amount = Number(interval[1]);
    const unit = (interval[2] ?? "m").toLowerCase().charAt(0);
    const factor = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    const everyMs = amount * factor;
    if (!Number.isFinite(everyMs) || everyMs <= 0) throw new Error(`"${text}" is not a usable interval.`);
    if (everyMs < MIN_INTERVAL_MS) {
      throw new Error("Intervals shorter than 30 seconds are not supported — Chrome's alarm API will not fire that often.");
    }
    return { kind: "interval", everyMs };
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const at = Date.parse(text);
    if (!Number.isFinite(at)) throw new Error(`"${text}" is not a valid ISO timestamp. Use something like 2026-01-05T09:30:00.`);
    return { kind: "once", at };
  }

  parseCron(text); // Throws a precise message when the expression is wrong.
  return { kind: "cron", expr: text };
}

export function describeNext(nextRunAt: number | null, timezone: string, now: number): string {
  if (nextRunAt === null) return "no future run (the expression never matches)";
  return `${formatInZone(nextRunAt, timezone)} (${relativeTo(now, nextRunAt)})`;
}

/** A one-off timestamp in the past would arm an alarm that never fires. */
export function pastOnce(schedule: Schedule, now: number): boolean {
  return schedule.kind === "once" && schedule.at <= now;
}

export async function readJob(jobId: string): Promise<Job | undefined> {
  return db.get<Job>("jobs", jobId);
}

export function jobLine(job: Job, now: number): string {
  const next = job.nextRunAt === undefined ? "not armed" : `${formatInZone(job.nextRunAt, job.timezone)} (${relativeTo(now, job.nextRunAt)})`;
  const last = job.lastRunAt === undefined ? "never run" : `last ${job.lastStatus ?? "unknown"} at ${formatInZone(job.lastRunAt, job.timezone)}`;
  return `- ${job.id} "${job.name}" — ${describeSchedule(job.schedule)} in ${job.timezone}; next ${next}; ${last}; runs ${job.runCount}, failures ${job.failureCount}`;
}
