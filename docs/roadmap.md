# Implementation roadmap

## Milestone 1 — Foundation
- Repository and workspace structure.
- Manifest V3 extension shell.
- Typed extension messaging.
- Active-page snapshot proof of concept.
- Architecture, setup and security documentation.

## Milestone 2 — Browser controller
- Tab and window inventory.
- Navigation and lifecycle events.
- Explicit debugger permission flow.
- CDP session lifecycle and safe detach.

## Milestone 3 — DOM intelligence and interactions
- Semantic snapshots and stable element references.
- Locator scoring and ambiguity handling.
- Click, type, select, scroll and keyboard actions.
- Action verification and timeouts.

## Workflow execution foundation — implemented and Chrome-validated
- Sequential execution of typed page-action steps.
- Per-step results and bounded workflow size.
- Fail-fast behavior, optional continue-on-error and cancellation between steps.
- Page-level and element-level data extraction.
- Per-run workflow variables and safe interpolation into later action fields.
- Automated tests for validation, execution order, extraction, variable reuse, failure handling and cancellation.
- Popup smoke test for the real popup-to-background-to-content-script workflow path.
- Live Chrome validation confirmed title, URL and page-text extraction plus variable reuse in a four-step workflow.

## Milestone 4 — Visual workflow builder (in progress)
- Add, remove and reorder typed workflow steps in the extension popup.
- Configure click, type, select, scroll, wait and extraction actions.
- Save, load and delete workflows using Chrome local storage.
- Run the current workflow against the active tab and inspect step-level results and extracted variables.
- Chrome validation completed: the builder successfully extracted a live page title and stored it as a workflow variable.
- Added step editing for supported action types, workflow duplication and a local execution history showing the latest 20 runs.
- Chrome validation completed: step editing and workflow duplication work. Basic extraction workflows are also validated.
- Manual testing of click, typing, selection, scrolling and other interaction actions is deferred until AI workflow generation is available, so these can be tested through AI-generated tasks.
- Added versioned JSON workflow export for selected workflows or all saved workflows.
- Added JSON import with format, workflow, step and action validation; a 1 MB file limit; collision-safe IDs and names; and no automatic execution on import.
- JSON import/export automated tests pass. Chrome import/export validation remains to be completed.
- Added a generic OpenAI-compatible Chat Completions client with endpoint validation, HTTPS/local HTTP restrictions, timeout, cancellation and normalized errors.
- Added a natural-language planner that minimizes page context, validates generated workflows and rejects element references not present in the active snapshot.
- Popup integration added endpoint, model, temporary API-key and natural-language task configuration.
- Endpoint/model preferences persist locally; API keys are not written to Chrome storage.
- Provider requests run through the extension service worker after requesting optional host permission for the configured origin.
- AI-generated workflows load into the existing builder as drafts. They are never executed automatically; explicit user review and Run approval are required.
- Provider/planner unit tests pass (10 tests); end-to-end popup/provider integration still requires local validation.
- Next: validate the popup AI flow with a real provider, then exercise click, typing, selection and scrolling through reviewed AI-generated workflows.

## Milestone 5 — Persistent conversational side panel (initial implementation)
- Migrated the primary extension entry point from the ephemeral popup to Chrome's native Side Panel API.
- Toolbar action opens the side panel; the same panel instance remains available while switching tabs in a window.
- Added a chat-first interface with provider settings tucked away and browser actions hidden from the user.
- Persisted conversation messages in Chrome local storage and include recent user/assistant turns in subsequent AI planning requests.
- Refresh the active-tab context on tab activation/navigation and pair each new task with the current page snapshot.
- Store provider endpoint/model locally and API key in session storage.
- Added a bounded multi-round agent loop: fresh page snapshot, typed plan, sequential execution, structured result feedback, and another reasoning round.
- The loop stops on a no-action answer, failed workflow, or four-round ceiling.
- Added AI-accessible tab operations: list, create, navigate, activate, reload, back, forward and close. Tab IDs are validated against the live inventory; closing requires explicit user intent and a runtime approval.
- Browser tab context sent to the model redacts URL query strings and fragments.
- Current limitation: user-facing cancellation, per-action approval checkpoints, robust service-worker recovery, navigation-race retries and broader verification are next.

## Milestone 6 — Conversational agent runtime
- Provider-independent multi-round tool-calling loop.
- Browser tool registry for tabs, navigation, snapshots, DOM actions and workflows.
- Tool-result feedback to the model, bounded turns, cancellation and checkpointing.
- Action approval policy for destructive, financial, identity and external communication actions.
- Conversation and execution state recovery across Manifest V3 service-worker suspension.

