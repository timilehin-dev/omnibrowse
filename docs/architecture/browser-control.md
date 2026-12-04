# Browser control engine

The Chrome extension is the first execution surface for OmniBrowse. The background service worker owns browser-level operations; content scripts inspect and interact with ordinary web pages; the persistent Chrome side panel is the primary conversational interface.

## Current capabilities

### Tab and navigation operations

The typed message contract in `apps/extension/src/shared/messages.ts` exposes:

- `BROWSER_GET_TABS`: list tabs with IDs, titles, URLs, window IDs and active state.
- `BROWSER_GET_ACTIVE_TAB`: return the active tab in the last-focused window.
- `BROWSER_CREATE_TAB`: create a tab, optionally with an HTTP(S) URL.
- `BROWSER_NAVIGATE`: navigate a selected tab or the active tab to an HTTP(S) URL.
- `BROWSER_RELOAD_TAB`: reload a tab.
- `BROWSER_GO_BACK` / `BROWSER_GO_FORWARD`: traverse tab history.
- `BROWSER_ACTIVATE_TAB`: activate and focus a tab.
- `BROWSER_CLOSE_TAB`: close a tab.

Navigation uses a shared, unit-tested URL normalizer and rejects non-HTTP(S) schemes.

### DOM intelligence

Content scripts inspect ordinary HTTP and HTTPS pages and return:

- Page URL, title, bounded visible page text and snapshot timestamp.
- Up to 500 visible interactive or focusable elements.
- A stable `ref` for each discovered DOM node, retained across snapshots for the lifetime of that document.
- Accessible name, computed/implicit role, tag, concise text, and relevant form metadata such as type, name, placeholder, required, checked and enabled state.
- Link destinations for anchor elements.

The element reference is backed by a `WeakMap` keyed by the actual DOM node. It is not a CSS selector and is not persisted across navigation or document reload. If a framework replaces a node, the replacement receives a new reference. Callers should take a fresh snapshot after navigation or substantial page updates.

The content script excludes hidden, inert and aria-hidden elements. It does not expose typed field values or password contents in snapshots. DOM discovery is currently limited to the document's light DOM; closed shadow roots and cross-origin frames require separate browser instrumentation.

### Page actions and verification

Actions can target a semantic `elementRef`. Snapshot indexes remain temporarily supported for compatibility, but new callers should use refs.

Before acting, the content script re-resolves the reference and checks that the element remains connected, visible and enabled. It rejects stale references and unsupported targets rather than silently selecting a different element.

- Click: dispatches a click to the resolved element. The result confirms dispatch, not completion of a site workflow.
- Type: uses the native input/textarea value setter, dispatches composed input/change events, and verifies the resulting field value.
- Select: selects an option by value or label, dispatches input/change events and verifies the selected value.
- Scroll: issues a bounded scroll to the page or referenced element.
- Keyboard press: dispatches synthetic `keydown` and `keyup` events to the referenced element or current focus target. Modifier keys are supported. This is not equivalent to trusted physical input; browser-reserved shortcuts and user-gesture-gated APIs may ignore it.
- Wait: waits for a known element to become visible or hidden, text to appear, or the URL to contain a value. The timeout is bounded to 100–10,000 ms (3 seconds by default). DOM mutations are observed and URL conditions are polled to cover common single-page-app history updates. A wait timeout returns an error; it never silently reports success.

Every successful action returns a structured result with action kind, target ref, dispatch status, verification status, a plain-language verification note and the resulting page URL. Verification is deliberately scoped: a click event is not proof that a purchase, submission, or other remote business operation succeeded.

Framework-controlled forms differ. Native setters and standard events improve compatibility, but they cannot guarantee every framework's internal state updates. Keyboard events are synthetic and do not carry trusted user activation. Element waits require a reference previously observed in a snapshot; references remain document-scoped. A removed element satisfies an element-hidden wait, while an unknown reference is rejected. The caller should take a new snapshot and verify visible page state after consequential actions.

## Workflow execution

The background service worker exposes a typed workflow interface:

- `BROWSER_RUN_WORKFLOW`: execute 1–25 ordered steps against one tab.
- `BROWSER_CANCEL_WORKFLOW`: request cancellation using the workflow's caller-supplied run ID.

Each step wraps one page action (click, type, select, press, wait, scroll or extract). Extract steps can read page text (bounded to 10,000 characters), the page title or current URL without a target element. They can also read an element’s visible text, readable form value, link destination or an explicitly allowed attribute. An extract step must set `saveAs` to a variable name. Password, file and hidden input values are blocked. Steps run sequentially. A successful step records its structured action result. A failed step stops the workflow by default and marks remaining steps as skipped. Set `continueOnError: true` on an individual step to continue after its failure; the overall workflow still reports `failed` if any step failed. Duplicate step IDs and invalid workflow sizes are rejected.

