import React from "react";
import { createRoot } from "react-dom/client";
import type { BrowserRequest, BrowserResponse, PageSnapshot, TabSummary } from "../shared/messages";
import "./style.css";

async function request(message: BrowserRequest): Promise<BrowserResponse> {
  return chrome.runtime.sendMessage(message) as Promise<BrowserResponse>;
}

function Popup() {
  const [status, setStatus] = React.useState("Connecting to Chrome…");
  const [tabs, setTabs] = React.useState<TabSummary[]>([]);
  const [activeTab, setActiveTab] = React.useState<TabSummary | null>(null);
  const [snapshot, setSnapshot] = React.useState<PageSnapshot | null>(null);
  const [url, setUrl] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setBusy(true);
    try {
      const [tabResult, activeResult] = await Promise.all([
        request({ type: "BROWSER_GET_TABS" }),
        request({ type: "BROWSER_GET_ACTIVE_TAB" })
      ]);
      if (!tabResult.ok || !Array.isArray(tabResult.data)) throw new Error(!tabResult.ok ? tabResult.error : "Unable to list tabs.");
      if (!activeResult.ok || Array.isArray(activeResult.data) || !("id" in activeResult.data)) {
        throw new Error(!activeResult.ok ? activeResult.error : "Unable to find active tab.");
      }
      const currentTab = activeResult.data;
      setTabs(tabResult.data);
      setActiveTab(currentTab);
      setUrl(currentTab.url);
      const pageResult = await request({ type: "BROWSER_GET_SNAPSHOT", tabId: currentTab.id });
      if (pageResult.ok && !Array.isArray(pageResult.data) && "interactiveElements" in pageResult.data) {
        setSnapshot(pageResult.data);
        setStatus("Connected to the active page.");
      } else {
        setSnapshot(null);
        setStatus(!pageResult.ok ? pageResult.error : "Page inspection is unavailable.");
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unable to connect to Chrome.");
    } finally {
      setBusy(false);
    }
  }, []);

  React.useEffect(() => { void refresh(); }, [refresh]);

  async function runTabCommand(message: BrowserRequest, successMessage: string) {
    setBusy(true);
    const result = await request(message);
    await refresh();
    if (!result.ok) setStatus(result.error);
    else setStatus(successMessage);
  }

  async function navigate(event: React.FormEvent) {
    event.preventDefault();
    if (!url.trim()) return;
    const target = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
    await runTabCommand({
      type: "BROWSER_NAVIGATE",
      ...(activeTab ? { tabId: activeTab.id } : {}),
      url: target
    }, "Navigation requested. Refresh page details after it loads.");
  }

  async function createTab() {
    await runTabCommand({ type: "BROWSER_CREATE_TAB" }, "New tab created.");
  }

  async function selectTab(tabId: number) {
    await runTabCommand({ type: "BROWSER_ACTIVATE_TAB", tabId }, "Tab activated.");
  }

  async function closeTab(tabId: number) {
    await runTabCommand({ type: "BROWSER_CLOSE_TAB", tabId }, "Tab closed.");
  }

  return (
    <main>
      <header>
        <div className="mark">O</div>
        <div><h1>OmniBrowse</h1><p>Browser control engine</p></div>
        <span className="status-dot" aria-label="Extension ready" />
      </header>

      <section className="card">
        <div className="section-heading"><span className="eyebrow">ACTIVE PAGE</span><button onClick={() => void refresh()} disabled={busy}>Refresh</button></div>
        <p className="status">{status}</p>
        {activeTab && <p className="page-title">{activeTab.title}</p>}
        <div className="navigation-controls">
          <button aria-label="Go back" title="Go back" disabled={busy || !activeTab} onClick={() => activeTab && void runTabCommand({ type: "BROWSER_GO_BACK", tabId: activeTab.id }, "Moved back one page.")}>←</button>
          <button aria-label="Go forward" title="Go forward" disabled={busy || !activeTab} onClick={() => activeTab && void runTabCommand({ type: "BROWSER_GO_FORWARD", tabId: activeTab.id }, "Moved forward one page.")}>→</button>
          <button aria-label="Reload tab" title="Reload tab" disabled={busy || !activeTab} onClick={() => activeTab && void runTabCommand({ type: "BROWSER_RELOAD_TAB", tabId: activeTab.id }, "Page reload requested.")}>↻</button>
        </div>
        <form onSubmit={navigate} className="navigate-form">
          <input aria-label="Navigate to URL" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="Enter a website address" />
          <button type="submit" disabled={busy}>Go</button>
        </form>
        {snapshot && <p className="meta">{snapshot.interactiveElements.length} interactive elements detected</p>}
      </section>

      <section className="card">
        <div className="section-heading">
          <span className="eyebrow">OPEN TABS ({tabs.length})</span>
          <button onClick={() => void createTab()} disabled={busy}>+ New tab</button>
        </div>
        <div className="tab-list">
          {tabs.map((tab) => (
            <div className={`tab-row ${tab.active ? "selected" : ""}`} key={tab.id}>
              <button className="tab-select" onClick={() => void selectTab(tab.id)} title={tab.url}>
                <span className="tab-title">{tab.title || "Untitled tab"}</span>
                <span className="tab-url">{tab.url}</span>
              </button>
              <button className="tab-close" onClick={() => void closeTab(tab.id)} aria-label={`Close ${tab.title}`}>×</button>
            </div>
          ))}
        </div>
      </section>

      <section className="card muted">
        <span className="eyebrow">PAGE INTELLIGENCE</span>
        {snapshot ? (
          <>
            <p className="status">{snapshot.interactiveElements.length} interactive elements</p>
            <ul className="element-list">
              {snapshot.interactiveElements.slice(0, 8).map((element) => (
                <li key={element.index}>
                  <span>{element.tag}{element.role ? ` · ${element.role}` : ""}</span>
                  <span>{element.label || "Unlabelled element"}</span>
                </li>
              ))}
            </ul>
          </>
        ) : <p>Open a regular website to inspect its page structure.</p>}
      </section>
      <footer>OmniBrowse · Local-first by design</footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><Popup /></React.StrictMode>);
