import type {
  AgentStatus,
  ApprovalRequest,
  Chat,
  Job,
  MemoryReview,
  Message,
  Part,
  Run,
  Settings,
  SkillReview,
  Task,
  ToolPart
} from "../shared/types";
import { DEFAULT_SETTINGS } from "../shared/types";
import { chatStore, db, runStore, settingsStore } from "../lib/db";
import { busRequest, isBusEnvelope, publish, type HostEvent } from "../shared/bus";
import { rpc } from "./rpc";

export type View = "chat" | "history" | "settings" | "jobs" | "ledger" | "clippings" | "rules";

/** Runtime state belongs to a chat, not to the panel: background chats keep working. */
export type ChatRuntime = { status: AgentStatus; run: Run | null; sending: boolean };

export type State = {
  ready: boolean;
  view: View;
  chats: Chat[];
  activeChatId: string | null;
  messages: Message[];
  settings: Settings;
  status: AgentStatus;
  notice: string | null;
  approval: ApprovalRequest | null;
  memoryReview: MemoryReview | null;
  skillReview: SkillReview | null;
  run: Run | null;
  sending: boolean;
  jobs: Job[];
  tasks: Task[];
  hostError: string | null;
  chatStates: Record<string, ChatRuntime>;
};

let state: State = {
  ready: false,
  view: "chat",
  chats: [],
  activeChatId: null,
  messages: [],
  settings: DEFAULT_SETTINGS,
  status: "idle",
  notice: null,
  approval: null,
  memoryReview: null,
  skillReview: null,
  run: null,
  sending: false,
  jobs: [],
  tasks: [],
  hostError: null,
  chatStates: {}
};

const listeners = new Set<() => void>();

function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function patchChat(chatId: string, patch: Partial<ChatRuntime>): void {
  const previous = state.chatStates[chatId] ?? { status: "idle" as AgentStatus, run: null, sending: false };
  const next = { ...previous, ...patch };
  const chatStates = { ...state.chatStates, [chatId]: next };
  if (chatId === state.activeChatId) {
    set({ chatStates, status: next.status, run: next.run, sending: next.sending });
  } else {
    set({ chatStates });
  }
}

function activeBusy(): boolean {
  return state.sending || state.status !== "idle";
}

export const store = {
  get(): State {
    return state;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
};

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

function notice(text: string): void {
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
    case "memory":
      set({ memoryReview: event.review });
      break;
    case "skill":
      set({ skillReview: event.review });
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

async function refreshChats(): Promise<void> {
  set({ chats: await chatStore.list() });
}

async function refreshMeta(): Promise<void> {
  const [jobs, tasks] = await Promise.all([db.all<Job>("jobs"), db.all<Task>("tasks")]);
  jobs.sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER));
  tasks.sort((a, b) => b.createdAt - a.createdAt);
  set({ jobs, tasks: tasks.slice(0, 50) });
}

async function ensureHost(): Promise<void> {
  try {
    await rpc("host.ensure");
    set({ hostError: null });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    set({ hostError: text });
    throw new Error(`The background host could not start: ${text}`);
  }
}