## Milestone 7 — AI provider router
- Local companion and authenticated loopback API.
- Command interface and task state machine.
- Provider-independent planning interface.
- Human approval and execution history.

## Milestone 8 — AI provider router
- OpenAI-compatible adapter.
- OpenRouter, NVIDIA and user-configured endpoints.
- Multiple keys/models, free-only mode and rotation.
- Capability registry, quota/health tracking and safe failover.

## Milestone 9 — Visual and network intelligence
- Screenshot capture and vision tasks.
- CDP network events and response metadata.
- Redaction and sensitive-data controls.

## Milestone 10 — Native companion capabilities
- Native Messaging registration.
- Credential vault integration.
- Scoped filesystem operations.
- Windows desktop automation behind explicit permissions.

## Milestone 11 — Agent API and integrations
- Workflow authoring, persistence and replay.
- REST API and WebSocket events.
- Optional MCP server and agent documentation.

## Milestone 12 — Hardening
- Integration and security tests.
- Recovery, crash handling and audit logs.
- Windows installer/uninstaller and complete user documentation.


## Agent reliability and durable runtime — implemented, awaiting local validation
- Added a shared capability registry that documents every agent-callable browser and page tool with its purpose, input shape, side-effect class and safety constraints.
- Injected the live capability registry into every planning request so model tool awareness is sourced from runtime capabilities rather than an independent prompt-only list.
- Added one bounded schema-repair attempt for malformed or invalid model plans. Provider/network/authentication failures are not retried, and invalid repaired plans are rejected.
- Added readiness checks that wait for the tab's completed load state, reject protected Chrome pages clearly and retry only missing content-script receiver errors with bounded backoff.
- Added explicit focused-window metadata to tab context so multiple selected tabs across multiple Chrome windows are not confused.
- Corrected target-tab tracking after navigation, reload and history operations.
- Exposed close-tab to the planner only with an explicit, non-negated user-intent guard.
- Added a local durable agent journal with per-plan and per-action checkpoints, bounded history, redacted workflow outlines and interrupted-run detection.
- On service-worker restart, in-flight actions are marked uncertain and are never automatically replayed. The side panel displays interrupted runs and their saved plan outlines.
- API keys, typed values, navigation URLs and page contents are excluded from the redacted plan outline.
- Added automated CI for typecheck, unit tests and production build.
- Next validation: run typecheck, tests and build locally; then repeat the BCG extraction and cross-window tab/new-tab inspection tasks in Chrome.

## Agent-native harness expansion — implemented, awaiting local Chrome validation
- Added a durable task state machine with queued, running, awaiting-approval, completed, partial, failed, cancelled and interrupted states.
- Persisted task records and checkpoints in Chrome local storage, alongside the existing bounded execution journal.
- Added user-facing cancellation. Provider reasoning is aborted and future actions are stopped; an already-dispatched browser action may finish.
- Added runtime approval prompts for destructive and sensitive actions. The model cannot approve its own actions.
- Added safe continuation for interrupted/partial tasks. Continuation reads the prior journal, inspects the current browser state and creates a new plan; it never blindly replays uncertain actions.
- Added a recoverable-task list in the side panel.
- Added semantic risk assessment for destructive controls, credential fields and possible form submissions.
- Added a multimodal screenshot capability for the active tab. Screenshots are sent to the configured provider as image input and are not persisted in the task journal.
- Added Chrome Downloads API tools for recent download metadata and user-requested downloads. Downloads permission is optional and user-enabled; downloads require approval.
- Added bounded network resource inspection through the page Performance Resource Timing API. No debugger permission is required. Captured metadata excludes query strings, request/response bodies and headers; sharing the metadata requires approval.
- Expanded the live capability registry to include browser, page and runtime-managed capabilities, including constraints, current workspace availability and optional permission state. External agents can query the same registry through browser.get_capabilities.
- Added planner, risk-policy, workspace-path and native bridge integration tests. Latest successful CI: 63 extension tests plus 13 native-host integration tests, typecheck passed, production build passed, zero dependency vulnerabilities.
- Remaining harness milestones: broader file-format handling, provider/model routing and key rotation, richer task memory, stronger semantic approval classification, and end-to-end integration tests for real Chrome permissions and browser operations.

- Added a Windows Native Messaging companion with a loopback-only bearer-token REST API and stateless MCP Streamable HTTP endpoint (2026-07-28). External agents receive the same browser, page, workflow, screenshot, download, network and workspace tools, with the same approval gate.
- Added a user-selected File System Access workspace with relative-path enforcement, IndexedDB handle persistence, 1 MB text file limits and approval for writes/deletions.
