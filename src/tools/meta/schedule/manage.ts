// Update, delete and run-now schedule tools.

import type { Job } from "../../../shared/types";
import { chatStore, db } from "../../../lib/db";
import { describeSchedule } from "../../../lib/cron";
import { busEvent, publish } from "../../../shared/bus";
import type { ToolDefinition } from "../../defs";
import { MIN_INTERVAL_MS, defaultTimezone, describeNext, formatInZone, parseWhen, pastOnce, readJob, relativeTo, validTimezone } from "./helpers";

export const SCHEDULE_MANAGE_TOOLS: ToolDefinition[] = [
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
