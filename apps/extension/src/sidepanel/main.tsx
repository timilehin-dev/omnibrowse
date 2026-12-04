import React from "react";
import { createRoot } from "react-dom/client";
import type { AgentApprovalRequest, AgentRunResult, AgentTaskSummary, BrowserRequest, BrowserResponse, NativeBridgeStatus, TabSummary, WorkflowRunResult } from "../shared/messages";
import type { AgentJournalRecord } from "../shared/agent-journal";
import { AGENT_JOURNAL_KEY } from "../shared/agent-journal";
import { getWorkspaceStatus, requestWorkspacePermission, saveWorkspaceRoot, type WorkspaceDirectoryHandle } from "../shared/workspace";
import "./style.css";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  tabTitle?: string;
  tabUrl?: string;
  run?: WorkflowRunResult;
};
type AgentRun = AgentRunResult;
const CHAT_KEY = "omnibrowse.chat.default";
const ENDPOINT_KEY = "omnibrowse.aiEndpoint";
const MODEL_KEY = "omnibrowse.aiModel";
const KEY_SESSION_KEY = "omnibrowse.aiApiKey.session";

async function request(message: BrowserRequest): Promise<BrowserResponse> {
  return chrome.runtime.sendMessage(message) as Promise<BrowserResponse>;
}
function isTabSummary(value: unknown): value is TabSummary {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "number"
    && "title" in value && typeof value.title === "string" && "url" in value && typeof value.url === "string";
}

