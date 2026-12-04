# Browser control engine

The Chrome extension is the first execution surface for OmniBrowse. The background service worker owns browser-level operations; content scripts inspect and interact with ordinary web pages; the popup is a small manual control surface for development and user-initiated actions.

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

Navigation uses a shared, unit-tested URL normalizer and rejects non-HTTP(S) schemes. This prevents the normal navigation command from opening browser-internal pages or local files.

### Page inspection and interaction

Content scripts run on ordinary HTTP and HTTPS pages. They can:

- Return the page URL, title, a bounded text snapshot and up to 500 visible interactive elements.
- Identify common links, buttons, form controls, menu items and contenteditable elements.
- Click an indexed element.
- Enter text into supported inputs, textareas and contenteditable elements.
- Select a dropdown option by value or visible label.
- Scroll the page or a selected element.

Element indexes are temporary references into the most recent snapshot. A page can change between inspection and action, so callers should take a fresh snapshot when an element is missing or no longer matches.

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

The service worker validates navigation URLs and converts browser/API errors into a typed `{ ok: false, error }` response. The content script independently validates element indexes and rejects disabled or unsupported targets.

## Permissions and boundaries

The extension currently declares `tabs`, `activeTab`, `scripting` and `storage`. Its content scripts are restricted to HTTP and HTTPS pages. Chrome internal pages (such as `chrome://extensions`), the Chrome Web Store, other extensions' pages and browser UI are not ordinary web pages and cannot be controlled by this content script.

The `tabs` permission exposes sensitive tab metadata to the extension. It does not itself grant DOM access to every page; DOM access follows Chrome's host-permission and content-script model.

## Known limitations before agent automation

- Page actions currently use snapshot indexes, not durable semantic locators.
- Action acknowledgements confirm dispatch, not that a site's business-level operation completed.
- Framework-controlled form fields may require native value setters or framework-specific event handling; this needs broader compatibility testing.
- There is no autonomous planner, AI provider router, native companion or MCP server in this milestone.
- No local Chrome integration test has been run by the repository maintainers yet. Validate the extension in Chrome after building locally.

## Local validation

From the repository root:

```powershell
npm run typecheck
npm run build
npm run test
```

Then reload the unpacked extension from `apps/extension/dist` at `chrome://extensions`.
