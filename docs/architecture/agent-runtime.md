# Agent runtime, capabilities and durability

## Capability registry

The planner receives the runtime capability catalogue from `apps/extension/src/ai/capabilities.ts` on every planning request. The catalogue describes each implemented browser and page capability, its input shape, purpose, side effects and safety constraints. This keeps model awareness tied to the tools that actually exist in the extension.

Current agent capabilities:
- Browser: list tabs, create tab, navigate, activate, reload, back, forward and close a specific tab on explicit user instruction.
- Page: semantic snapshot, click, type, select, synthetic key press, bounded wait, scroll and extraction.
- Workflow runtime: sequential typed steps, bounded workflow size, extraction variables, variable interpolation, per-step results, fail-fast behavior and cancellation between steps.

The model cannot execute JavaScript, arbitrary selectors, shell commands or arbitrary extension APIs. Capability descriptions are guidance; the background service worker and typed validators remain the security boundary.

## Tab context

Tab inventory includes each tab's window ID, selected state within its own window and whether it belongs to the currently focused Chrome window. More than one tab can be selected across different Chrome windows. The agent must use `windowFocused` to identify the foreground window.

Navigation, reload, back and forward operations switch the agent's target context to the affected tab. A fresh snapshot is obtained before subsequent page actions. Element references from an earlier document are never reused after navigation.

## Page readiness and recovery

Before requesting a page snapshot, the background waits for the target tab to reach Chrome's `complete` state. It rejects protected Chrome and extension pages with a clear explanation. If the content script has not registered yet, it retries only recognized missing-receiver errors with bounded backoff. Other page errors fail immediately rather than being hidden by retries.

If the page is fully loaded but no content-script receiver appears, OmniBrowse asks the user to refresh the page. It does not guess a generated extension bundle path or inject unverified code.

## Durable execution journal

Agent runs are stored locally in Chrome extension storage under `omnibrowse.agentJournal.v1`. The journal keeps the task text, target/current tab IDs, bounded event history and a redacted plan outline for each reasoning round. Plan outlines retain step IDs, action kinds, element refs, extraction fields, variable names and browser operation kinds/tab IDs. Typed text, selected values, navigation URLs, page contents, provider API keys and credentials are not stored in the plan outline.

The journal writes a checkpoint before and after browser operations and page actions. It retains up to 30 runs, 100 events per run and 12 plan rounds per run. This is an audit and recovery record, not a replay engine.

When the service worker starts, any run still marked as running is changed to interrupted. Its last in-flight action is marked uncertain. OmniBrowse never automatically replays that action because a click, navigation or submission may have succeeded before the worker stopped. The side panel displays interrupted runs and their redacted plan outlines. The user can continue from the saved checkpoint; the runtime creates a new run and re-plans against the current browser state.

The provider API key is not written to the journal. The journal is local to the browser profile and should still be treated as private local data because it contains the user's task text and browsing-operation metadata.

## Execution guarantees and limitations

- Plans are validated before execution and stored in redacted form before the first action.
- Page actions execute sequentially; each step receives a durable pre-action and post-action checkpoint.
- A click event being dispatched is not proof of a remote site transaction.
- A worker interruption can leave an action outcome uncertain. Automatic replay is deliberately disabled to prevent duplicate submissions.
- Recovery does not restore the exact hidden reasoning state of a provider session. It supplies the previous task, checkpoint, plan outline and recent events to a new reasoning run, which must inspect the current browser state before proceeding.
- The current agent loop is limited to four reasoning rounds and each generated page plan is bounded to 15 steps; browser operation plans are bounded to eight operations.
- The side panel provides a Stop control. Provider reasoning is aborted and future actions stop; an already-dispatched browser action may finish before cancellation takes effect.