function SidePanel() {
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [input, setInput] = React.useState("");
  const [activeTab, setActiveTab] = React.useState<TabSummary | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [activeRunId, setActiveRunId] = React.useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = React.useState<AgentApprovalRequest[]>([]);
  const pendingApproval = pendingApprovals[0] ?? null;
  const [status, setStatus] = React.useState("Ready");
  const [showSettings, setShowSettings] = React.useState(false);
  const [endpoint, setEndpoint] = React.useState("");
  const [model, setModel] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [settingsSaved, setSettingsSaved] = React.useState(false);
  const [downloadsEnabled, setDownloadsEnabled] = React.useState(false);
  const [bridgeStatus, setBridgeStatus] = React.useState<NativeBridgeStatus>({ connected: false });
  const [workspaceStatus, setWorkspaceStatus] = React.useState<{ selected: boolean; name?: string; permission?: PermissionState }>({ selected: false });
  const [interruptedRuns, setInterruptedRuns] = React.useState<AgentJournalRecord[]>([]);
  const [recoverableTasks, setRecoverableTasks] = React.useState<AgentTaskSummary[]>([]);
  const endRef = React.useRef<HTMLDivElement>(null);

  async function refreshAgentTasks() {
    const result = await request({ type: "AI_GET_TASKS" });
    if (result.ok && !Array.isArray(result.data) && "tasks" in result.data) setRecoverableTasks(result.data.tasks);
  }

  const persistMessages = React.useCallback(async (next: ChatMessage[]) => {
    setMessages(next);
    await chrome.storage.local.set({ [CHAT_KEY]: next });
  }, []);

  const refreshActiveTab = React.useCallback(async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab || tab.id === undefined || tab.windowId === undefined) { setActiveTab(null); return; }
      setActiveTab({ id: tab.id, title: tab.title || "Untitled tab", url: tab.url || "", active: true, windowId: tab.windowId });
    } catch {
      setActiveTab(null);
    }
  }, []);

  React.useEffect(() => {
    void chrome.storage.local.get([CHAT_KEY, ENDPOINT_KEY, MODEL_KEY, AGENT_JOURNAL_KEY]).then((stored) => {
      const journal = stored[AGENT_JOURNAL_KEY];
      if (Array.isArray(journal)) setInterruptedRuns((journal as AgentJournalRecord[]).filter((item) => item.status === "interrupted").slice(-5).reverse());
      const history = stored[CHAT_KEY];
      if (Array.isArray(history)) setMessages(history as ChatMessage[]);
      if (typeof stored[ENDPOINT_KEY] === "string") setEndpoint(stored[ENDPOINT_KEY] as string);
      if (typeof stored[MODEL_KEY] === "string") setModel(stored[MODEL_KEY] as string);
    });
    void chrome.storage.session.get(KEY_SESSION_KEY).then((stored) => {
      if (typeof stored[KEY_SESSION_KEY] === "string") setApiKey(stored[KEY_SESSION_KEY] as string);
    });
    void refreshActiveTab();
    void refreshAgentTasks();
    void chrome.permissions.contains({ permissions: ["downloads"] }).then(setDownloadsEnabled);
    void request({ type: "BRIDGE_GET_STATUS" }).then((result) => { if (result.ok && !Array.isArray(result.data) && "connected" in result.data) setBridgeStatus(result.data as NativeBridgeStatus); });
    void getWorkspaceStatus().then(setWorkspaceStatus);
    const onApproval = (message: AgentApprovalRequest | { type: "AGENT_APPROVAL_CLOSED"; approvalId: string } | { type: "BRIDGE_STATUS_CHANGED"; status: NativeBridgeStatus } | { type: "AGENT_TASK_STATUS_CHANGED" }) => {
      if (message?.type === "AGENT_APPROVAL_REQUIRED") setPendingApprovals((current) => [...current.filter((item) => item.approvalId !== message.approvalId), message]);
      else if (message?.type === "AGENT_APPROVAL_CLOSED") setPendingApprovals((current) => current.filter((item) => item.approvalId !== message.approvalId));
      else if (message?.type === "BRIDGE_STATUS_CHANGED") setBridgeStatus(message.status);
      else if (message?.type === "AGENT_TASK_STATUS_CHANGED") void refreshAgentTasks();
    };
    chrome.runtime.onMessage.addListener(onApproval);
    const onActivated = () => void refreshActiveTab();
    const onUpdated = (tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (tab.active && (change.url || change.title || change.status === "complete")) void refreshActiveTab();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.runtime.onMessage.removeListener(onApproval);
    };
  }, [refreshActiveTab]);

  React.useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, busy]);

  async function chooseWorkspaceFolder() {
    const picker = (window as Window & { showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    if (!picker) { setStatus("This Chrome version does not support the File System Access API."); return; }
    try {
      const handle = await picker({ mode: "readwrite" });
      const permission = await (handle as WorkspaceDirectoryHandle).requestPermission({ mode: "readwrite" });
      if (permission !== "granted") { setStatus("Workspace access was not granted."); return; }
      await saveWorkspaceRoot(handle as WorkspaceDirectoryHandle);
      setWorkspaceStatus({ selected: true, name: handle.name, permission });
      setStatus("Workspace folder connected. File operations are restricted to this folder.");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not select the workspace folder."); }
  }

  async function authorizeWorkspace() {
    try {
      const permission = await requestWorkspacePermission();
      const status = await getWorkspaceStatus();
      setWorkspaceStatus({ ...status, permission });
      setStatus(permission === "granted" ? "Workspace access granted." : "Workspace access was not granted.");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not authorize the workspace."); }
  }

  async function enableDownloads() {
    const granted = await chrome.permissions.request({ permissions: ["downloads"] });
    setDownloadsEnabled(granted);
    setStatus(granted ? "Downloads capability enabled." : "Downloads permission was not granted.");
  }

  async function connectExternalBridge() {
    const granted = await chrome.permissions.request({ permissions: ["nativeMessaging"] });
    if (!granted) { setStatus("Native Messaging permission was not granted."); return; }
    setStatus("Connecting to the OmniBrowse native host…");
    const result = await request({ type: "BRIDGE_CONNECT" });
    if (!result.ok) { setStatus(result.error); return; }
    if (!Array.isArray(result.data) && "connected" in result.data) { setBridgeStatus(result.data as NativeBridgeStatus); setStatus("External agent bridge connected."); }
  }

  async function disconnectExternalBridge() {
    const result = await request({ type: "BRIDGE_DISCONNECT" });
    if (result.ok && !Array.isArray(result.data) && "connected" in result.data) setBridgeStatus(result.data as NativeBridgeStatus);
  }

  async function copyBridgeDetails() {
    if (!bridgeStatus.endpoint || !bridgeStatus.token) return;
    await navigator.clipboard.writeText(JSON.stringify({ endpoint: bridgeStatus.endpoint, token: bridgeStatus.token }));
    setStatus("Bridge connection details copied.");
  }

  async function saveSettings() {
    await chrome.storage.local.set({ [ENDPOINT_KEY]: endpoint.trim(), [MODEL_KEY]: model.trim() });
    await chrome.storage.session.set({ [KEY_SESSION_KEY]: apiKey });
    setSettingsSaved(true);
    window.setTimeout(() => setSettingsSaved(false), 1800);
  }

  async function sendMessage(event: React.FormEvent) {
    event.preventDefault();
    const instruction = input.trim();
    if (!instruction || busy) return;
    if (!activeTab) { setStatus("No active tab is available."); return; }
    if (!endpoint.trim() || !model.trim() || !apiKey.trim()) {
      setShowSettings(true);
      setStatus("Configure your AI provider before sending a task.");
      return;
    }

    const userMessage: ChatMessage = {
      id: crypto.randomUUID(), role: "user", content: instruction, createdAt: new Date().toISOString(),
      tabTitle: activeTab.title, tabUrl: activeTab.url
    };
    const parsed = new URL(endpoint.trim());
    const local = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" && !local) { setStatus("Use HTTPS for remote providers or HTTP for a local model."); return; }
    const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
    if (!granted) { setStatus("Provider permission was not granted. No request was sent."); return; }

    const nextMessages = [...messages, userMessage];
    const runId = crypto.randomUUID();
    setActiveRunId(runId);
    await persistMessages(nextMessages);
    setInput("");
    setBusy(true);
    setStatus("Understanding the task and inspecting the active page…");
    try {
      const history = nextMessages.slice(-12).map((item) => ({
        role: item.role,
        content: item.role === "user" ? `[Browser tab: ${item.tabTitle || "unknown"} | ${item.tabUrl || "unknown"}]\n${item.content}` : item.content
      }));
      setStatus("Reasoning about the task and inspecting the active page…");
      const agentResult = await request({
        type: "AI_RUN_AGENT",
        runId,
        tabId: activeTab.id,
        endpoint: endpoint.trim(),
        model: model.trim(),
        apiKey,
        instruction,
        history
      });
      if (!agentResult.ok) throw new Error(agentResult.error);
      if (Array.isArray(agentResult.data) || !("rounds" in agentResult.data) || !("runs" in agentResult.data)) {
        throw new Error("The browser agent returned an invalid result.");
      }
      const result = agentResult.data as AgentRun;
      const lastRun = result.runs[result.runs.length - 1];
      const executionText = [
        ...result.runs.map((item, index) => "Round " + (index + 1) + ": " + item.status + " · " + item.steps.length + " page actions"),
        ...result.browserOperations.map((item) => "Browser operation: " + item)
      ].join("\n");
      const assistantMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: [result.response, executionText ? "Execution summary\n" + executionText : ""].filter(Boolean).join("\n\n"),
        createdAt: new Date().toISOString(),
        tabTitle: activeTab.title,
        tabUrl: activeTab.url,
        ...(lastRun ? { run: lastRun } : {})
      };
      await persistMessages([...nextMessages, assistantMessage]);
      void chrome.storage.local.get(AGENT_JOURNAL_KEY).then((stored) => {
        const journal = stored[AGENT_JOURNAL_KEY];
        if (Array.isArray(journal)) setInterruptedRuns((journal as AgentJournalRecord[]).filter((item) => item.status === "interrupted").slice(-5).reverse());
      });
      setStatus(result.status === "completed" ? `Task completed in ${result.rounds} reasoning round(s)` : result.status === "cancelled" ? "Task cancelled." : "Task partially completed. Review the results.");
      await refreshAgentTasks();
    } catch (error) {
      const message = error instanceof Error ? error.message : "The task could not be completed.";
      await persistMessages([...nextMessages, {
        id: crypto.randomUUID(), role: "assistant", content: `I couldn't complete that task. ${message}`,
        createdAt: new Date().toISOString(), tabTitle: activeTab.title, tabUrl: activeTab.url
      }]);
      setStatus("Task failed");
    } finally {
      setBusy(false);
      setActiveRunId(null);
      void refreshActiveTab();
      void refreshAgentTasks();
    }
  }

  async function decideApproval(approved: boolean) {
    if (!pendingApproval) return;
    const approvalId = pendingApproval.approvalId;
    setPendingApprovals((current) => current.filter((item) => item.approvalId !== approvalId));
    const response = await request({ type: "AI_APPROVAL_DECISION", approvalId, approved });
    if (!response.ok) setStatus(response.error);
  }

  async function cancelTask(runId: string) {
    const response = await request({ type: "AI_CANCEL_AGENT", runId });
    if (!response.ok) setStatus(response.error);
    else setStatus("Cancellation requested…");
  }

  async function cancelAgent() {
    if (!activeRunId) return;
    await cancelTask(activeRunId);
  }
  async function resumeTask(task: AgentTaskSummary) {
    if (busy) return;
    if (!endpoint.trim() || !model.trim() || !apiKey.trim()) { setShowSettings(true); setStatus("Configure your AI provider before resuming a task."); return; }
    const parsed = new URL(endpoint.trim());
    const local = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" && !local) { setStatus("Use HTTPS for remote providers or HTTP for a local model."); return; }
    const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
    if (!granted) { setStatus("Provider permission was not granted. No resume request was sent."); return; }
    const newRunId = crypto.randomUUID();
    const userMessage: ChatMessage = { id: crypto.randomUUID(), role: "user", content: "Continue task: " + task.task, createdAt: new Date().toISOString() };
    const nextMessages = [...messages, userMessage];
    await persistMessages(nextMessages);
    setBusy(true); setActiveRunId(newRunId); setStatus("Inspecting current browser state and recovering the task…");
    try {
      const result = await request({ type: "AI_RESUME_AGENT", taskId: task.id, newRunId, endpoint: endpoint.trim(), model: model.trim(), apiKey, history: nextMessages.slice(-12).map((item) => ({ role: item.role, content: item.content })) });
      if (!result.ok) throw new Error(result.error);
      if (Array.isArray(result.data) || !("rounds" in result.data) || !("runs" in result.data)) throw new Error("The resumed agent returned an invalid result.");
      const agent = result.data as AgentRun;
      const lastRun = agent.runs[agent.runs.length - 1];
      const summary = [...agent.runs.map((item, index) => "Round " + (index + 1) + ": " + item.status + " · " + item.steps.length + " page actions"), ...agent.browserOperations.map((item) => "Browser operation: " + item)].join("\n");
      await persistMessages([...nextMessages, { id: crypto.randomUUID(), role: "assistant", content: [agent.response, summary ? "Execution summary\n" + summary : ""].filter(Boolean).join("\n\n"), createdAt: new Date().toISOString(), ...(lastRun ? { run: lastRun } : {}) }]);
      await refreshAgentTasks();
      setStatus(agent.status === "completed" ? "Recovered task completed." : "Recovered task partially completed.");
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The task could not be resumed.";
      await persistMessages([...nextMessages, { id: crypto.randomUUID(), role: "assistant", content: "Unable to resume that task. " + detail, createdAt: new Date().toISOString() }]);
      setStatus("Task recovery failed");
    } finally { setBusy(false); setActiveRunId(null); setPendingApproval(null); void refreshActiveTab(); void refreshAgentTasks(); }
  }
  async function newChat() {
    await persistMessages([]);
    setStatus("New conversation");
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-mark">O</div>
        <div className="brand-copy"><strong>OmniBrowse</strong><span>AI browser assistant</span></div>
        <button className="icon-button" title="New conversation" aria-label="New conversation" onClick={() => void newChat()}>＋</button>
        <button className={`icon-button ${showSettings ? "active" : ""}`} title="Settings" aria-label="Settings" onClick={() => setShowSettings((value) => !value)}>⚙</button>
      </header>

      {showSettings && <section className="settings-panel">
        <div className="settings-title"><strong>AI provider</strong><span>API key is kept in session storage</span></div>
        <label>API endpoint<input value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://openrouter.ai/api/v1" /></label>
        <label>Model ID<input value={model} onChange={(event) => setModel(event.target.value)} placeholder="provider/model-name" /></label>
        <label>API key<input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="Provider API key" autoComplete="new-password" /></label>
        <div className="permission-row"><span>Browser downloads</span><button type="button" onClick={() => void enableDownloads()}>{downloadsEnabled ? "Enabled" : "Enable downloads"}</button></div>
        <div className="bridge-panel">
          <div className="permission-row"><span>Local workspace</span><span>{workspaceStatus.selected ? workspaceStatus.permission || "permission needed" : "Not selected"}</span></div>
          {workspaceStatus.selected && <small>Folder: {workspaceStatus.name}</small>}
          <div className="bridge-actions"><button type="button" onClick={() => void chooseWorkspaceFolder()}>{workspaceStatus.selected ? "Change folder" : "Choose folder"}</button>{workspaceStatus.selected && workspaceStatus.permission !== "granted" && <button type="button" onClick={() => void authorizeWorkspace()}>Grant access</button>}</div>
          <small>Agent file tools are confined to this folder. Text reads and writes are limited to 1 MB. File writes and deletions require approval.</small>
        </div>
        <div className="bridge-panel">
          <div className="permission-row"><span>External agent bridge (REST + MCP)</span><span>{bridgeStatus.connected ? "Connected" : "Disconnected"}</span></div>
          {bridgeStatus.connected && <><input readOnly value={bridgeStatus.endpoint || ""} aria-label="Bridge endpoint" /><input readOnly type="password" value={bridgeStatus.token || ""} aria-label="Bridge token" /><div className="bridge-actions"><button type="button" onClick={() => void copyBridgeDetails()}>Copy connection details</button><button type="button" onClick={() => void disconnectExternalBridge()}>Disconnect</button></div></>}
          {!bridgeStatus.connected && <button type="button" className="bridge-connect" onClick={() => void connectExternalBridge()}>Connect external agent bridge</button>}
          <small>Install apps/native-host first. This exposes a token-protected loopback REST API and MCP Streamable HTTP endpoint at /mcp.</small>
        </div>
        <button className="save-settings" onClick={() => void saveSettings()}>{settingsSaved ? "Saved" : "Save provider settings"}</button>
      </section>}

      <div className="active-context">
        <span className="context-dot" />
        <div><strong>{activeTab?.title || "No active page"}</strong><span>{activeTab?.url || "Open a website to get started"}</span></div>
      </div>

      {recoverableTasks.some((task) => ["running", "awaiting-approval"].includes(task.status)) && <section className="recovery-notice" role="status">
        <strong>Active agent tasks</strong>
        {recoverableTasks.filter((task) => ["running", "awaiting-approval"].includes(task.status)).slice(0, 5).map((task) => <div className="recovery-run" key={task.id}>
          <small>{task.task}</small>
          <small>{task.status} · {task.lastEvent}</small>
          <button className="resume-task" onClick={() => void cancelTask(task.id)}>Stop task</button>
        </div>)}
      </section>}

      {recoverableTasks.some((task) => ["interrupted", "partial", "failed", "cancelled"].includes(task.status)) && <section className="recovery-notice" role="status">
        <strong>Recoverable agent tasks</strong>
        <span>Continue from the saved checkpoint. OmniBrowse will inspect the current page and re-plan; it will not replay uncertain actions.</span>
        {recoverableTasks.filter((task) => ["interrupted", "partial", "failed", "cancelled"].includes(task.status)).slice(0, 5).map((task) => <div className="recovery-run" key={task.id}>
          <small>{task.task}</small>
          <small>{task.status} · checkpoint {task.checkpoint} · {task.lastEvent}</small>
          <button className="resume-task" disabled={busy} onClick={() => void resumeTask(task)}>Continue from current browser state</button>
        </div>)}
      </section>}

      {interruptedRuns.length > 0 && <section className="recovery-notice" role="status">
        <strong>{interruptedRuns.length} interrupted agent run(s) detected</strong>
        <span>An earlier run stopped unexpectedly. Its last in-flight action may have completed. OmniBrowse will not replay uncertain actions automatically.</span>
        {interruptedRuns.slice(0, 3).map((run) => <div className="recovery-run" key={run.id}>
          <small>{run.task} · {new Date(run.updatedAt).toLocaleString()}</small>
          {run.plans?.map((plan) => <small key={plan.round}>Round {plan.round}: {plan.steps.map((step) => step.kind).join(" → ") || "no page steps"}{plan.browserOperations.length ? " · " + plan.browserOperations.map((item) => item.kind).join(", ") : ""}</small>)}
        </div>)}
      </section>}

      {pendingApproval && <section className="approval-panel" role="alertdialog" aria-live="assertive">
        <div className="approval-heading"><strong>Approval required</strong><span className={pendingApproval.risk}>{pendingApproval.risk}</span></div>
        <p>{pendingApproval.reason}</p>
        <small>Action: {pendingApproval.action}{pendingApproval.targetLabel ? " · " + pendingApproval.targetLabel : ""}</small>
        <div className="approval-actions"><button onClick={() => void decideApproval(false)}>Reject</button><button onClick={() => void decideApproval(true)}>Approve once</button></div>
      </section>}

      <section className="conversation" aria-live="polite">
        {messages.length === 0 ? <div className="welcome">
          <div className="welcome-mark">O</div>
          <h1>What can I help you do?</h1>
          <p>Ask me to find information, work with webpages, extract data, or automate browser tasks.</p>
          <div className="suggestions">
            <button onClick={() => setInput("Summarise the current webpage and identify its key points.")}>Summarise this page</button>
            <button onClick={() => setInput("Find the main information on this page and extract the important figures.")}>Extract key information</button>
          </div>
        </div> : messages.map((message) => <article className={`message ${message.role}`} key={message.id}>
          <div className="message-avatar">{message.role === "user" ? "Y" : "O"}</div>
          <div className="message-body">
            <div className="message-heading"><strong>{message.role === "user" ? "You" : "OmniBrowse"}</strong><time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></div>
            <p>{message.content}</p>
            {message.run && <details className="execution-details"><summary>Execution details · {message.run.steps.length} actions</summary>
              <ol>{message.run.steps.map((step) => <li key={step.stepId}><span>{step.stepId}</span><b className={step.status}>{step.status}</b>{step.error && <small>{step.error}</small>}</li>)}</ol>
            </details>}
            {message.tabTitle && <small className="message-source">Page: {message.tabTitle}</small>}
          </div>
        </article>)}
        {busy && <div className="thinking"><span className="loader" /><span>{status}</span></div>}
        <div ref={endRef} />
      </section>

      <footer className="composer-area">
        <form className="composer" onSubmit={(event) => void sendMessage(event)}>
          <textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(event as unknown as React.FormEvent); }
          }} placeholder="Message OmniBrowse…" rows={2} disabled={busy} />
          {busy && <button type="button" className="cancel-run" onClick={() => void cancelAgent()} aria-label="Stop agent">■</button>}
          <button type="submit" disabled={busy || !input.trim()} aria-label="Send message">{busy ? "…" : "↑"}</button>
        </form>
        <div className="composer-meta"><span>{status}</span><span>OmniBrowse can make mistakes. Review important actions.</span></div>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><SidePanel /></React.StrictMode>);
