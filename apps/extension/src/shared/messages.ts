export type InteractiveElement = {
  /** Stable for this document lifetime. Prefer this over the legacy index. */
  ref: string;
  /** Snapshot position retained temporarily for backwards compatibility. */
  index: number;
  tag: string;
  role: string;
  label: string;
  text: string;
  type?: string;
  name?: string;
  placeholder?: string;
  href?: string;
  visible: boolean;
  enabled: boolean;
  checked?: boolean;
  required?: boolean;
};

export type PageSnapshot = {
  url: string;
  title: string;
  text: string;
  capturedAt: string;
  interactiveElements: InteractiveElement[];
};

export type PageActionResult = {
  kind: PageAction["kind"];
  targetRef?: string;
  dispatched: boolean;
  verified: boolean;
  verification: string;
  urlAfter: string;
  extractedValue?: string | null;
};

export type TabSummary = {
  id: number;
  title: string;
  url: string;
  active: boolean;
  windowId: number;
  /** True only when this tab belongs to Chrome's currently focused window. */
  windowFocused?: boolean;
  favIconUrl?: string;
};

type ElementTarget =
  | { elementRef: string; elementIndex?: never }
  | { elementRef?: never; elementIndex: number };

export type PageAction =
  | ({ kind: "click" } & ElementTarget)
  | ({ kind: "type"; value: string; clearFirst?: boolean } & ElementTarget)
  | ({ kind: "select"; value: string } & ElementTarget)
  | { kind: "press"; key: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; elementRef?: string; elementIndex?: number }
  | { kind: "wait"; condition: "element-visible" | "element-hidden" | "text-present" | "url-contains"; elementRef?: string; value?: string; timeoutMs?: number }
  | { kind: "scroll"; direction: "up" | "down"; amount?: number; elementRef?: string; elementIndex?: number }
  | { kind: "extract"; field: "page-text" | "page-title" | "url" }
  | ({ kind: "extract"; field: "text" | "value" | "href" | "attribute"; attributeName?: string } & ElementTarget);

export type WorkflowStep = {
  id: string;
  label?: string;
  action: PageAction;
  /** Store an extract action result under this workflow variable name. */
  saveAs?: string;
  /** Continue to later steps if this step fails. Defaults to false. */
  continueOnError?: boolean;
};

export type WorkflowRunResult = {
  runId: string;
  status: "completed" | "failed" | "cancelled";
  steps: Array<{
    stepId: string;
    status: "succeeded" | "failed" | "skipped";
    result?: PageActionResult;
    error?: string;
  }>;
  startedAt: string;
  finishedAt: string;
  variables: Record<string, string | number | boolean | null>;
};

export type BrowserAgentAction =
  | { kind: "list-tabs" }
  | { kind: "create-tab"; url?: string; active?: boolean }
  | { kind: "navigate-tab"; tabId: number; url: string }
  | { kind: "activate-tab"; tabId: number }
  | { kind: "reload-tab"; tabId: number }
  | { kind: "go-back"; tabId: number }
  | { kind: "go-forward"; tabId: number }
  | { kind: "close-tab"; tabId: number }
  | { kind: "list-downloads" }
  | { kind: "download-file"; url: string; filename?: string }
  | { kind: "capture-screenshot" }
  | { kind: "inspect-network"; durationMs?: number }
  | { kind: "workspace-list"; path?: string }
  | { kind: "workspace-read"; path: string }
  | { kind: "workspace-write"; path: string; content: string }
  | { kind: "workspace-mkdir"; path: string }
  | { kind: "workspace-delete"; path: string };

export type NativeBridgeStatus = {
  connected: boolean;
  endpoint?: string;
  token?: string;
  version?: string;
};

export type AgentTaskSummary = {
  id: string;
  task: string;
  status: "queued" | "running" | "awaiting-approval" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";
  createdAt: string;
  updatedAt: string;
  currentTabId: number;
  checkpoint: number;
  lastEvent: string;
  warning?: string;
};

export type AgentRunResult = {
  response: string;
  rounds: number;
  runs: WorkflowRunResult[];
  browserOperations: string[];
  status: "completed" | "partial" | "cancelled";
  journalId: string;
};

export type BrowserRequest =
  | { type: "BROWSER_GET_TABS" }
  | { type: "BROWSER_GET_ACTIVE_TAB" }
  | { type: "BROWSER_CREATE_TAB"; url?: string; active?: boolean }
  | { type: "BROWSER_NAVIGATE"; tabId?: number; url: string }
  | { type: "BROWSER_RELOAD_TAB"; tabId: number }
  | { type: "BROWSER_GO_BACK"; tabId: number }
  | { type: "BROWSER_GO_FORWARD"; tabId: number }
  | { type: "BROWSER_ACTIVATE_TAB"; tabId: number }
  | { type: "BROWSER_CLOSE_TAB"; tabId: number }
  | { type: "BROWSER_GET_SNAPSHOT"; tabId: number }
  | { type: "BROWSER_EXECUTE_PAGE_ACTION"; tabId: number; action: PageAction }
  | { type: "BROWSER_RUN_WORKFLOW"; tabId: number; runId: string; steps: WorkflowStep[] }
  | { type: "BROWSER_CANCEL_WORKFLOW"; runId: string }
  | { type: "AI_DRAFT_WORKFLOW"; tabId: number; endpoint: string; model: string; apiKey: string; instruction: string; history?: Array<{ role: "user" | "assistant"; content: string }>; chatMode?: boolean }
  | { type: "AI_RUN_AGENT"; runId: string; tabId: number; endpoint: string; model: string; apiKey: string; instruction: string; history?: Array<{ role: "user" | "assistant"; content: string }> }
  | { type: "AI_CANCEL_AGENT"; runId: string }
  | { type: "AI_APPROVAL_DECISION"; approvalId: string; approved: boolean }
  | { type: "AI_GET_TASKS" }
  | { type: "AI_RESUME_AGENT"; taskId: string; newRunId: string; endpoint: string; model: string; apiKey: string; history?: Array<{ role: "user" | "assistant"; content: string }> }
  | { type: "BRIDGE_CONNECT" }
  | { type: "BRIDGE_GET_STATUS" }
  | { type: "BRIDGE_DISCONNECT" };

export type AgentApprovalRequest = {
  type: "AGENT_APPROVAL_REQUIRED";
  approvalId: string;
  runId: string;
  action: string;
  risk: "sensitive" | "destructive";
  reason: string;
  targetLabel?: string;
};

export type ContentRequest =
  | { type: "CONTENT_GET_SNAPSHOT" }
  | { type: "CONTENT_GET_NETWORK_SUMMARY"; durationMs?: number }
  | { type: "CONTENT_EXECUTE_ACTION"; action: PageAction };

export type BrowserResponse =
  | { ok: true; data: TabSummary[] | TabSummary | PageSnapshot | PageActionResult | WorkflowRunResult | { executed: true } | { id: string; name: string; steps: WorkflowStep[]; updatedAt: string; response?: string } | AgentRunResult | { tasks: AgentTaskSummary[] } | NativeBridgeStatus }
  | { ok: false; error: string };

export type ContentResponse =
  | { ok: true; snapshot: PageSnapshot }
  | { ok: true; networkSummary: Array<Record<string, unknown>> }
  | { ok: true; executed: true; result: PageActionResult }
  | { ok: false; error: string };
