import type { Job, RunStatus } from "../shared/types";
import { db } from "../lib/db";
import { nextRunFor } from "../lib/cron";
import { busEvent, busRequest, publish } from "../shared/bus";

/**
 * The scheduler lives in the service worker, because that is the only context
 * allowed to touch chrome.alarms and chrome.offscreen. It never runs an agent
 * itself: it wakes the offscreen host with a `run.start` bus request and lets
 * the host own the loop.
 */

export const JOB_ALARM_PREFIX = "omnibrowse-job:";

/** A missed run inside this window is still "fresh enough" to be worth doing. */
const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A job that came due within the last minute is treated as "run it now". This
 * is how schedule_run_now asks the service worker to fire a job immediately:
 * the tool stamps nextRunAt just in the past and calls job.rearm.
 */
const IMMEDIATE_WINDOW_MS = 60_000;

function alarmName(jobId: string): string {
  return JOB_ALARM_PREFIX + jobId;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Ensures the offscreen host exists. Returns true when it had to be created. */
async function ensureHost(): Promise<boolean> {
  const existing = await chrome.offscreen.hasDocument();
  if (existing) return false;
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: "Runs scheduled agent jobs while the side panel is closed."
    });
  } catch (error) {
    // A concurrent createDocument can race us; only rethrow real failures.
    if (!(await chrome.offscreen.hasDocument())) throw error;
    return false;
  }
  return true;
}

/**
 * Wakes the host and hands it a run request. A freshly created offscreen
 * document needs a moment to register its bus listener, otherwise the first
 * message would be dropped silently.
 */
async function wakeHost(job: Job): Promise<void> {
  const created = await ensureHost();
  if (created) await delay(300);
  await publish(
    busRequest({
      kind: "run.start",
      chatId: job.chatId,
      text: job.prompt,
      source: "schedule",
      jobId: job.id
    })
  );
}

async function loadJob(jobId: string): Promise<Job | undefined> {
  return db.get<Job>("jobs", jobId);
}

async function publishJob(jobId: string): Promise<void> {
  const job = await loadJob(jobId);
  if (job) await publish(busEvent({ type: "job", job }));
}

/** Computes nextRunAt, stores the job, and arms its alarm. Service-worker only. */
export async function armJob(jobId: string): Promise<{ nextRunAt: number | null }> {
  try {
    const job = await loadJob(jobId);
    if (!job) {
      await chrome.alarms.clear(alarmName(jobId));
      return { nextRunAt: null };
    }

    const now = Date.now();

    if (!job.enabled) {
      job.nextRunAt = undefined;
      await db.put("jobs", job);
      await chrome.alarms.clear(alarmName(jobId));
      return { nextRunAt: null };
    }

    const next = nextRunFor(job.schedule, now, job.timezone);
    job.nextRunAt = next ?? undefined;
    job.updatedAt = now;
    await db.put("jobs", job);

    if (next === null) {
      await chrome.alarms.clear(alarmName(jobId));
      return { nextRunAt: null };
    }

    // create() replaces an existing alarm of the same name.
    await chrome.alarms.create(alarmName(jobId), { when: next });
    return { nextRunAt: next };
  } catch (error) {
    console.warn("[scheduler] armJob failed", jobId, error);
    return { nextRunAt: null };
  }
}

/** Clears a job's alarm. Service-worker only. */
export async function disarmJob(jobId: string): Promise<void> {
  try {
    await chrome.alarms.clear(alarmName(jobId));
  } catch (error) {
    console.warn("[scheduler] disarmJob failed", jobId, error);
  }
}

/**
 * Fired by chrome.alarms. Updates bookkeeping, wakes the host with a run
 * request, then re-arms for the following occurrence.
 */
export async function handleAlarm(alarm: chrome.alarms.Alarm): Promise<void> {
  try {
    if (!alarm.name.startsWith(JOB_ALARM_PREFIX)) return;

    const jobId = alarm.name.slice(JOB_ALARM_PREFIX.length);
    const job = await loadJob(jobId);

    if (!job || !job.enabled) {
      await chrome.alarms.clear(alarm.name);
      return;
    }

    const now = Date.now();
    job.lastRunAt = now;
    job.runCount += 1;
    job.updatedAt = now;
    await db.put("jobs", job);

    await wakeHost(job);

    await armJob(jobId);
    await publishJob(jobId);
  } catch (error) {
    console.warn("[scheduler] handleAlarm failed", alarm.name, error);
  }
}

/** Starts a job immediately, without waiting for its next scheduled time. */
export async function runJobNow(jobId: string): Promise<void> {
  try {
    const job = await loadJob(jobId);
    if (!job) return;

    const now = Date.now();
    job.lastRunAt = now;
    job.runCount += 1;
    job.updatedAt = now;
    await db.put("jobs", job);

    await wakeHost(job);

    await armJob(jobId);
    await publishJob(jobId);
  } catch (error) {
    console.warn("[scheduler] runJobNow failed", jobId, error);
  }
}

/** Stops a failing schedule from retrying forever. */
const FAILURE_LIMIT = 3;

export async function recordResult(jobId: string, status: RunStatus): Promise<void> {
  const job = await loadJob(jobId);
  if (!job) return;

  job.lastStatus = status;
  job.updatedAt = Date.now();
  if (status === "error" || status === "budget") job.failureCount += 1;
  else job.failureCount = 0;

  let paused = false;
  if (job.enabled && job.failureCount >= FAILURE_LIMIT) {
    job.enabled = false;
    paused = true;
  }
  await db.put("jobs", job);
  await publishJob(jobId);

  if (paused) {
    await disarmJob(jobId);
    try {
      await chrome.notifications.create({
        type: "basic",
        iconUrl: "icon-128.png",
        title: "OmniBrowse schedule paused",
        message: `"${job.name}" failed ${job.failureCount} times in a row and was paused. Re-enable it from the Jobs view.`
      });
    } catch {
      /* notifications are unavailable in some contexts */
    }
  }
}

/** Re-arms every enabled job and applies the catch-up policy. */
export async function rearmAll(): Promise<void> {
  try {
    const jobs = await db.all<Job>("jobs");
    const now = Date.now();

    for (const job of jobs) {
      try {
        if (!job.enabled) {
          await chrome.alarms.clear(alarmName(job.id));
          continue;
        }

        const due = job.nextRunAt;
        const lateBy = due === undefined ? -1 : now - due;
        const missed = lateBy >= 0 && lateBy <= CATCH_UP_WINDOW_MS;
        const immediate = lateBy >= 0 && lateBy <= IMMEDIATE_WINDOW_MS;

        if (missed && (job.catchUp === "once" || immediate)) {
          await runJobNow(job.id);
          continue;
        }

        await armJob(job.id);
        await publishJob(job.id);
      } catch (error) {
        console.warn("[scheduler] rearmAll skipped a job", job.id, error);
      }
    }
  } catch (error) {
    console.warn("[scheduler] rearmAll failed", error);
  }
}

export type { Job };
