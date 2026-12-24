import type { Job, RunStatus, Schedule, Task, TaskStatus } from "../../shared/types";
import { FlatList } from "../components/flatList";
import { actions, notice, type State } from "../store";
import { h } from "../dom";

const RUN_STATUS: Record<RunStatus, string> = {
  running: "running",
  done: "succeeded",
  error: "failed",
  cancelled: "cancelled",
  budget: "stopped at budget",
  "over-budget": "stopped at spend cap",
  drift: "stopped — goal drift"
};

const TASK_STATUS: Record<TaskStatus, string> = {
  queued: "queued",
  running: "running",
  done: "done",
  error: "failed",
  cancelled: "cancelled"
};

const DOT: Record<string, string> = {
  running: "running",
  done: "ok",
  error: "error",
  cancelled: "",
  budget: "denied",
  "over-budget": "denied",
  drift: "denied"
};

function formatWhen(timestamp: number | undefined): string {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function humanInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "unknown interval";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function humanSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case "once":
      return `Once on ${formatWhen(schedule.at)}`;
    case "interval":
      return `Every ${humanInterval(schedule.everyMs)}`;
    case "cron":
      return `Cron ${schedule.expr}`;
    default:
      return "Unknown schedule";
  }
}

function humanDuration(startedAt: number | undefined, endedAt: number | undefined): string {
  if (!startedAt) return "—";
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

function excerpt(text: string | undefined, limit = 160): string {
  if (!text) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function send(instruction: string): void {
  void actions.send(instruction).catch(() => {
    /* the store surfaces failures as a notice; nothing to add here */
  });
}

function emptyState(title: string, body: string): HTMLElement {
  return h("div", { class: "empty" }, h("h2", { text: title }), h("p", { text: body }));
}

export class JobsView {
  readonly root: HTMLElement;
  private readonly jobs: FlatList<Job>;
  private readonly tasks: FlatList<Task>;

  constructor() {
    this.jobs = new FlatList<Job>({
      idOf: (job) => job.id,
      signatureOf: (job) =>
        `${job.id}:${job.updatedAt}:${job.nextRunAt ?? 0}:${job.lastStatus ?? ""}:${job.enabled ? 1 : 0}:${job.runCount}`,
      rowClass: () => "list-row",
      rowContent: (job) => [this.jobMain(job)],
      empty: () =>
        emptyState(
          "No scheduled jobs",
          "A job runs a saved prompt on a schedule, for example every morning. Ask the agent to create one."
        )
    });
    this.tasks = new FlatList<Task>({
      idOf: (task) => task.id,
      signatureOf: (task) => `${task.id}:${task.status}:${task.runStatus ?? ""}:${task.runId ?? ""}:${task.endedAt ?? 0}`,
      rowClass: () => "list-row",
      rowContent: (task) => [this.taskMain(task)],
      empty: () =>
        emptyState(
          "No detached tasks",
          "A task is longer work the agent continues in the background while you do something else."
        )
    });

    this.root = h(
      "div",
      { class: "view-root" },
      h(
        "div",
        { class: "scroller" },
        h(
          "div",
          { class: "form" },
          h("div", { class: "section-title", text: "Scheduled jobs" }),
          this.jobs.root,
          h("div", { class: "section-title", text: "Detached tasks" }),
          this.tasks.root
        )
      )
    );
  }

  update(state: State): void {
    this.jobs.render(state.jobs);
    this.tasks.render(state.tasks);
  }

  private jobMain(job: Job): HTMLElement {
    const status = job.lastStatus ? RUN_STATUS[job.lastStatus] : "never run";
    const dot = h("span", { class: `dot ${job.lastStatus ? DOT[job.lastStatus] ?? "" : ""}` });

    const toggle = h("button", {
      class: "btn",
      type: "button",
      text: job.enabled ? "On" : "Off",
      "aria-pressed": String(job.enabled),
      "aria-label": job.enabled ? `Disable the job called ${job.name}` : `Enable the job called ${job.name}`,
      onclick: () => send(`${job.enabled ? "disable" : "enable"} the job called ${job.name}`)
    });

    const runNow = h("button", {
      class: "btn",
      type: "button",
      text: "Run now",
      "aria-label": `Run the job called ${job.name} now`,
      onclick: () => send(`run the job called ${job.name} now`)
    });

    const remove = h("button", {
      class: "btn danger",
      type: "button",
      text: "Delete",
      "aria-label": `Delete the job called ${job.name}`,
      onclick: () => send(`delete the job called ${job.name}`)
    });

    return h(
      "div",
      { class: "list-main" },
      h("span", { class: "list-title", text: job.name }),
      h(
        "span",
        { class: "list-meta" },
        h("span", { text: humanSchedule(job.schedule) }),
        h("span", { text: "·" }),
        h("span", { text: `next ${job.enabled ? formatWhen(job.nextRunAt) : "paused"}` }),
        h("span", { text: "·" }),
        dot,
        h("span", { text: status })
      ),
      h("div", { class: "row", style: { marginTop: "6px" } }, toggle, runNow, remove)
    );
  }

  private taskMain(task: Task): HTMLElement {
    const runStatus = task.runStatus;
    const label = runStatus ? RUN_STATUS[runStatus] : TASK_STATUS[task.status];
    const dotClass = runStatus
      ? DOT[runStatus] ?? ""
      : task.status === "running"
        ? "running"
        : task.status === "error"
          ? "error"
          : "";
    const dot = h("span", { class: `dot ${dotClass}` });
    const meta = h(
      "span",
      { class: "list-meta" },
      dot,
      h("span", { text: label }),
      h("span", { text: "·" }),
      h("span", { text: `started ${formatWhen(task.startedAt)}` }),
      h("span", { text: "·" }),
      h("span", { text: humanDuration(task.startedAt, task.endedAt) })
    );

    const children: HTMLElement[] = [
      h("span", { class: "list-title", text: excerpt(task.goal, 120) }),
      meta
    ];

    const result = excerpt(task.error ?? task.result, 160);
    if (result) children.push(h("span", { class: "list-meta", text: result }));

    if (task.status === "queued" || task.status === "running") {
      children.push(
        h(
          "div",
          { class: "row", style: { marginTop: "6px" } },
          h("button", {
            class: "btn",
            type: "button",
            text: "Cancel",
            "aria-label": `Cancel the task ${excerpt(task.goal, 60)}`,
            onclick: () => send(`cancel the task with id ${task.id}`)
          })
        )
      );
    }

    const resumable =
      task.runId && (task.runStatus === "budget" || task.runStatus === "over-budget");
    if (resumable) {
      children.push(
        h(
          "div",
          { class: "row", style: { marginTop: "6px" } },
          h("button", {
            class: "btn primary",
            type: "button",
            text: "Continue",
            "aria-label": `Continue the task ${excerpt(task.goal, 60)}`,
            onclick: () => {
              void actions.continueRunFor(task.chatId, task.runId!).catch((error: unknown) => {
                notice(error instanceof Error ? error.message : String(error));
              });
            }
          })
        )
      );
    }

    return h("div", { class: "list-main" }, ...children);
  }
}
