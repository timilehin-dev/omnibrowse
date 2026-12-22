// Bus event reducers and metadata refreshes.

import { chatStore, db } from "../../lib/db";
import { isBusEnvelope, type HostEvent } from "../../shared/bus";
import type { Job, Message, Part, Task, ToolPart } from "../../shared/types";
import { rpc } from "../rpc";
import { activeBusy, patchChat, set, state, store } from "./state";

function upsertMessage(message: Message): void {
  const index = state.messages.findIndex((item) => item.id === message.id);
  const next =
    index >= 0
      ? state.messages.map((item, position) => (position === index ? message : item))
      : [...state.messages, message];
  next.sort((a, b) => a.seq - b.seq);
  set({ messages: next });
}

function appendDelta(messageId: string, chunk: string): void {
  if (!state.messages.some((message) => message.id === messageId)) {
    if (activeBusy()) scheduleReload();
    return;
  }
  set({
    messages: state.messages.map((message) => {
      if (message.id !== messageId) return message;
      const parts: Part[] = message.parts.length ? [...message.parts] : [{ type: "text", text: "" }];
      const first = parts[0];
      if (first && first.type === "text") parts[0] = { type: "text", text: first.text + chunk };
      else parts.unshift({ type: "text", text: chunk });
      return { ...message, parts };
    })
  });
}

function replacePart(messageId: string, part: ToolPart): void {
  if (!state.messages.some((message) => message.id === messageId)) {
    if (activeBusy()) scheduleReload();
    return;
  }
  set({
    messages: state.messages.map((message) => {
      if (message.id !== messageId) return message;
      const parts: Part[] = message.parts.map((existing) =>
        existing.type === "tool" && existing.callId === part.callId ? part : existing
      );
      return { ...message, parts };
    })
  });
}

function upsertJob(job: Job): void {
  const index = state.jobs.findIndex((item) => item.id === job.id);
  const next = index >= 0 ? state.jobs.map((item, i) => (i === index ? job : item)) : [...state.jobs, job];
  next.sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER));
  set({ jobs: next });
}

function upsertTask(task: Task): void {
  const index = state.tasks.findIndex((item) => item.id === task.id);
  const next = index >= 0 ? state.tasks.map((item, i) => (i === index ? task : item)) : [...state.tasks, task];
  set({ tasks: next });
}

export function notice(text: string): void {
  set({ notice: text });
  window.setTimeout(() => {
    if (state.notice === text) set({ notice: null });
  }, 9000);
}

let reloadTimer = 0;
function scheduleReload(): void {
  if (reloadTimer) return;
  reloadTimer = window.setTimeout(() => {
    reloadTimer = 0;
    const chatId = state.activeChatId;
    if (!chatId) return;
    void chatStore.messages(chatId).then((messages) => set({ messages }));
  }, 250);
}

function onHostEvent(event: HostEvent): void {
  switch (event.type) {
    case "message":
      if (event.message.chatId === state.activeChatId) upsertMessage(event.message);
      break;
    case "delta":
      appendDelta(event.messageId, event.chunk);
      break;
    case "tool":
      replacePart(event.messageId, event.part);
      break;
    case "status":
      patchChat(event.chatId, { status: event.status, ...(event.status === "idle" ? { sending: false } : {}) });
      break;
    case "notice":
      notice(event.text);
      break;
    case "run":
      patchChat(event.run.chatId, {
        run: event.run,
        ...(event.run.status !== "running" ? { sending: false } : {})
      });
      break;
    case "approval":
      set({ approval: event.request });
      break;
    case "approval.cleared":
      set({ approval: null });
      break;
    case "handoff":
      set({ handoff: event.request });
      break;
    case "handoff.cleared":
      set({ handoff: null });
      break;
    case "memory":
      set({ memoryReview: event.review });
      break;
    case "skill":
      set({ skillReview: event.review });
      break;
    case "learning":
      set({ learningReview: event.review });
      break;
    case "job":
      upsertJob(event.job);
      break;
    case "task":
      upsertTask(event.task);
      break;
    case "chat":
      void refreshChats();
      break;
    default:
      break;
  }
}

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!isBusEnvelope(message) || message.dir !== "event") return false;
  onHostEvent(message.event);
  return false;
});

export async function refreshChats(): Promise<void> {
  set({ chats: await chatStore.list() });
}

export async function refreshMeta(): Promise<void> {
  const [jobs, tasks] = await Promise.all([db.all<Job>("jobs"), db.all<Task>("tasks")]);
  jobs.sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER));
  tasks.sort((a, b) => b.createdAt - a.createdAt);
  set({ jobs, tasks: tasks.slice(0, 50) });
}

export async function ensureHost(): Promise<void> {
  try {
    await rpc("host.ensure");
    set({ hostError: null });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    set({ hostError: text });
    throw new Error(`The background host could not start: ${text}`);
  }
}
