import type { Schedule } from "../shared/types";

/**
 * A tiny 5-field cron engine.
 *
 * Field order is the classic one: minute hour day-of-month month day-of-week.
 * Day-of-week accepts 0 or 7 for Sunday.
 *
 * Timezone handling: `Intl.DateTimeFormat` only converts an instant to a zone's
 * wall clock, never the other way around. So `nextCronRun` walks calendar days
 * (at most ~400) in the requested zone, converts each matching day's minute
 * slots back to UTC using that day's offset, and keeps the first instant that
 * is strictly after `fromMs`. Around DST transitions a run may land up to one
 * hour off, twice a year. That is acceptable for browser automation.
 *
 * This module is pure: no chrome APIs, no DOM. It is unit-testable as-is.
 */

export type CronFields = {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  weekdays: number[];
};

type FieldSpec = { name: string; min: number; max: number };

const FIELD_SPECS: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 }
];

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const MAX_DAYS = 400;

function fail(expr: string, detail: string): never {
  throw new Error(`Invalid cron expression "${expr}": ${detail}`);
}

function toNumber(expr: string, spec: FieldSpec, raw: string): number {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) fail(expr, `"${text}" is not a number in the ${spec.name} field.`);
  const value = Number(text);
  if (value < spec.min || value > spec.max) {
    fail(expr, `${spec.name} ${value} is out of range (${spec.min}-${spec.max}).`);
  }
  return value;
}