Cancellation is checked between steps. An action already executing is allowed to settle before cancellation takes effect, so an in-progress page wait can continue until its own bounded timeout. Workflow results include a run ID, start and finish timestamps, per-step status, errors and the variables produced during that run. Later action string fields can reference a saved value with `{{variables.variableName}}`, for example a type action can use `{{variables.searchTerm}}`. References are resolved without evaluating code; undefined or malformed references fail the step. The workflow runner does not claim that a dispatched click completed a remote website operation.

This is a deterministic execution layer, not yet a natural-language planner. Workflow definitions are currently submitted through extension runtime messaging; persistence, replay, conditional branching, retry policies and a user-facing workflow editor are future work.

### Live workflow smoke test

The extension popup includes a manual smoke test for the active ordinary web page. It sends a real `BROWSER_RUN_WORKFLOW` message through the background service worker and executes four sequential content-script actions:

1. Extract the page title into `pageTitle`.
2. Extract the current URL into `pageUrl`.
3. Reuse `{{variables.pageUrl}}` in a bounded `url-contains` wait.
4. Extract page text into `pageText`.

The popup displays the run status, each step result, captured title and URL, page-text character count and a short text preview. This exercises the popup-to-background-to-content-script path in Chrome. It is a diagnostic workflow, not a guarantee that arbitrary websites will expose all page content; the text extraction remains bounded to 10,000 characters and normal page-access restrictions still apply.

To run it, open a regular website in Chrome, open the OmniBrowse popup, wait until the active page is connected, then select **Run live test** in the Workflow Smoke Test section.

## Message flow

```text
Popup / future local API client
          |
          | BROWSER_* typed message
          v
Background service worker
          |
          +---- chrome.tabs / chrome.windows APIs
          |
          +---- CONTENT_* message
                       |
                       v
                 Content script
                       |
                       v
                Page DOM / events
```

The service worker validates navigation URLs and converts browser/API errors into a typed `{ ok: false, error }` response.

## Permissions and boundaries

The extension currently declares `tabs`, `activeTab`, `scripting` and `storage`. Its content scripts are restricted to HTTP and HTTPS pages. Chrome internal pages (such as `chrome://extensions`), the Chrome Web Store, other extensions' pages and browser UI are not ordinary web pages and cannot be controlled by this content script.

The `tabs` permission exposes sensitive tab metadata to the extension. It does not itself grant DOM access to every page; DOM access follows Chrome's host-permission and content-script model.

## Conversational agent runtime

The side panel sends `AI_RUN_AGENT` requests to the background service worker. The agent runs up to four reasoning rounds. Each round gathers a fresh snapshot of the current target tab and a bounded list of browser tabs, asks the configured model for a typed plan, executes permitted browser operations, and feeds structured results back into the next model request. The loop ends when the model returns no more operations, an execution fails, or the four-round limit is reached.

AI plans can invoke these browser-level operations without exposing a tool palette in the UI: list tabs, create a tab, navigate a known tab, activate a known tab, reload, go back and go forward. Tab IDs must exist in the current tab inventory. URLs are restricted to HTTP/HTTPS and URLs containing credentials are rejected. Tab URLs sent to the model are redacted to origin and path; query strings and fragments are not included. Closing tabs is intentionally not exposed to the agent.

Page-level operations use the existing validated workflow schema and current-document element references. When a browser operation changes the active target tab or navigates the current tab, the agent takes a fresh snapshot on the next round rather than reusing old element references. This is bounded observe-act-observe orchestration, not an unrestricted script executor.

The runtime now waits for completed page loads, retries missing content-script receivers with bounded backoff, and records durable run checkpoints. A service-worker restart marks an in-flight action as uncertain and never replays it automatically. The side panel displays interrupted runs and their redacted plan outlines. A dedicated in-panel Stop control and per-action approval dialogs are still future work. The four-round cap limits runaway loops but does not replace action-specific approvals. Users should not ask the agent to perform sensitive actions such as payments, purchases, account changes or external communications until those approval safeguards are implemented.

## Remaining limitations

- Stable refs are document-lifetime node identities, not durable selectors across reloads or framework node replacement.
- Light DOM only: shadow DOM and iframe traversal are not yet implemented.
- Click verification confirms event dispatch only; site-level outcomes need a fresh observation and task-specific postcondition.
- Waits provide bounded observation primitives, not proof of a full business workflow or remote server-side persistence.
- Framework-controlled form fields need broader compatibility testing.
- Keyboard actions dispatch synthetic DOM events; they cannot reproduce all trusted physical keyboard input or browser-reserved shortcuts.
- The conversational planner currently uses one configured OpenAI-compatible endpoint/model per request; provider discovery, model/key rotation and capability-based routing are not yet implemented.
- A native companion, authenticated local API and MCP server are future milestones.
- Validate the extension in Chrome after building locally.

## Local validation

From the repository root:

```powershell
npm run typecheck
npm run build
npm run test
```

Then reload the unpacked extension from `apps/extension/dist` at `chrome://extensions`.
