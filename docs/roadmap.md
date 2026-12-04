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

## Milestone 5 — Natural-language command centre
- Local companion and authenticated loopback API.
- Command interface and task state machine.
- Provider-independent planning interface.
- Human approval and execution history.

## Milestone 6 — AI provider router
- OpenAI-compatible adapter.
- OpenRouter, NVIDIA and user-configured endpoints.
- Multiple keys/models, free-only mode and rotation.
- Capability registry, quota/health tracking and safe failover.

## Milestone 7 — Visual and network intelligence
- Screenshot capture and vision tasks.
- CDP network events and response metadata.
- Redaction and sensitive-data controls.

## Milestone 8 — Native companion capabilities
- Native Messaging registration.
- Credential vault integration.
- Scoped filesystem operations.
- Windows desktop automation behind explicit permissions.

## Milestone 9 — Agent API and integrations
- Workflow authoring, persistence and replay.
- REST API and WebSocket events.
- Optional MCP server and agent documentation.

## Milestone 10 — Hardening
- Integration and security tests.
- Recovery, crash handling and audit logs.
- Windows installer/uninstaller and complete user documentation.
