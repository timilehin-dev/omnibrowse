export type AgentJournalStatus = "running" | "completed" | "partial" | "failed" | "interrupted";
export type AgentJournalEvent = {
  at: string;
  phase: "started" | "planning" | "browser-operation" | "page-step" | "completed" | "failed" | "interrupted";
  status: "started" | "running" | "succeeded" | "failed" | "uncertain" | "completed";
  label: string;
  tabId?: number;
  stepId?: string;
  operation?: string;
};
export type AgentJournalRecord = {
  id: string;
  task: string;
  startedAt: string;
  updatedAt: string;
  status: AgentJournalStatus;
  targetTabId: number;
  currentTabId: number;
  events: AgentJournalEvent[];
  warning?: string;
};
export const AGENT_JOURNAL_KEY = "omnibrowse.agentJournal.v1";
export const AGENT_JOURNAL_LIMIT = 30;

export function createAgentJournal(id: string, task: string, tabId: number, now = new Date().toISOString()): AgentJournalRecord {
  return {
    id, task: task.slice(0, 1000), startedAt: now, updatedAt: now, status: "running",
    targetTabId: tabId, currentTabId: tabId,
    events: [{ at: now, phase: "started", status: "started", label: "Agent run started", tabId }]
  };
}

export function appendAgentJournalEvent(
  record: AgentJournalRecord,
  event: Omit<AgentJournalEvent, "at">,
  now = new Date().toISOString()
): AgentJournalRecord {
  return {
    ...record,
    updatedAt: now,
    events: [...record.events, { ...event, at: now }].slice(-100),
    currentTabId: event.tabId ?? record.currentTabId
  };
}

export function finishAgentJournal(record: AgentJournalRecord, status: Exclude<AgentJournalStatus, "running" | "interrupted">, label: string, now = new Date().toISOString()): AgentJournalRecord {
  return appendAgentJournalEvent({ ...record, status }, {
    phase: status === "completed" ? "completed" : "failed",
    status: status === "completed" ? "completed" : "failed",
    label
  }, now);
}

export function recoverInterruptedAgentRuns(records: AgentJournalRecord[], now = new Date().toISOString()): AgentJournalRecord[] {
  return records.map((record) => record.status !== "running" ? record : appendAgentJournalEvent({
    ...record,
    status: "interrupted",
    warning: "The extension worker stopped while this run was active. The last in-flight action may or may not have completed. OmniBrowse will not replay it automatically."
  }, {
    phase: "interrupted",
    status: "uncertain",
    label: "Run interrupted; in-flight action outcome is unknown"
  }, now));
}
