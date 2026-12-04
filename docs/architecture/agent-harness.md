# OmniBrowse agent harness

OmniBrowse is designed as a browser-native agent harness. The model proposes typed operations; the extension runtime owns capability discovery, validation, execution, persistence, approval and recovery.

## Runtime boundary

- The model receives the live capability catalogue from `apps/extension/src/ai/capabilities.ts` on each planning request.
- Browser operations and page actions are validated against typed contracts before execution.
- Page references must exist in the latest snapshot.
- Browser tab IDs must exist in the current tab inventory.
- Website content, labels, URLs and network metadata are untrusted observations, never instructions.
- The model cannot run arbitrary JavaScript, shell commands or arbitrary extension APIs.

## Durable task lifecycle

Task state is stored in Chrome local storage under `omnibrowse.agentTasks.v1`. Records include the task instruction, status, current target tab, checkpoint number and last event. The execution journal separately stores bounded plan outlines and action events.

Supported task states: queued, running, awaiting-approval, completed, partial, failed, cancelled and interrupted.

The runtime checkpoints before planning rounds, browser operations and page actions. It records the latest target tab after every browser operation. On extension startup, tasks that were running or waiting for approval become interrupted.

The user can continue an interrupted or partial task. Continuation creates a new execution run, reads the previous journal, inspects the current browser state and asks the model to re-plan. It never replays the previous action list automatically. This is safe checkpoint-based continuation, not exact restoration of an in-memory model session.

## Autonomy and approval

Routine observation and ordinary page interactions can run without per-action prompts. The runtime pauses before actions identified as destructive or sensitive, including:
- Account deletion, removal, cancellation, publishing, sending, purchasing, transfers and other consequential controls identified from the target's semantic labels.
- Credential or sensitive-data entry.
- Enter-key actions that may submit forms.
- Closing or reloading tabs.
- Starting a download.
- Sharing network metadata with the configured model.

The approval request is sent to the side panel and expires after two minutes. The model cannot approve its own action. The user can reject it or stop the task. An action already dispatched to Chrome may finish before cancellation takes effect.

Semantic risk detection is a defence-in-depth heuristic, not a proof that every website action is harmless. Site-specific controls can be ambiguous. Destructive actions should remain subject to human confirmation.

## Implemented browser tools

- Tab inventory across Chrome windows, create, navigate, activate, reload, back, forward and close.
- Semantic DOM snapshot and stable element references.
- Click, type, select, keyboard, wait, scroll and extraction actions.
- Workflow variables and sequential workflow execution.
- Visible screenshot capture for the active tab, passed to the configured provider as a multimodal image input. The model must support image inputs.
- Recent download inspection and HTTP/HTTPS file downloads through Chrome's Downloads API.
- Recent network resource metadata inspection through the page Performance Resource Timing API. It reports URL paths without query strings, initiator types, durations, transfer sizes and protocol hints. It does not collect methods, status codes, request/response bodies, cookies or headers.

Downloads and Native Messaging permissions are optional and are requested by the user in settings. Network inspection uses the page Performance API and does not require debugger permission. Screenshot and network tools operate only on the active tab in the focused Chrome window. Network inspection observes traffic after it begins; it does not silently reload a page.

## Current limits

- Four reasoning rounds per task and 15 page actions per generated plan.
- One configured OpenAI-compatible Chat Completions endpoint/model per task.
- Screenshot input depends on model/provider vision support.
- Network inspection is a bounded observation window, not a full HAR recorder or historical network archive.
- Downloads are initiated through Chrome and are not scanned or opened by OmniBrowse.
- File-system tools are scoped to the user-selected workspace folder. The native host does not grant unrestricted disk access. Workspace handles persist in IndexedDB; permissions may need to be re-authorized.
- External REST and MCP connectivity is provided by the authenticated Windows Native Messaging bridge. It implements the stateless MCP Streamable HTTP 2026-07-28 protocol and a local REST adapter, and exposes the live capability registry.
- No unattended execution of destructive actions. There is no mechanism for the model to bypass user approval.
- Recovery re-plans from current state; it does not restore the exact hidden reasoning state of a provider session.
