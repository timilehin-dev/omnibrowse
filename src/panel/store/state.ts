// Panel state container and subscription plumbing.

import type {
  AgentStatus,
  ApprovalRequest,
  Chat,
  HandoffRequest,
  Job,
  LearningReview,
  MemoryReview,
  Message,
  Part,
  Run,
  Settings,
  SkillReview,
  Task,
  ToolPart
} from "../../shared/types";
import type { Plan } from "../../runtime/planner";
import { DEFAULT_SETTINGS } from "../../shared/types";
import { chatStore, db, runStore, settingsStore } from "../../lib/db";
import { busRequest, isBusEnvelope, publish, type HostEvent } from "../../shared/bus";
import { rpc } from "../rpc";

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
  handoff: HandoffRequest | null;
  memoryReview: MemoryReview | null;
  skillReview: SkillReview | null;
  learningReview: LearningReview | null;
  run: Run | null;
  sending: boolean;
  plan: Plan | null;
  jobs: Job[];
  tasks: Task[];
  hostError: string | null;
  chatStates: Record<string, ChatRuntime>;
};

export let state: State = {
  ready: false,
  view: "chat",
  chats: [],
  activeChatId: null,
  messages: [],
  settings: DEFAULT_SETTINGS,
  status: "idle",
  notice: null,
  approval: null,
  handoff: null,
  memoryReview: null,
  skillReview: null,
  learningReview: null,
  run: null,
  sending: false,
  plan: null,
  jobs: [],
  tasks: [],
  hostError: null,
  chatStates: {}
};

const listeners = new Set<() => void>();

export function set(patch: Partial<State>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function patchChat(chatId: string, patch: Partial<ChatRuntime>): void {
  const previous = state.chatStates[chatId] ?? { status: "idle" as AgentStatus, run: null, sending: false };
  const next = { ...previous, ...patch };
  const chatStates = { ...state.chatStates, [chatId]: next };
  if (chatId === state.activeChatId) {
    set({ chatStates, status: next.status, run: next.run, sending: next.sending });
  } else {
    set({ chatStates });
  }
}

export function activeBusy(): boolean {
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
