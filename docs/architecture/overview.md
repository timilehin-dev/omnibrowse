# Architecture overview

## Product mode

OmniBrowse is a local-first application whose primary experience is a built-in natural-language command centre and workflow system. External agent connectivity is an optional integration surface, not a prerequisite for normal use.

## Primary user experience

The Chrome extension uses the native Side Panel API as its primary interface. The panel remains available as users switch tabs in the same browser window. Conversation messages are persisted in `chrome.storage.local`; each new task is paired with a fresh snapshot of the currently active page. This preserves conversational continuity without silently sharing every open page's contents with the model. Provider endpoint and model preferences are stored locally; the API key is held in `chrome.storage.session` for the current browser session.

The side panel is chat-first. Browser capabilities are invoked internally through typed extension messages rather than exposed as a manual tool palette. The current chat executor now runs a bounded multi-round agent loop. In each round it obtains a fresh snapshot of the target tab, asks the model for a typed page-action workflow, executes that workflow through the existing sequential engine, and feeds structured action outcomes back into the next model request. The loop stops when the model returns no further actions, an action fails, or four reasoning rounds have been used. This supports observe-act-observe behaviour for page actions, but is not yet a general-purpose tool-calling runtime: AI plans cannot yet invoke tab-management operations directly, and the loop has no user-facing cancellation or per-action approval checkpoints. The existing deterministic browser APIs remain available internally through the extension message layer.

## Runtime boundaries

1. **Chrome extension**: observes and operates ordinary webpages in the user's existing Chrome profile. Manifest V3 service workers are ephemeral; durable execution state must live outside the service worker.
2. **Local companion**: optional native process for local API hosting, secure credentials, filesystem access and desktop automation. It binds to loopback only.
3. **Core packages**: typed browser actions, observations, workflow state, permissions and provider-independent AI interfaces.
4. **AI providers**: remote or local inference endpoints. Only the minimum task context required for a request should be sent to a provider.
5. **MCP adapter**: optional adapter over the same versioned core operations, enabled in a later milestone.

## Execution model

Use an observe-plan-act-verify loop:

- Observe the current browser state.
- Produce a bounded plan with explicit actions.
- Validate each action against permissions and policy.
- Execute one action at a time.
- Verify the expected state transition.
- Persist checkpoints and recover without blindly replaying uncertain side effects.

## AI routing

Provider adapters normalize requests and responses behind a common interface. A capability registry records tool calling, structured output, vision, context limits, streaming and endpoint compatibility. Routing policies include priority, round robin, health-aware, free-only and task-based selection. Paid models must never be selected when free-only mode is enabled.

Provider failover applies to inference failures before a browser action is committed. After an action may have executed, the engine must inspect browser state before retrying or asking another model to continue.

## Security boundaries

- API secrets are stored in the OS credential vault, never in page context or committed files.
- Local API listeners bind to 127.0.0.1 and authenticate clients.
- Page content is untrusted input, not executable policy or trusted instructions.
- Destructive, financial, identity and external communication actions can require user approval.
- Debugger permission is requested only when the user enables advanced control.
- Chrome-protected pages and browser UI are outside normal extension control.
