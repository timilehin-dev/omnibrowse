import React from "react";
import { createRoot } from "react-dom/client";
import type { BrowserRequest, BrowserResponse, PageAction, PageSnapshot, TabSummary, WorkflowRunResult, WorkflowStep } from "../shared/messages";
import { createWorkflowExport, parseWorkflowExport } from "../shared/workflow-io";
import "./style.css";

type SavedWorkflow = { id: string; name: string; steps: WorkflowStep[]; updatedAt: string };
const WORKFLOW_STORAGE_KEY = "omnibrowse.savedWorkflows";
const WORKFLOW_HISTORY_KEY = "omnibrowse.workflowHistory";
type WorkflowHistoryItem = { id: string; workflowName: string; pageTitle: string; status: WorkflowRunResult["status"]; finishedAt: string; result: WorkflowRunResult };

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
  const [workflowResult, setWorkflowResult] = React.useState<WorkflowRunResult | null>(null);
  const [savedWorkflows, setSavedWorkflows] = React.useState<SavedWorkflow[]>([]);
  const [workflowName, setWorkflowName] = React.useState("My workflow");
  const [draftSteps, setDraftSteps] = React.useState<WorkflowStep[]>([]);
  const [actionKind, setActionKind] = React.useState<"click" | "type" | "select" | "wait" | "scroll" | "extract">("click");
  const [targetRef, setTargetRef] = React.useState("");
  const [actionValue, setActionValue] = React.useState("");
  const [extractField, setExtractField] = React.useState<"page-title" | "page-text" | "url" | "text" | "value" | "href">("page-title");
  const [saveAs, setSaveAs] = React.useState("result");
  const [waitCondition, setWaitCondition] = React.useState<"text-present" | "url-contains" | "element-visible" | "element-hidden">("text-present");
  const [selectedWorkflowId, setSelectedWorkflowId] = React.useState("");
  const [editingStepId, setEditingStepId] = React.useState("");
  const [workflowHistory, setWorkflowHistory] = React.useState<WorkflowHistoryItem[]>([]);
  const [aiEndpoint, setAiEndpoint] = React.useState("");
  const [aiModel, setAiModel] = React.useState("");
  const [aiApiKey, setAiApiKey] = React.useState("");
  const [aiInstruction, setAiInstruction] = React.useState("");
  const [aiGenerating, setAiGenerating] = React.useState(false);
  const [aiDraftReady, setAiDraftReady] = React.useState(false);
  const importFileRef = React.useRef<HTMLInputElement>(null);

  const refresh = React.useCallback(async () => {
    setBusy(true);
    try {
      const [tabResult, activeResult] = await Promise.all([
        request({ type: "BROWSER_GET_TABS" }),
        request({ type: "BROWSER_GET_ACTIVE_TAB" })
      ]);
      if (!tabResult.ok || !Array.isArray(tabResult.data)) throw new Error(!tabResult.ok ? tabResult.error : "Unable to list tabs.");
      if (!activeResult.ok || Array.isArray(activeResult.data) || !("id" in activeResult.data) || typeof activeResult.data.id !== "number" || !("title" in activeResult.data) || !("url" in activeResult.data)) {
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

  React.useEffect(() => {
    void chrome.storage.local.get(["omnibrowse.aiEndpoint", "omnibrowse.aiModel"]).then((stored) => {
      if (typeof stored["omnibrowse.aiEndpoint"] === "string") setAiEndpoint(stored["omnibrowse.aiEndpoint"] as string);
      if (typeof stored["omnibrowse.aiModel"] === "string") setAiModel(stored["omnibrowse.aiModel"] as string);
    });
    void refresh();
    void chrome.storage.local.get(WORKFLOW_STORAGE_KEY).then((stored) => {
      const items = stored[WORKFLOW_STORAGE_KEY];
      if (Array.isArray(items)) setSavedWorkflows(items as SavedWorkflow[]);
      return chrome.storage.local.get(WORKFLOW_HISTORY_KEY);
    }).then((stored) => {
      const items = stored[WORKFLOW_HISTORY_KEY];
      if (Array.isArray(items)) setWorkflowHistory(items as WorkflowHistoryItem[]);
    });
  }, [refresh]);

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

  async function runWorkflowSmokeTest() {
    if (!activeTab) return;
    setBusy(true);
    setWorkflowResult(null);
    setStatus("Running live workflow test…");
    const steps: WorkflowStep[] = [
      { id: "read-title", label: "Extract page title", action: { kind: "extract", field: "page-title" }, saveAs: "pageTitle" },
      { id: "read-url", label: "Extract page URL", action: { kind: "extract", field: "url" }, saveAs: "pageUrl" },
      { id: "reuse-url", label: "Reuse URL variable in a wait condition", action: { kind: "wait", condition: "url-contains", value: "{{variables.pageUrl}}", timeoutMs: 3000 } },
      { id: "read-page", label: "Extract page text", action: { kind: "extract", field: "page-text" }, saveAs: "pageText" }
    ];
    try {
      const response = await request({
        type: "BROWSER_RUN_WORKFLOW",
        tabId: activeTab.id,
        runId: `popup-smoke-${Date.now()}`,
        steps
      });
      if (!response.ok) throw new Error(response.error);
      if (Array.isArray(response.data) || !("runId" in response.data)) {
        throw new Error("Chrome returned an unexpected workflow response.");
      }
      setWorkflowResult(response.data as WorkflowRunResult);
      setStatus(response.data.status === "completed" ? "Live workflow completed successfully." : `Live workflow ${response.data.status}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "The live workflow test failed.");
    } finally {
      setBusy(false);
    }
  }


  async function generateAiWorkflow() {
    if (!activeTab || !snapshot) { setStatus("Open a regular website and refresh page intelligence first."); return; }
    if (!aiEndpoint.trim() || !aiModel.trim() || !aiApiKey.trim() || !aiInstruction.trim()) {
      setStatus("Enter the endpoint, model, API key and browser task.");
      return;
    }
    let origin: string;
    try {
      const parsed = new URL(aiEndpoint.trim());
      origin = parsed.origin;
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
        throw new Error("Use HTTPS for remote providers or HTTP for a local model.");
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Enter a valid provider endpoint.");
      return;
    }
    setAiGenerating(true);
    setStatus("Requesting permission to contact the AI provider…");
    try {
      const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
      if (!granted) throw new Error("Provider access was not granted. No request was sent.");
      await chrome.storage.local.set({ "omnibrowse.aiEndpoint": aiEndpoint.trim(), "omnibrowse.aiModel": aiModel.trim() });
      setStatus("Generating a workflow draft…");
      const response = await request({
        type: "AI_DRAFT_WORKFLOW",
        tabId: activeTab.id,
        endpoint: aiEndpoint.trim(),
        model: aiModel.trim(),
        apiKey: aiApiKey,
        instruction: aiInstruction.trim()
      });
      if (!response.ok) throw new Error(response.error);
      if (Array.isArray(response.data) || !("steps" in response.data) || !("name" in response.data)) {
        throw new Error("The AI provider returned an unexpected workflow draft.");
      }
      const generated = response.data as { id: string; name: string; steps: WorkflowStep[]; updatedAt: string };
      setWorkflowName(generated.name);
      setDraftSteps(generated.steps);
      setSelectedWorkflowId("");
      setEditingStepId("");
      setWorkflowResult(null);
      setAiDraftReady(true);
      setStatus(`Draft generated with ${generated.steps.length} steps. Review each step before saving or running.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unable to generate the workflow.");
    } finally {
      setAiGenerating(false);
    }
  }

  function addWorkflowStep() {
    const id = `step-${Date.now()}-${draftSteps.length}`;
    let action: PageAction;
    if (actionKind === "extract") {
      if (["page-title", "page-text", "url"].includes(extractField)) action = { kind: "extract", field: extractField as "page-title" | "page-text" | "url" };
      else {
        if (!targetRef.trim()) { setStatus("Enter an element reference for this extraction."); return; }
        action = { kind: "extract", field: extractField as "text" | "value" | "href", elementRef: targetRef.trim() };
      }
    } else if (actionKind === "wait") {
      if ((waitCondition === "text-present" || waitCondition === "url-contains") && !actionValue.trim()) { setStatus("Enter the text or URL fragment to wait for."); return; }
      if ((waitCondition === "element-visible" || waitCondition === "element-hidden") && !targetRef.trim()) { setStatus("Enter an element reference for this wait condition."); return; }
      action = { kind: "wait", condition: waitCondition, ...((waitCondition === "element-visible" || waitCondition === "element-hidden") ? { elementRef: targetRef.trim() } : { value: actionValue, timeoutMs: 5000 }) };
    } else {
      if (!targetRef.trim()) { setStatus("Enter an element reference. Use the refs shown in Page Intelligence."); return; }
      if (actionKind === "click") action = { kind: "click", elementRef: targetRef.trim() };
      else if (actionKind === "type") {
        if (!actionValue) { setStatus("Enter the text to type."); return; }
        action = { kind: "type", elementRef: targetRef.trim(), value: actionValue, clearFirst: true };
      } else if (actionKind === "select") {
        if (!actionValue) { setStatus("Enter the option value to select."); return; }
        action = { kind: "select", elementRef: targetRef.trim(), value: actionValue };
      } else action = { kind: "scroll", direction: actionValue === "up" ? "up" : "down", amount: 500, elementRef: targetRef.trim() };
    }
    const nextStep: WorkflowStep = {
      id: editingStepId || id,
      label: actionKind === "extract" ? `Extract ${extractField}` : actionKind === "wait" ? `Wait: ${waitCondition}` : `${actionKind} action`,
      action,
      ...(actionKind === "extract" ? { saveAs: saveAs.trim() || "result" } : {})
    };
    setDraftSteps((items) => editingStepId
      ? items.map((item) => item.id === editingStepId ? nextStep : item)
      : [...items, nextStep]);
    setEditingStepId("");
    setStatus(editingStepId ? "Workflow step updated." : "Step added to the workflow.");
    setActionValue("");
  }

  function editWorkflowStep(step: WorkflowStep) {
    setEditingStepId(step.id);
    const action = step.action;
    setTargetRef("elementRef" in action ? action.elementRef || "" : "");
    if (action.kind === "extract") {
      if (action.field === "attribute") {
        setStatus("Attribute extraction editing is not yet available in the popup.");
        setEditingStepId("");
        return;
      }
      setActionKind("extract");
      setExtractField(action.field);
      setSaveAs(step.saveAs || "result");
      setActionValue("");
    } else if (action.kind === "wait") {
      setActionKind("wait");
      setWaitCondition(action.condition);
      setActionValue(action.value || "");
    } else if (action.kind === "click") {
      setActionKind("click");
      setActionValue("");
    } else if (action.kind === "type" || action.kind === "select") {
      setActionKind(action.kind);
      setActionValue(action.value);
    } else if (action.kind === "scroll") {
      setActionKind("scroll");
      setActionValue(action.direction);
    } else {
      setStatus("This action type cannot yet be edited in the popup.");
      setEditingStepId("");
      return;
    }
    setStatus(`Editing step: ${step.label || step.id}`);
  }

  function duplicateWorkflow() {
    if (!selectedWorkflowId) return;
    const source = savedWorkflows.find((item) => item.id === selectedWorkflowId);
    if (!source) return;
    const duplicate: SavedWorkflow = {
      ...source,
      id: `workflow-${Date.now()}`,
      name: `${source.name} (copy)`,
      steps: source.steps.map((step, index) => ({ ...step, id: `step-${Date.now()}-${index}`, action: { ...step.action } as PageAction })),
      updatedAt: new Date().toISOString()
    };
    const next = [...savedWorkflows, duplicate];
    void chrome.storage.local.set({ [WORKFLOW_STORAGE_KEY]: next });
    setSavedWorkflows(next);
    setSelectedWorkflowId(duplicate.id);
    setWorkflowName(duplicate.name);
    setDraftSteps(duplicate.steps);
    setStatus("Workflow duplicated.");
  }

  function exportWorkflows(scope: "selected" | "all") {
    const workflows = scope === "selected"
      ? savedWorkflows.filter((item) => item.id === selectedWorkflowId)
      : savedWorkflows;
    if (workflows.length === 0) {
      setStatus(scope === "selected" ? "Select a saved workflow to export." : "There are no saved workflows to export.");
      return;
    }
    const payload = createWorkflowExport(workflows);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = scope === "selected" ? "omnibrowse-workflow.json" : "omnibrowse-workflows.json";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
    setStatus(`Exported ${workflows.length} workflow${workflows.length === 1 ? "" : "s"} as JSON.`);
  }

  async function importWorkflows(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 1_000_000) throw new Error("Import file is too large. Maximum size is 1 MB.");
      const parsed: unknown = JSON.parse(await file.text());
      const imported = parseWorkflowExport(parsed);
      const existingIds = new Set(savedWorkflows.map((item) => item.id));
      const existingNames = new Set(savedWorkflows.map((item) => item.name.toLowerCase()));
      const prepared = imported.map((workflow) => {
        const id = existingIds.has(workflow.id) ? `workflow-import-${crypto.randomUUID()}` : workflow.id;
        existingIds.add(id);
        let name = workflow.name;
        let suffix = 1;
        while (existingNames.has(name.toLowerCase())) {
          name = `${workflow.name} (imported ${suffix})`;
          suffix += 1;
        }
        existingNames.add(name.toLowerCase());
        return { ...workflow, id, name, updatedAt: new Date().toISOString() };
      });
      const next = [...savedWorkflows, ...prepared];
      await chrome.storage.local.set({ [WORKFLOW_STORAGE_KEY]: next });
      setSavedWorkflows(next);
      const first = prepared[0];
      if (first) {
        setSelectedWorkflowId(first.id);
        setWorkflowName(first.name);
        setDraftSteps(first.steps);
        setEditingStepId("");
      }
      setStatus(`Imported ${prepared.length} workflow${prepared.length === 1 ? "" : "s"}. Review them before running.`);
    } catch (error) {
      setStatus(error instanceof Error ? `Import failed: ${error.message}` : "Import failed: invalid JSON file.");
    } finally {
      event.target.value = "";
    }
  }

  async function saveWorkflow() {
    if (!workflowName.trim() || draftSteps.length === 0) { setStatus("Give the workflow a name and add at least one step."); return; }
    const workflow: SavedWorkflow = { id: selectedWorkflowId || `workflow-${Date.now()}`, name: workflowName.trim(), steps: draftSteps, updatedAt: new Date().toISOString() };
    const next = [...savedWorkflows.filter((item) => item.id !== workflow.id), workflow];
    await chrome.storage.local.set({ [WORKFLOW_STORAGE_KEY]: next });
    setSavedWorkflows(next);
    setSelectedWorkflowId(workflow.id);
    setStatus("Workflow saved locally in Chrome.");
  }

  function loadWorkflow(id: string) {
    setSelectedWorkflowId(id);
    const workflow = savedWorkflows.find((item) => item.id === id);
    if (!workflow) return;
    setWorkflowName(workflow.name);
    setDraftSteps(workflow.steps);
    setWorkflowResult(null);
  }

  async function deleteWorkflow() {
    if (!selectedWorkflowId) return;
    const next = savedWorkflows.filter((item) => item.id !== selectedWorkflowId);
    await chrome.storage.local.set({ [WORKFLOW_STORAGE_KEY]: next });
    setSavedWorkflows(next);
    setSelectedWorkflowId("");
    setWorkflowName("My workflow");
    setDraftSteps([]);
    setStatus("Saved workflow deleted.");
  }

  async function runSavedWorkflow() {
    if (!activeTab || draftSteps.length === 0) return;
    const runId = `workflow-run-${Date.now()}`;
    setBusy(true);
    setWorkflowResult(null);
    setStatus("Executing workflow on the active tab…");
    try {
      const response = await request({ type: "BROWSER_RUN_WORKFLOW", tabId: activeTab.id, runId, steps: draftSteps });
      if (!response.ok) throw new Error(response.error);
      if (Array.isArray(response.data) || !("runId" in response.data)) throw new Error("Unexpected workflow response.");
      const completed = response.data as WorkflowRunResult;
      setWorkflowResult(completed);
      const historyItem: WorkflowHistoryItem = {
        id: completed.runId,
        workflowName: workflowName.trim() || "Untitled workflow",
        pageTitle: activeTab.title,
        status: completed.status,
        finishedAt: completed.finishedAt,
        result: completed
      };
      const nextHistory = [historyItem, ...workflowHistory].slice(0, 20);
      await chrome.storage.local.set({ [WORKFLOW_HISTORY_KEY]: nextHistory });
      setWorkflowHistory(nextHistory);
      setStatus(`Workflow ${completed.status}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Workflow execution failed.");
    } finally { setBusy(false); }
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


      <section className="card ai-card">
        <div className="section-heading"><span className="eyebrow">AI WORKFLOW GENERATOR</span><span className="step-count">Draft only</span></div>
        <p className="meta">Connect an OpenAI-compatible provider. The API key is kept in this popup's memory and is not saved to Chrome storage.</p>
        <label className="field-label">API endpoint</label>
        <input className="builder-input" value={aiEndpoint} onChange={(event) => setAiEndpoint(event.target.value)} placeholder="https://openrouter.ai/api/v1" autoComplete="off" />
        <label className="field-label">Model ID</label>
        <input className="builder-input" value={aiModel} onChange={(event) => setAiModel(event.target.value)} placeholder="provider/model-name" autoComplete="off" />
        <label className="field-label">API key (temporary)</label>
        <input className="builder-input" type="password" value={aiApiKey} onChange={(event) => setAiApiKey(event.target.value)} placeholder="Paste provider API key" autoComplete="new-password" />
        <label className="field-label">What should OmniBrowse do?</label>
        <textarea className="builder-input builder-textarea ai-instruction" value={aiInstruction} onChange={(event) => setAiInstruction(event.target.value)} placeholder="Example: Find the latest quarterly revenue on this page and extract the figure and reporting period." />
        <button className="add-step-button" onClick={() => void generateAiWorkflow()} disabled={busy || aiGenerating || !activeTab || !snapshot}>{aiGenerating ? "Generating…" : "Generate workflow draft"}</button>
        {aiDraftReady && <p className="meta">AI draft loaded into the Workflow Builder below. Review and edit the steps. It will not run unless you explicitly select Run workflow.</p>}
        <p className="meta">OmniBrowse sends your task and a limited snapshot of page title, URL path and interactive element labels to the provider. Page data may be untrusted. Provider usage and billing are controlled by your provider.</p>
      </section>

      <section className="card builder-card">
        <div className="section-heading"><span className="eyebrow">WORKFLOW BUILDER</span><span className="step-count">{draftSteps.length}/25 steps</span></div>
        <label className="field-label">Workflow name</label>
        <input className="builder-input" value={workflowName} onChange={(event) => setWorkflowName(event.target.value)} placeholder="Name this workflow" />
        <label className="field-label">Saved workflows</label>
        <div className="saved-row"><select value={selectedWorkflowId} onChange={(event) => loadWorkflow(event.target.value)}><option value="">Choose a saved workflow…</option>{savedWorkflows.map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}</select><button className="secondary-button" onClick={() => { setSelectedWorkflowId(""); setEditingStepId(""); setWorkflowName("My workflow"); setDraftSteps([]); }}>New</button><button className="secondary-button" onClick={duplicateWorkflow} disabled={!selectedWorkflowId}>Copy</button></div>
        <div className="workflow-tools">
          <button className="secondary-button" onClick={() => exportWorkflows("selected")} disabled={!selectedWorkflowId}>Export selected</button>
          <button className="secondary-button" onClick={() => exportWorkflows("all")} disabled={!savedWorkflows.length}>Export all</button>
          <button className="secondary-button" onClick={() => importFileRef.current?.click()}>Import JSON</button>
          <input ref={importFileRef} className="hidden-file-input" type="file" accept="application/json,.json" onChange={(event) => void importWorkflows(event)} />
        </div>
        <p className="meta">Import accepts OmniBrowse workflow JSON files only. Imported steps are validated and never run automatically.</p>
        <div className="builder-divider" />
        <div className="section-heading"><span className="eyebrow">ADD A STEP</span></div>
        <label className="field-label">Action</label>
        <select className="builder-input" value={actionKind} onChange={(event) => setActionKind(event.target.value as typeof actionKind)}><option value="click">Click element</option><option value="type">Type text</option><option value="select">Select option</option><option value="wait">Wait for condition</option><option value="scroll">Scroll element</option><option value="extract">Extract data</option></select>
        {actionKind === "extract" && <>
          <label className="field-label">What to extract</label><select className="builder-input" value={extractField} onChange={(event) => setExtractField(event.target.value as typeof extractField)}><option value="page-title">Page title</option><option value="page-text">Page text</option><option value="url">Page URL</option><option value="text">Element text</option><option value="value">Form value</option><option value="href">Link URL</option></select>
          {!["page-title", "page-text", "url"].includes(extractField) && <><label className="field-label">Element reference</label><input className="builder-input" value={targetRef} onChange={(event) => setTargetRef(event.target.value)} placeholder="e.g. ob-3" /></>}
          <label className="field-label">Save result as variable</label><input className="builder-input" value={saveAs} onChange={(event) => setSaveAs(event.target.value)} placeholder="pageTitle" />
        </>}
        {actionKind === "wait" && <>
          <label className="field-label">Condition</label><select className="builder-input" value={waitCondition} onChange={(event) => setWaitCondition(event.target.value as typeof waitCondition)}><option value="text-present">Text appears</option><option value="url-contains">URL contains</option><option value="element-visible">Element becomes visible</option><option value="element-hidden">Element becomes hidden</option></select>
          {(waitCondition === "text-present" || waitCondition === "url-contains") && <><label className="field-label">{waitCondition === "text-present" ? "Text to find" : "URL fragment"}</label><input className="builder-input" value={actionValue} onChange={(event) => setActionValue(event.target.value)} /></>}
          {(waitCondition === "element-visible" || waitCondition === "element-hidden") && <><label className="field-label">Element reference</label><input className="builder-input" value={targetRef} onChange={(event) => setTargetRef(event.target.value)} placeholder="e.g. ob-3" /></>}
        </>}
        {actionKind !== "extract" && actionKind !== "wait" && <>
          <label className="field-label">Element reference</label><input className="builder-input" value={targetRef} onChange={(event) => setTargetRef(event.target.value)} placeholder="e.g. ob-3 (from Page Intelligence)" />
          {actionKind === "type" && <><label className="field-label">Text to type</label><textarea className="builder-input builder-textarea" value={actionValue} onChange={(event) => setActionValue(event.target.value)} /></>}
          {actionKind === "select" && <><label className="field-label">Option value</label><input className="builder-input" value={actionValue} onChange={(event) => setActionValue(event.target.value)} /></>}
          {actionKind === "scroll" && <><label className="field-label">Direction</label><select className="builder-input" value={actionValue || "down"} onChange={(event) => setActionValue(event.target.value)}><option value="down">Down</option><option value="up">Up</option></select></>}
        </>}
        <button className="add-step-button" onClick={addWorkflowStep} disabled={!editingStepId && draftSteps.length >= 25}>{editingStepId ? "Update step" : "+ Add step"}</button>{editingStepId && <button className="secondary-button" onClick={() => { setEditingStepId(""); setStatus("Step editing cancelled."); }}>Cancel editing</button>}
        <div className="builder-divider" />
        <div className="section-heading"><span className="eyebrow">WORKFLOW STEPS</span><span className="step-count">{draftSteps.length} configured</span></div>
        {draftSteps.length === 0 ? <p className="empty-workflow">No steps yet. Configure an action above and add it to this workflow.</p> : <ol className="builder-steps">{draftSteps.map((step, index) => <li key={step.id}>
          <div className="builder-step-main"><span className="step-number">{index + 1}</span><div><strong>{step.label || step.action.kind}</strong><small>{step.action.kind === "extract" ? `Save as: ${step.saveAs}` : "action"}{"elementRef" in step.action && step.action.elementRef ? ` · ${step.action.elementRef}` : ""}</small></div></div>
          <div className="step-controls"><button className="secondary-button" title="Edit step" onClick={() => editWorkflowStep(step)}>Edit</button><button className="secondary-button" title="Move up" disabled={index === 0} onClick={() => setDraftSteps((items) => { const next = [...items]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; return next; })}>↑</button><button className="secondary-button" title="Move down" disabled={index === draftSteps.length - 1} onClick={() => setDraftSteps((items) => { const next = [...items]; [next[index], next[index + 1]] = [next[index + 1]!, next[index]!]; return next; })}>↓</button><button className="remove-step" title="Remove step" onClick={() => { setDraftSteps((items) => items.filter((item) => item.id !== step.id)); if (editingStepId === step.id) setEditingStepId(""); }}>×</button></div>
        </li>)}</ol>}
        <div className="builder-actions"><button onClick={() => void saveWorkflow()} disabled={!draftSteps.length}>Save locally</button><button onClick={() => void runSavedWorkflow()} disabled={busy || !activeTab || !draftSteps.length}>Run workflow</button><button className="secondary-button" onClick={() => void deleteWorkflow()} disabled={!selectedWorkflowId}>Delete</button></div>
        <p className="meta">Workflows are stored in Chrome local storage. Use <code>{"{{variables.name}}"}</code> in supported action values to reuse extracted data. Review steps before running.</p>

        <div className="builder-divider" />
        <div className="section-heading"><span className="eyebrow">EXECUTION HISTORY</span><span className="step-count">{workflowHistory.length}/20</span></div>
        {workflowHistory.length === 0 ? <p className="empty-workflow">Workflow runs will appear here.</p> : <ol className="history-list">{workflowHistory.map((item) => <li key={item.id}><div><strong>{item.workflowName}</strong><small>{item.pageTitle} · {new Date(item.finishedAt).toLocaleString()}</small></div><span className={item.status}>{item.status}</span><button className="secondary-button" onClick={() => setWorkflowResult(item.result)}>View</button></li>)}</ol>}
        {workflowResult && <div className="workflow-output builder-result"><p className="status">Latest run: {workflowResult.status}</p><ol>{workflowResult.steps.map((step) => <li key={step.stepId}><span>{step.stepId}</span><strong className={step.status}>{step.status}</strong>{step.error && <small>{step.error}</small>}</li>)}</ol><p><strong>Variables captured:</strong> {Object.keys(workflowResult.variables).length ? Object.entries(workflowResult.variables).map(([key, value]) => `${key}: ${String(value).slice(0, 100)}`).join(" · ") : "None"}</p></div>}
      </section>

      <section className="card">
        <div className="section-heading">
          <span className="eyebrow">WORKFLOW SMOKE TEST</span>
          <button onClick={() => void runWorkflowSmokeTest()} disabled={busy || !activeTab || !snapshot}>Run live test</button>
        </div>
        <p className="meta">Runs four real page actions on the active tab: extract title, extract URL, reuse the URL variable in a wait, then extract page text.</p>
        {workflowResult && (
          <div className="workflow-output">
            <p className="status">Run: {workflowResult.status}</p>
            <ol>
              {workflowResult.steps.map((step) => (
                <li key={step.stepId}>
                  <span>{step.stepId}</span>
                  <strong className={step.status}>{step.status}</strong>
                  {step.error && <small>{step.error}</small>}
                </li>
              ))}
            </ol>
            <p><strong>Page title:</strong> {String(workflowResult.variables.pageTitle ?? "(not captured)")}</p>
            <p><strong>Page URL:</strong> {String(workflowResult.variables.pageUrl ?? "(not captured)")}</p>
            <p><strong>Page text:</strong> {typeof workflowResult.variables.pageText === "string" ? `${workflowResult.variables.pageText.length} characters captured` : "(not captured)"}</p>
            {typeof workflowResult.variables.pageText === "string" && <pre>{workflowResult.variables.pageText.slice(0, 500)}</pre>}
          </div>
        )}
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
                <li key={element.ref}>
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
