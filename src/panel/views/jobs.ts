import type { Job, RunStatus, Schedule, Task, TaskStatus } from "../../shared/types";
import { actions, type State } from "../store";
import { clear, h } from "../dom";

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

export class JobsView {
  readonly root: HTMLElement;
  private readonly jobsHost: HTMLElement;
  private readonly tasksHost: HTMLElement;
  private signature = "";

  constructor() {
    this.jobsHost = h("div", { class: "list" });
    this.tasksHost = h("div", { class: "list" });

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
          this.jobsHost,
          h("div", { class: "section-title", text: "Detached tasks" }),
          this.tasksHost
        )
      )
    );
  }

  update(state: State): void {
    const signature = [
      state.jobs
        .map(
          (job) =>
            `${job.id}:${job.updatedAt}:${job.nextRunAt ?? 0}:${job.lastStatus ?? ""}:${job.enabled ? 1 : 0}:${job.runCount}`
        )
        .join(","),
      "|",
      state.tasks.map((task) => `${task.id}:${task.status}:${task.endedAt ?? 0}`).join(",")
    ].join(";");

    if (signature === this.signature) return;
    this.signature = signature;
    this.render(state);
  }

  private render(state: State): void {
    clear(this.jobsHost);
    clear(this.tasksHost);

    if (state.jobs.length === 0) {
      this.jobsHost.append(
        h(
          "div",
          { class: "empty" },
          h("h2", { text: "No scheduled jobs" }),
          h("p", {
            text: "A job runs a saved prompt on a schedule, for example every morning. Ask the agent to create one."
          })
        )
      );
    } else {
      for (const job of state.jobs) this.jobsHost.append(this.jobRow(job));
    }

    if (state.tasks.length === 0) {
      this.tasksHost.append(
        h(
          "div",
          { class: "empty" },
          h("h2", { text: "No detached tasks" }),
          h("p", {
            text: "A task is longer work the agent continues in the background while you do something else."
          })
        )
      );
    } else {
      for (const task of state.tasks) this.tasksHost.append(this.taskRow(task));
    }
  }

  private jobRow(job: Job): HTMLElement {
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
      { class: "list-row" },
      h(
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
      )
    );
  }

  private taskRow(task: Task): HTMLElement {
    const dot = h("span", { class: `dot ${task.status === "running" ? "running" : task.status === "error" ? "error" : ""}` });
    const meta = h(
      "span",
      { class: "list-meta" },
      dot,
      h("span", { text: TASK_STATUS[task.status] }),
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

    return h("div", { class: "list-row" }, h("div", { class: "list-main" }, ...children));
  }
}
