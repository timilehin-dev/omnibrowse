// Create and list schedule tools.

import type { Chat, Job, Schedule } from "../../../shared/types";
import { chatStore, db } from "../../../lib/db";
import { busEvent, publish } from "../../../shared/bus";
import type { ToolDefinition } from "../../defs";
import { describeSchedule } from "../../../lib/cron";
import { MIN_INTERVAL_MS, defaultTimezone, describeNext, formatInZone, jobLine, parseWhen, pastOnce, relativeTo, validTimezone } from "./helpers";

export const SCHEDULE_CREATE_TOOLS: ToolDefinition[] = [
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
];
