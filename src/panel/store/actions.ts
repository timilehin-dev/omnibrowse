// User-facing panel actions.

import { mergeSettings, type HandoffAction, type Job, type Settings, type Task } from "../../shared/types";
import { chatStore, db, runStore, settingsStore } from "../../lib/db";
import { busRequest, publish } from "../../shared/bus";
import { loadPlan } from "../../runtime/planner";
import { rpc } from "../rpc";
import type { Chat, Run } from "../../shared/types";
import { ensureHost, notice, refreshChats, refreshMeta } from "./events";
import { activeBusy, patchChat, set, state, store, type View } from "./state";

export const actions = {
  async init(): Promise<void> {
    const [chats, stored] = await Promise.all([chatStore.list(), settingsStore.load()]);
    set({ chats, settings: mergeSettings(stored), ready: true });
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
    set({
      view: "chat",
      activeChatId: null,
      messages: [],
      run: null,
      status: "idle",
      sending: false,
      notice: null,
      handoff: null,
      plan: null
    });
  },

  async openChat(chatId: string): Promise<void> {
    const [messages, plan] = await Promise.all([chatStore.messages(chatId), loadPlan(chatId).catch(() => null)]);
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
      plan,
      notice: null,
      handoff: null,
      chatStates: { ...state.chatStates, [chatId]: runtime },
      status: runtime.status,
      run: runtime.run,
      sending: runtime.sending
    });
  },

  /** Reload the durable plan for the active chat after the agent updates it. */
  async refreshPlan(): Promise<void> {
    const chatId = state.activeChatId;
    if (!chatId) {
      if (state.plan) set({ plan: null });
      return;
    }
    const plan = await loadPlan(chatId).catch(() => null);
    if (chatId !== state.activeChatId) return;
    const changed = (plan?.updatedAt ?? 0) !== (state.plan?.updatedAt ?? 0);
    if (changed) set({ plan });
  },

  async deleteChat(chatId: string): Promise<void> {
    await chatStore.remove(chatId);
    const isActive = state.activeChatId === chatId;
    const chatStates = { ...state.chatStates };
    delete chatStates[chatId];
    set({
      chats: await chatStore.list(),
      chatStates,
      ...(isActive ? { activeChatId: null, messages: [], run: null, plan: null, status: "idle", sending: false, handoff: null } : {})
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

  /** Resume a budget-stopped run in any chat, including a detached task. */
  async continueRunFor(chatId: string, runId: string): Promise<void> {
    await ensureHost();
    await publish(busRequest({ kind: "run.continue", chatId, runId }));
  },

  continueRun(): void {
    const chatId = state.activeChatId;
    const run = state.run;
    if (!chatId || !run || run.status === "running" || activeBusy()) return;
    patchChat(chatId, { sending: true, status: "thinking" });
    set({ notice: null });
    void actions.continueRunFor(chatId, run.id).catch((error: unknown) => {
      patchChat(chatId, { sending: false, status: "idle" });
      notice(error instanceof Error ? error.message : String(error));
    });
  },

  respondApproval(approved: boolean): void {
    const request = state.approval;
    set({ approval: null });
    if (!request) return;
    void publish(busRequest({ kind: "approval.respond", requestId: request.id, approved }));
  },

  respondHandoff(action: HandoffAction): void {
    const request = state.handoff;
    set({ handoff: null });
    if (!request) return;
    void publish(busRequest({ kind: "handoff.respond", requestId: request.id, action }));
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

  saveLearning(selected: string[]): void {
    const review = state.learningReview;
    set({ learningReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "learning.save", reviewId: review.id, selected }));
  },

  dismissLearning(): void {
    const review = state.learningReview;
    set({ learningReview: null });
    if (!review) return;
    void publish(busRequest({ kind: "learning.dismiss", reviewId: review.id }));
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