function parseField(expr: string, raw: string, spec: FieldSpec): number[] {
  const values = new Set<number>();
  const pieces = raw.split(",");

  for (const piece of pieces) {
    const text = piece.trim();
    if (!text) fail(expr, `empty entry in the ${spec.name} field.`);

    const slash = text.split("/");
    if (slash.length > 2) fail(expr, `"${text}" has more than one step in the ${spec.name} field.`);

    const rangeText = slash[0] ?? "";
    const stepText = slash[1];

    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        fail(expr, `step "${stepText}" in the ${spec.name} field must be a positive number.`);
      }
      step = Number(stepText);
    }

    let start: number;
    let end: number;

    if (rangeText === "*") {
      start = spec.min;
      end = spec.max;
    } else if (rangeText.includes("-")) {
      const bounds = rangeText.split("-");
      if (bounds.length !== 2) fail(expr, `"${rangeText}" is not a valid range in the ${spec.name} field.`);
      start = toNumber(expr, spec, bounds[0] ?? "");
      end = toNumber(expr, spec, bounds[1] ?? "");
      if (start > end) {
        fail(expr, `range "${rangeText}" in the ${spec.name} field runs backwards.`);
      }
    } else {
      start = toNumber(expr, spec, rangeText);
      // "5/15" means "starting at 5, every 15 up to the end of the field".
      end = stepText !== undefined ? spec.max : start;
    }

    for (let value = start; value <= end; value += step) values.add(value);
  }

  if (values.size === 0) fail(expr, `the ${spec.name} field matches nothing.`);
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expr: string): CronFields {
  const text = (expr ?? "").trim();
  if (!text) throw new Error("Invalid cron expression: it is empty.");

  const parts = text.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Invalid cron expression "${text}": expected 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}.`
    );
  }

  const [minuteText = "", hourText = "", dayText = "", monthText = "", weekdayText = ""] = parts;

  const minutes = parseField(text, minuteText, FIELD_SPECS[0]!);
  const hours = parseField(text, hourText, FIELD_SPECS[1]!);
  const days = parseField(text, dayText, FIELD_SPECS[2]!);
  const months = parseField(text, monthText, FIELD_SPECS[3]!);
  const rawWeekdays = parseField(text, weekdayText, FIELD_SPECS[4]!);

  // 7 is an alias for Sunday, so fold it into 0 and de-duplicate.
  const weekdays = [...new Set(rawWeekdays.map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b);

  return { minutes, hours, days, months, weekdays };
}

/* ------------------------------------------------------------------ */
/* Timezone helpers                                                    */
/* ------------------------------------------------------------------ */

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  formatters.set(timeZone, created);
  return created;
}

function zoneOf(timezone: string): string {
  const zone = (timezone ?? "").trim() || "UTC";
  try {
    formatterFor(zone);
  } catch {
    throw new Error(`Unknown timezone "${timezone}". Use an IANA name such as "Europe/London" or "America/New_York".`);
  }
  return zone;
}

function localParts(utcMs: number, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/** Offset of the zone at a given instant, in milliseconds east of UTC. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const floored = Math.floor(utcMs / 1000) * 1000;
  const parts = localParts(floored, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - floored;
}

/** Converts a wall-clock time in a zone to an instant. Approximate inside DST gaps. */
function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const first = zoneOffsetMs(guess, timeZone);
  let candidate = guess - first;
  const second = zoneOffsetMs(candidate, timeZone);
  if (second !== first) candidate = guess - second;
  return candidate;
}

/* ------------------------------------------------------------------ */
/* Next run                                                            */
/* ------------------------------------------------------------------ */

export function nextCronRun(expr: string, fromMs: number, timezone: string): number | null {
  const fields = parseCron(expr);
  const zone = zoneOf(timezone);

  const start = localParts(fromMs, zone);
  const startDay = Date.UTC(start.year, start.month - 1, start.day);

  const domRestricted = fields.days.length < 31;
  const dowRestricted = fields.weekdays.length < 7;

  for (let offset = 0; offset <= MAX_DAYS; offset += 1) {
    const day = new Date(startDay + offset * 86_400_000);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();

    if (!fields.months.includes(month)) continue;

    const domMatch = fields.days.includes(date);
    const dowMatch = fields.weekdays.includes(day.getUTCDay());
    // Classic cron: when both day fields are restricted, either one may match.
    const dayMatch = domRestricted && dowRestricted ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayMatch) continue;

    for (const hour of fields.hours) {
      for (const minute of fields.minutes) {
        const at = zonedToUtc(year, month, date, hour, minute, zone);
        if (at > fromMs) return at;
      }
    }
  }

  return null;
}

/** Next instant for any schedule kind, or null when it will never run again. */
export function nextRunFor(schedule: Schedule, fromMs: number, timezone: string): number | null {
  switch (schedule.kind) {
    case "once":
      return schedule.at > fromMs ? schedule.at : null;
    case "interval":
      return fromMs + Math.max(schedule.everyMs, 1000);
    case "cron":
      return nextCronRun(schedule.expr, fromMs, timezone);
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* Human text                                                          */
/* ------------------------------------------------------------------ */

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocal(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function humanDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds % 86_400 === 0) return plural(seconds / 86_400, "day");
  if (seconds % 3_600 === 0) return plural(seconds / 3_600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

function listValues(values: number[], limit = 6): string {
  if (values.length <= limit) return values.join(", ");
  return `${values.slice(0, limit).join(", ")}…`;
}

function describeCron(expr: string): string {
  let fields: CronFields;
  try {
    fields = parseCron(expr);
  } catch {
    return `Cron "${expr}"`;
  }

  const everyDay = fields.days.length === 31;
  const everyMonth = fields.months.length === 12;
  const everyWeekday = fields.weekdays.length === 7;
  const everyHour = fields.hours.length === 24;

  if (everyDay && everyMonth && everyWeekday && everyHour) {
    if (fields.minutes.length === 60) return "Every minute";
    if (fields.minutes.length === 1) {
      const minute = fields.minutes[0] ?? 0;
      return minute === 0 ? "Every hour, on the hour" : `Every hour at minute ${minute}`;
    }

    const step = fields.minutes[1]! - fields.minutes[0]!;
    const evenlySpaced = fields.minutes[0] === 0 && step > 0 && fields.minutes.every((value, index) => value === index * step);
    if (evenlySpaced && 60 % step === 0) return `Every ${step} minutes`;

    return `Every hour at minutes ${listValues(fields.minutes)}`;
  }

  if (everyDay && everyMonth && everyWeekday && fields.minutes.length === 1 && fields.hours.length > 1) {
    const hourStep = fields.hours[1]! - fields.hours[0]!;
    const evenHours = fields.hours[0] === 0 && hourStep > 0 && fields.hours.every((value, index) => value === index * hourStep);
    if (evenHours && 24 % hourStep === 0) {
      return `Every ${hourStep} hours at minute ${fields.minutes[0] ?? 0}`;
    }
  }

  if (fields.minutes.length === 1 && fields.hours.length === 1) {
    const hour = pad(fields.hours[0] ?? 0);
    const minute = pad(fields.minutes[0] ?? 0);

    if (everyDay && everyMonth && everyWeekday) return `Daily at ${hour}:${minute}`;

    if (everyDay && everyMonth && !everyWeekday) {
      const names = fields.weekdays.map((value) => WEEKDAY_NAMES[value] ?? String(value));
      return `Every ${names.join(", ")} at ${hour}:${minute}`;
    }

    if (everyMonth && everyWeekday && !everyDay) {
      return `Monthly on day ${listValues(fields.days)} at ${hour}:${minute}`;
    }

    return `Cron "${expr}" (${hour}:${minute})`;
  }

  return `Cron "${expr}"`;
}

export function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case "once":
      return `Once at ${formatLocal(schedule.at)}`;
    case "interval":
      return `Every ${humanDuration(schedule.everyMs)}`;
    case "cron":
      return describeCron(schedule.expr);
    default:
      return "Unknown schedule";
  }
}
