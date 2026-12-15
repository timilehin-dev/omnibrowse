import type { ToolDefinition } from "../defs";
import type { Chat, Job, Schedule } from "../../shared/types";
import { chatStore, db } from "../../lib/db";
import { describeSchedule, parseCron } from "../../lib/cron";
import { busEvent, publish } from "../../shared/bus";

/**
 * Scheduling tools. They write Job rows, then ask the service worker (which
 * owns chrome.alarms) to arm the alarm through RPC. Everything the model needs
 * to reason about — the next run in wall-clock time — is echoed back.
 */

const MIN_INTERVAL_MS = 30_000;

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function formatInZone(ms: number, timeZone: string): string {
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

function relativeTo(now: number, at: number): string {
  const delta = at - now;
  if (delta <= 0) return "now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "in under a minute";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} days`;
}

const INTERVAL_PATTERN = /^every\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i;

/** Accepts a 5-field cron expression, "every 30m"/"every 2h", or an ISO timestamp. */
function parseWhen(when: string): Schedule {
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

function describeNext(nextRunAt: number | null, timezone: string, now: number): string {
  if (nextRunAt === null) return "no future run (the expression never matches)";
  return `${formatInZone(nextRunAt, timezone)} (${relativeTo(now, nextRunAt)})`;
}

/** A one-off timestamp in the past would arm an alarm that never fires. */
function pastOnce(schedule: Schedule, now: number): boolean {
  return schedule.kind === "once" && schedule.at <= now;
}

async function readJob(jobId: string): Promise<Job | undefined> {
  return db.get<Job>("jobs", jobId);
}

function jobLine(job: Job, now: number): string {
  const next = job.nextRunAt === undefined ? "not armed" : `${formatInZone(job.nextRunAt, job.timezone)} (${relativeTo(now, job.nextRunAt)})`;
  const last = job.lastRunAt === undefined ? "never run" : `last ${job.lastStatus ?? "unknown"} at ${formatInZone(job.lastRunAt, job.timezone)}`;
  return `- ${job.id} "${job.name}" — ${describeSchedule(job.schedule)} in ${job.timezone}; next ${next}; ${last}; runs ${job.runCount}, failures ${job.failureCount}`;
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "schedule_create",
    group: "schedule",
    description:
      "Create a recurring or one-shot run that fires without the user present — a morning briefing, a price check every 2 hours, a reminder. The job keeps its own chat so its transcripts stay inspectable. Use schedule_list to confirm what exists before creating a near-duplicate.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label shown in the Jobs view, e.g. \"Morning inbox summary\"." },
        prompt: {
          type: "string",
          description: "The instruction the agent runs each time, written as if the user typed it. Be specific about the outcome."
        },
        when: {
          type: "string",
          description:
            "5-field cron (\"0 9 * * 1-5\"), an interval (\"every 30m\", \"every 2h\", \"every 1d\"), or an ISO timestamp for a one-off (\"2026-01-05T09:30:00\")."
        },
        timezone: {
          type: "string",
          description: "IANA zone for cron expressions, e.g. Europe/London. Defaults to the browser's zone."
        },
        catchUp: {
          type: "string",
          enum: ["skip", "once"],
          description: "What to do with a run missed while the browser was closed: skip it, or run once on startup (within 24h). Default skip."
        }
      },
      required: ["name", "prompt", "when"]
    },
    handler: async (args, ctx) => {
      const name = String(args.name ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      const when = String(args.when ?? "").trim();

      if (!name) return { ok: false, summary: "missing name", error: "name is required" };
      if (!prompt) {
        return {
          ok: false,
          summary: "missing prompt",
          error: "prompt is required",
          content: "A schedule needs a prompt — the instruction the agent runs each time. Describe the outcome you want."
        };
      }

      let schedule: Schedule;
      try {
        schedule = parseWhen(when);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          summary: "bad schedule",
          error: message,
          content: `Could not read "when" (${message}). Pass a 5-field cron expression, "every 30m", or an ISO timestamp.`
        };
      }

      const timezone = typeof args.timezone === "string" && args.timezone.trim() ? args.timezone.trim() : defaultTimezone();
      if (!validTimezone(timezone)) {
        return {
          ok: false,
          summary: "bad timezone",
          error: `unknown timezone ${timezone}`,
          content: `"${timezone}" is not an IANA timezone. Use a name like "Europe/London" or "America/New_York".`
        };
      }

      if (pastOnce(schedule, Date.now())) {
        return {
          ok: false,
          summary: "time is in the past",
          error: "past timestamp",
          content: `"${when}" is in the past, so the job would never fire. Give a future timestamp, or use a cron expression or interval.`
        };
      }

      const catchUp: Job["catchUp"] = args.catchUp === "once" ? "once" : "skip";
      const now = Date.now();
      const chat: Chat = {
        id: crypto.randomUUID(),
        title: name,
        createdAt: now,
        updatedAt: now,
        pinned: false,
        archived: false,
        messageCount: 0,
        model: ctx.settings.model
      };
      await chatStore.save(chat);

      const job: Job = {
        id: crypto.randomUUID(),
        name,
        prompt,
        schedule,
        timezone,
        enabled: true,
        catchUp,
        chatId: chat.id,
        createdAt: now,
        updatedAt: now,
        runCount: 0,
        failureCount: 0
      };
      await db.put("jobs", job);

      let nextRunAt: number | null = null;
      let armError = "";
      try {
        const armed = await ctx.rpc<{ nextRunAt: number | null }>("job.arm", { jobId: job.id });
        nextRunAt = armed?.nextRunAt ?? null;
      } catch (error) {
        armError = error instanceof Error ? error.message : String(error);
      }

      await publish(busEvent({ type: "chat", chatId: chat.id }));

      const whenText = describeSchedule(schedule);
      const nextText = describeNext(nextRunAt, timezone, now);
      const lines = [
        `Created "${name}" (job ${job.id}) — ${whenText} in ${timezone}.`,
        `Next run: ${nextText}.`,
        `Each run writes to its own chat ${chat.id}.`,
        catchUp === "once" ? "Missed runs while the browser was closed will fire once on startup (within 24h)." : "Missed runs are skipped.",
        armError ? `Warning: the alarm could not be armed (${armError}). Call schedule_update or job.rearm to retry.` : "",
        nextRunAt === null && !armError ? "Warning: this expression has no future occurrence — check the cron fields." : ""
      ].filter(Boolean);

      return {
        ok: true,
        summary: `scheduled "${name}"`,
        content: lines.join(" "),
        data: { jobId: job.id, chatId: chat.id, nextRunAt, schedule: whenText, timezone, catchUp }
      };
    }
  },

  {
    name: "schedule_list",
    group: "schedule",
    description:
      "List the schedules that exist, when each fires next, and how the last run ended. Check this before creating a job so you do not duplicate one, and after a run to see whether it failed.",
    effects: "write",
    approval: "never",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      const jobs = (await db.all<Job>("jobs")).sort(
        (a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER)
      );
      const enabled = jobs.filter((job) => job.enabled);
      const now = Date.now();

      if (jobs.length === 0) {
        return {
          ok: true,
          summary: "no schedules",
          content: "No schedules exist yet. Use schedule_create to add one.",
          data: { jobs: [] }
        };
      }

      if (enabled.length === 0) {
        return {
          ok: true,
          summary: "no enabled schedules",
          content: `All ${jobs.length} schedule(s) are paused. Use schedule_update with enabled true to resume one.`,
          data: { jobs }
        };
      }

      const lines = enabled.map((job) => jobLine(job, now));
      const paused = jobs.length - enabled.length;
      const suffix = paused > 0 ? `\n(${paused} paused schedule(s) not shown.)` : "";
      return {
        ok: true,
        summary: `${enabled.length} enabled`,
        content: `Enabled schedules:\n${lines.join("\n")}${suffix}`,
        data: { jobs: enabled }
      };
    }
  },

  {
    name: "schedule_update",
    group: "schedule",
    description:
      "Pause, resume, or retime an existing schedule. Use it instead of delete-and-recreate so the job keeps its chat history and counters. Always pass the job id from schedule_list.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Job id from schedule_list." },
        enabled: { type: "boolean", description: "false pauses the job and clears its alarm; true resumes it." },
        prompt: { type: "string", description: "Replacement instruction for future runs." },
        when: { type: "string", description: "New cron expression, interval (\"every 2h\"), or ISO timestamp." },
        timezone: { type: "string", description: "New IANA zone for the schedule." },
        catchUp: { type: "string", enum: ["skip", "once"], description: "Change the missed-run policy." }
      },
      required: ["id"]
    },
    handler: async (args, ctx) => {
      const jobId = String(args.id ?? "").trim();
      const job = await readJob(jobId);
      if (!job) {
        return {
          ok: false,
          summary: "unknown job",
          error: `no job ${jobId}`,
          content: `There is no job with id "${jobId}". Call schedule_list to get the real id.`
        };
      }

      const changes: string[] = [];

      if (typeof args.enabled === "boolean" && args.enabled !== job.enabled) {
        job.enabled = args.enabled;
        changes.push(args.enabled ? "resumed" : "paused");
      }

      if (typeof args.prompt === "string" && args.prompt.trim() && args.prompt.trim() !== job.prompt) {
        job.prompt = args.prompt.trim();
        changes.push("prompt updated");
      }

      if (typeof args.when === "string" && args.when.trim()) {
        try {
          const parsed = parseWhen(args.when);
          if (pastOnce(parsed, Date.now())) {
            return {
              ok: false,
              summary: "time is in the past",
              error: "past timestamp",
              content: `"${args.when}" is in the past, so the job would never fire. Nothing was changed.`
            };
          }
          job.schedule = parsed;
          changes.push(`schedule now ${describeSchedule(job.schedule)}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            summary: "bad schedule",
            error: message,
            content: `Could not read "when" (${message}). Nothing was changed. Pass a cron expression, "every 30m", or an ISO timestamp.`
          };
        }
      }

      if (typeof args.timezone === "string" && args.timezone.trim()) {
        const timezone = args.timezone.trim();
        if (!validTimezone(timezone)) {
          return {
            ok: false,
            summary: "bad timezone",
            error: `unknown timezone ${timezone}`,
            content: `"${timezone}" is not an IANA timezone. Nothing was changed.`
          };
        }
        job.timezone = timezone;
        changes.push(`timezone now ${timezone}`);
      }

      if (args.catchUp === "once" || args.catchUp === "skip") {
        job.catchUp = args.catchUp;
        changes.push(`catch-up ${args.catchUp}`);
      }

      if (changes.length === 0) {
        return {
          ok: true,
          summary: "no changes",
          content: `Job "${job.name}" is unchanged. Pass enabled, prompt, when, timezone, or catchUp to modify it.`,
          data: { job }
        };
      }

      job.updatedAt = Date.now();
      await db.put("jobs", job);

      let nextRunAt: number | null = null;
      try {
        const armed = await ctx.rpc<{ nextRunAt: number | null }>("job.arm", { jobId: job.id });
        nextRunAt = armed?.nextRunAt ?? null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: true,
          summary: `updated "${job.name}"`,
          content: `Saved (${changes.join(", ")}), but the alarm could not be armed: ${message}. Call job.rearm later.`,
          data: { job }
        };
      }

      const now = Date.now();
      const nextText = job.enabled ? describeNext(nextRunAt, job.timezone, now) : "paused";
      return {
        ok: true,
        summary: `updated "${job.name}"`,
        content: `Updated "${job.name}": ${changes.join(", ")}. Next run: ${nextText}.`,
        data: { job, nextRunAt }
      };
    }
  },

  {
    name: "schedule_delete",
    group: "schedule",
    description:
      "Remove a schedule permanently, along with its alarm and its dedicated chat. Only do this when the user asked for it or the job is clearly obsolete — pausing with schedule_update is reversible.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Job id from schedule_list." } },
      required: ["id"]
    },
    handler: async (args, ctx) => {
      const jobId = String(args.id ?? "").trim();
      const job = await readJob(jobId);
      if (!job) {
        return {
          ok: false,
          summary: "unknown job",
          error: `no job ${jobId}`,
          content: `There is no job with id "${jobId}". Call schedule_list to get the real id.`
        };
      }

      try {
        await ctx.rpc("job.disarm", { jobId: job.id });
      } catch (error) {
        console.warn("[schedule] disarm failed", job.id, error);
      }

      await db.delete("jobs", job.id);

      try {
        await chatStore.remove(job.chatId);
      } catch (error) {
        console.warn("[schedule] chat cleanup failed", job.chatId, error);
      }

      await publish(busEvent({ type: "chat", chatId: job.chatId }));

      return {
        ok: true,
        summary: `deleted "${job.name}"`,
        content: `Deleted schedule "${job.name}" (${job.id}), its alarm, and its chat. It will not run again.`,
        data: { jobId: job.id, chatId: job.chatId }
      };
    }
  },

  {
    name: "schedule_run_now",
    group: "schedule",
    description:
      "Fire a schedule immediately without changing when it next runs. Use it after creating a job to prove it works, or when the user asks to run a saved job right now.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Job id from schedule_list." } },
      required: ["id"]
    },
    handler: async (args, ctx) => {
      const jobId = String(args.id ?? "").trim();
      const job = await readJob(jobId);
      if (!job) {
        return {
          ok: false,
          summary: "unknown job",
          error: `no job ${jobId}`,
          content: `There is no job with id "${jobId}". Call schedule_list to get the real id.`
        };
      }
      if (!job.enabled) {
        return {
          ok: false,
          summary: "job paused",
          error: "job disabled",
          content: `"${job.name}" is paused. Resume it with schedule_update (enabled true) before running it.`
        };
      }

      // Stamp the job as due so rearmAll's catch-up path starts it immediately.
      job.nextRunAt = Date.now() - 1000;
      job.updatedAt = Date.now();
      await db.put("jobs", job);

      try {
        await ctx.rpc("job.rearm");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          summary: "could not trigger",
          error: message,
          content: `The job was marked due but the service worker could not be reached (${message}). Try again in a moment.`
        };
      }

      return {
        ok: true,
        summary: `queued "${job.name}"`,
        content: `"${job.name}" has been triggered and starts within a few seconds in chat ${job.chatId}. This call returns immediately — check schedule_list for lastStatus once it finishes.`,
        data: { jobId: job.id, chatId: job.chatId }
      };
    }
  }
];