export const actions = {
  async init(): Promise<void> {
    const [chats, stored] = await Promise.all([chatStore.list(), settingsStore.load()]);
    set({ chats, settings: { ...DEFAULT_SETTINGS, ...stored }, ready: true });
    await refreshMeta();
    const first = chats[0];
    if (first) await actions.openChat(first.id);

    // A keyboard shortcut can ask for a fresh desk while the panel was closed.
    // The service worker leaves a one-shot marker in session storage.
    if (chrome.storage?.session) {
      const pending = await chrome.storage.session.get("pendingNewTask");
      if (pending?.pendingNewTask) {
        await chrome.storage.session.remove("pendingNewTask");
        actions.newChat();
      }
    }
  },

  setView(view: View): void {
    set({ view });
    if (view === "jobs") void refreshMeta();
  },

  newChat(): void {
    set({ view: "chat", activeChatId: null, messages: [], run: null, status: "idle", sending: false, notice: null });
  },

  async openChat(chatId: string): Promise<void> {
    const messages = await chatStore.messages(chatId);
    let runtime = state.chatStates[chatId];
    if (!runtime) {
      const runs = await runStore.byChat(chatId).catch(() => [] as Run[]);
      const latest = runs.sort((a, b) => b.startedAt - a.startedAt)[0];
      runtime = {
        status: latest?.status === "running" ? "thinking" : "idle",
        run: latest ?? null,
        sending: false
      };
    }
    set({
      view: "chat",
      activeChatId: chatId,
      messages,
      notice: null,
      chatStates: { ...state.chatStates, [chatId]: runtime },
      status: runtime.status,
      run: runtime.run,
      sending: runtime.sending
    });
  },

  async deleteChat(chatId: string): Promise<void> {
    await chatStore.remove(chatId);
    const isActive = state.activeChatId === chatId;
    const chatStates = { ...state.chatStates };
    delete chatStates[chatId];
    set({
      chats: await chatStore.list(),
      chatStates,
      ...(isActive ? { activeChatId: null, messages: [], run: null, status: "idle", sending: false } : {})
    });
  },

  async renameChat(chatId: string, title: string): Promise<void> {
    const chat = await chatStore.get(chatId);
    if (!chat || !title.trim()) return;
    chat.title = title.trim();
    chat.titleLocked = true;
    chat.updatedAt = Date.now();
    await chatStore.save(chat);
    await refreshChats();
  },

  async togglePin(chatId: string): Promise<void> {
    const chat = await chatStore.get(chatId);
    if (!chat) return;
    chat.pinned = !chat.pinned;
    await chatStore.save(chat);
    await refreshChats();
  },

  async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || activeBusy()) return;

    let chatId = state.activeChatId;
    if (!chatId) {
      const chat: Chat = {
        id: crypto.randomUUID(),
        title: "New chat",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        pinned: false,
        archived: false,
        messageCount: 0,
        model: state.settings.model
      };
      await chatStore.save(chat);
      chatId = chat.id;
      set({ activeChatId: chat.id, messages: [], chats: [chat, ...state.chats] });
    }

    patchChat(chatId, { sending: true, status: "thinking" });
    set({ notice: null });
    try {
      await ensureHost();
      await publish(busRequest({ kind: "run.start", chatId, text: trimmed, source: "panel" }));
    } catch (error) {
      patchChat(chatId, { sending: false, status: "idle" });
      const message = error instanceof Error ? error.message : String(error);
      notice(message);
      throw new Error(message);
    }
  },

  stop(): void {
    const chatId = state.activeChatId;
    if (!chatId) return;
    void publish(busRequest({ kind: "run.cancel", chatId }));
  },

  respondApproval(approved: boolean): void {
    const request = state.approval;
    set({ approval: null });
    if (!request) return;
    void publish(busRequest({ kind: "approval.respond", requestId: request.id, approved }));
  },

  saveMemory(selected: string[]): void {
    const review = state.memoryReview;
    set({ memoryReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "memory.save", reviewId: review.id, selected }));
  },

  dismissMemory(): void {
    const review = state.memoryReview;
    set({ memoryReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "memory.dismiss", reviewId: review.id }));
  },

  saveSkill(selected: string[]): void {
    const review = state.skillReview;
    set({ skillReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "skill.save", reviewId: review.id, selected }));
  },

  dismissSkill(): void {
    const review = state.skillReview;
    set({ skillReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "skill.dismiss", reviewId: review.id }));
  },

  async saveSettings(patch: Partial<Settings>): Promise<void> {
    const settings: Settings = { ...state.settings, ...patch };
    await settingsStore.save(settings);
    set({ settings });
  },

  async refreshMeta(): Promise<void> {
    await refreshMeta();
  },

  dismissNotice(): void {
    set({ notice: null });
  }
};
