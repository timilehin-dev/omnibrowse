import React from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

function Popup() {
  const [status, setStatus] = React.useState("Checking active tab…");
  const [pageTitle, setPageTitle] = React.useState("");

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id) {
        if (!cancelled) setStatus("No active tab found.");
        return;
      }
      try {
        const response = await chrome.tabs.sendMessage(tab.id, { type: "PAGE_GET_SNAPSHOT" });
        if (!cancelled && response?.ok) {
          setPageTitle(response.snapshot.title);
          setStatus("Connected to the active page.");
        } else if (!cancelled) {
          setStatus("Page is not available for inspection.");
        }
      } catch {
        if (!cancelled) setStatus("Open a regular website to begin.");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  return (
    <main>
      <header>
        <div className="mark">O</div>
        <div><h1>OmniBrowse</h1><p>Local browser automation</p></div>
        <span className="status-dot" aria-label="Extension ready" />
      </header>
      <section className="card">
        <span className="eyebrow">BROWSER STATUS</span>
        <p className="status">{status}</p>
        {pageTitle && <p className="page-title">{pageTitle}</p>}
      </section>
      <section className="card muted">
        <span className="eyebrow">NEXT</span>
        <p>The command centre and local AI provider configuration are coming in the next milestone.</p>
      </section>
      <footer>OmniBrowse · Local-first by design</footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><Popup /></React.StrictMode>);
