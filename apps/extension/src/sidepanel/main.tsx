import React from "react";
import { createRoot } from "react-dom/client";
import type { BrowserRequest, BrowserResponse, TabSummary, WorkflowRunResult, WorkflowStep } from "../shared/messages";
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
type Draft = { id: string; name: string; steps: WorkflowStep[]; updatedAt: string };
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
function isDraft(value: unknown): value is Draft {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string"
    && "name" in value && typeof value.name === "string" && "steps" in value && Array.isArray(value.steps);
}
function formatRun(result: WorkflowRunResult): string {
  const lines = result.steps.map((step) => {
    if (step.status === "failed") return `• ${step.stepId}: failed. ${step.error || "No details returned."}`;
    if (step.status === "skipped") return `• ${step.stepId}: skipped.`;
    return `• ${step.stepId}: completed.`;
  });
  const values = Object.entries(result.variables);
  if (values.length) {
    lines.push("", "Results:");
    for (const [key, value] of values) lines.push(`• ${key}: ${String(value).slice(0, 2500)}`);
  }
  return `${result.status === "completed" ? "Task completed." : result.status === "cancelled" ? "Task cancelled." : "Task finished with errors."}\n\n${lines.join("\n")}`;
}

function SidePanel() {
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [input, setInput] = React.useState("");
  const [activeTab, setActiveTab] = React.useState<TabSummary | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState("Ready");
  const [showSettings, setShowSettings] = React.useState(false);
  const [endpoint, setEndpoint] = React.useState("");
  const [model, setModel] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [settingsSaved, setSettingsSaved] = React.useState(false);
  const endRef = React.useRef<HTMLDivElement>(null);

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
    void chrome.storage.local.get([CHAT_KEY, ENDPOINT_KEY, MODEL_KEY]).then((stored) => {
      const history = stored[CHAT_KEY];
      if (Array.isArray(history)) setMessages(history as ChatMessage[]);
      if (typeof stored[ENDPOINT_KEY] === "string") setEndpoint(stored[ENDPOINT_KEY] as string);
      if (typeof stored[MODEL_KEY] === "string") setModel(stored[MODEL_KEY] as string);
    });
    void chrome.storage.session.get(KEY_SESSION_KEY).then((stored) => {
      if (typeof stored[KEY_SESSION_KEY] === "string") setApiKey(stored[KEY_SESSION_KEY] as string);
    });
    void refreshActiveTab();
    const onActivated = () => void refreshActiveTab();
    const onUpdated = (tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (tab.active && (change.url || change.title || change.status === "complete")) void refreshActiveTab();
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, [refreshActiveTab]);

  React.useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, busy]);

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
    await persistMessages(nextMessages);
    setInput("");
    setBusy(true);
    setStatus("Understanding the task and inspecting the active page…");
    try {
      const history = nextMessages.slice(-12).map((item) => ({
        role: item.role,
        content: item.role === "user" ? `[Browser tab: ${item.tabTitle || "unknown"} | ${item.tabUrl || "unknown"}]\n${item.content}` : item.content
      }));
      const planned = await request({
        type: "AI_DRAFT_WORKFLOW", tabId: activeTab.id, endpoint: endpoint.trim(),
        model: model.trim(), apiKey, instruction, history, chatMode: true
      });
      if (!planned.ok) throw new Error(planned.error);
      if (Array.isArray(planned.data) || !isDraft(planned.data)) throw new Error("The AI returned an invalid task plan.");

      const plannedDraft = planned.data as Draft & { response?: string };
      if (plannedDraft.steps.length === 0) {
        const assistantMessage: ChatMessage = {
          id: crypto.randomUUID(), role: "assistant",
          content: plannedDraft.response || "I can help with that.",
          createdAt: new Date().toISOString(), tabTitle: activeTab.title, tabUrl: activeTab.url
        };
        await persistMessages([...nextMessages, assistantMessage]);
        setStatus("Response ready");
        return;
      }

      setStatus(`Executing ${plannedDraft.steps.length} browser actions…`);
      const executed = await request({
        type: "BROWSER_RUN_WORKFLOW",
        tabId: activeTab.id,
        runId: `chat-${crypto.randomUUID()}`,
        steps: plannedDraft.steps
      });
      if (!executed.ok) throw new Error(executed.error);
      if (Array.isArray(executed.data) || !("runId" in executed.data)) throw new Error("Chrome returned an invalid execution result.");
      const run = executed.data as WorkflowRunResult;
      const assistantMessage: ChatMessage = {
        id: crypto.randomUUID(), role: "assistant", content: [plannedDraft.response, formatRun(run)].filter(Boolean).join("\n\n"),
        createdAt: new Date().toISOString(), tabTitle: activeTab.title, tabUrl: activeTab.url, run
      };
      await persistMessages([...nextMessages, assistantMessage]);
      setStatus(run.status === "completed" ? "Task completed" : `Task ${run.status}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The task could not be completed.";
      await persistMessages([...nextMessages, {
        id: crypto.randomUUID(), role: "assistant", content: `I couldn't complete that task. ${message}`,
        createdAt: new Date().toISOString(), tabTitle: activeTab.title, tabUrl: activeTab.url
      }]);
      setStatus("Task failed");
    } finally {
      setBusy(false);
      void refreshActiveTab();
    }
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
        <button className="save-settings" onClick={() => void saveSettings()}>{settingsSaved ? "Saved" : "Save provider settings"}</button>
      </section>}

      <div className="active-context">
        <span className="context-dot" />
        <div><strong>{activeTab?.title || "No active page"}</strong><span>{activeTab?.url || "Open a website to get started"}</span></div>
      </div>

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
          <button type="submit" disabled={busy || !input.trim()} aria-label="Send message">{busy ? "…" : "↑"}</button>
        </form>
        <div className="composer-meta"><span>{status}</span><span>OmniBrowse can make mistakes. Review important actions.</span></div>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><SidePanel /></React.StrictMode>);
