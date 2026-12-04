export type AgentTaskStatus = "queued" | "running" | "awaiting-approval" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";

export type AgentTaskRecord = {
  id: string;
  task: string;
  status: AgentTaskStatus;
  createdAt: string;
  updatedAt: string;
  currentTabId: number;
  checkpoint: number;
  lastEvent: string;
  warning?: string;
};

const TRANSITIONS: Record<AgentTaskStatus, AgentTaskStatus[]> = {
  queued: ["running", "cancelled"],
  running: ["awaiting-approval", "completed", "partial", "failed", "cancelled", "interrupted"],
  "awaiting-approval": ["running", "cancelled", "interrupted"],
  completed: [],
  partial: ["queued"],
  failed: ["queued"],
  cancelled: ["queued"],
  interrupted: ["queued"]
};

export const AGENT_TASKS_KEY = "omnibrowse.agentTasks.v1";
export const AGENT_TASK_LIMIT = 50;

export function createAgentTask(id: string, task: string, tabId: number, now = new Date().toISOString()): AgentTaskRecord {
  if (!id.trim() || !task.trim() || !Number.isInteger(tabId)) throw new Error("A task requires an ID, instruction and valid tab ID.");
  return { id, task: task.trim().slice(0, 4000), status: "queued", createdAt: now, updatedAt: now, currentTabId: tabId, checkpoint: 0, lastEvent: "Task created" };
}

export function transitionAgentTask(record: AgentTaskRecord, status: AgentTaskStatus, event: string, patch: Partial<Pick<AgentTaskRecord, "currentTabId" | "checkpoint" | "warning">> = {}, now = new Date().toISOString()): AgentTaskRecord {
  if (status !== record.status && !TRANSITIONS[record.status].includes(status)) throw new Error(`Invalid agent task transition: ${record.status} -> ${status}`);
  if (!event.trim()) throw new Error("A task transition requires an event description.");
  return { ...record, ...patch, status, lastEvent: event.slice(0, 300), updatedAt: now };
}

export function recoverAgentTasks(records: AgentTaskRecord[], now = new Date().toISOString()): AgentTaskRecord[] {
  return records.map((record) => record.status === "running" || record.status === "awaiting-approval"
    ? transitionAgentTask(record, "interrupted", "Runtime restarted; inspect the browser before resuming.", { warning: "The last in-flight operation may have completed. It will not be replayed automatically." }, now)
    : record);
}

export function upsertAgentTask(records: AgentTaskRecord[], task: AgentTaskRecord): AgentTaskRecord[] {
  return [...records.filter((item) => item.id !== task.id), task].slice(-AGENT_TASK_LIMIT);
}
