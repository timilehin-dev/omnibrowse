# AI provider routing design

## Product requirement

OmniBrowse must support multiple AI providers and multiple models per provider without depending on any single vendor. The user-facing application uses natural-language commands directly. External agents and MCP are optional future clients.

## Provider adapter contract

Each adapter normalizes:
- Provider identity and endpoint configuration.
- One or more credential references (secrets remain in the OS credential vault).
- Model catalogue and model identifiers.
- Streaming chat requests and normalized responses.
- Tool calling and structured-output support where available.
- Vision/image input support where available.
- Provider errors, rate limits, quota signals and retry hints.

OpenAI-compatible endpoints should be supported through a generic adapter. Provider-specific adapters may add model discovery and quota metadata without changing the core router.

## Model capability registry

Track capabilities per model, not merely per provider:
- Tool/function calling.
- JSON or constrained structured output.
- Vision input.
- Streaming.
- Context window (known, estimated or unknown).
- Maximum output tokens (known, estimated or unknown).
- Endpoint compatibility and model availability.
- User-defined cost tier and free/paid classification.

Unknown capabilities must not be assumed. The UI should let the user test and override metadata when provider catalogues are incomplete.

## Routing policies

1. Priority: try models in configured order.
2. Round robin: rotate among eligible models.
3. Health-aware: rank by recent success, latency and rate-limit state.
4. Free-only: exclude paid models and paid fallbacks absolutely.
5. Task-based: select from models eligible for planning, extraction, vision or structured actions.

The router should support model-level and key-level rotation. A user may configure several keys for one provider, but secrets are referenced by vault identifiers rather than exposed to the UI or logs.

## Retry and failover rules

- Retry transient network errors and rate limits only within configured limits and provider retry hints.
- Do not retry authentication, invalid-request or unsupported-capability errors without a configuration change.
- Track cooldowns per key, model and provider as appropriate.
- Enforce a hard free-only policy before any request is dispatched.
- If a model response has already caused a browser action to be submitted, do not blindly rerun the action after an inference timeout. Re-observe browser state first.
- Preserve task context and tool-result history when switching models, but minimize sensitive page data sent to providers.

## Usage controls

The user can set request limits, daily budgets, allowed providers, allowed model IDs, free-only mode and whether paid fallback is permitted. Paid fallback defaults to disabled. Usage and quota data are best-effort because provider reporting differs.

## Initial providers

Implement a generic OpenAI-compatible adapter first, then provider-specific support for OpenRouter, NVIDIA NIM and Agnes AI. Add Ollama as a local inference option. Verify endpoint details, model catalogues and tool-calling compatibility against current provider documentation during implementation; do not hardcode assumptions from marketing pages.

## First implementation: generic chat-completions client

The initial adapter lives in `apps/extension/src/ai/openai-compatible.ts`. It accepts a configured endpoint, API key and model ID, normalizes a base URL to a Chat Completions endpoint, sends a non-streaming request and returns the assistant message content.

Security and compatibility boundaries:
- HTTPS is required for remote endpoints. Plain HTTP is allowed only for localhost addresses for local inference.
- Credentials, query parameters and fragments are rejected in endpoint URLs. API keys are sent only in the Authorization header.
- The client does not log keys, retry requests or assume provider-specific structured-output features.
- The first implementation uses a plain JSON-only planner prompt rather than forcing `response_format`, because OpenAI-compatible services vary in their support for constrained output.
- Requests time out after 60 seconds and support caller cancellation.
- Provider errors are normalized to a bounded message. No automatic paid fallback or model rotation is implemented yet.

This is an adapter foundation, not a claim that every provider or model is compatible. Users must verify the exact endpoint and model ID supplied by their provider.

## Workflow planner boundary

The first planner in `apps/extension/src/ai/planner.ts` sends the user instruction plus a minimized active-page context. It does not send the full page body or query-string values. The model returns JSON describing a linear workflow. OmniBrowse validates the workflow with the same import/export validator and checks every element reference against the current page snapshot.

The planner never executes a workflow. A generated workflow remains a draft until the user reviews and explicitly runs it. Page metadata is untrusted input and is explicitly separated from the user instruction in the planner prompt. This reduces, but does not eliminate, prompt-injection risk. Sensitive page content should not be sent to a third-party model without the user's informed choice.

The popup integration now exposes endpoint, model, temporary API-key and natural-language task fields. Endpoint and model preferences are saved locally; the API key is held only in popup memory and passed to the extension service worker for that request. The extension requests optional access to the configured provider origin before making a network request. The service worker obtains a fresh active-page snapshot, calls the planner and returns a validated draft. Generated steps load into the existing workflow builder and are not executed automatically. The user must review the steps and explicitly choose Run workflow.

Current integration limits: one OpenAI-compatible endpoint and one model per request; no key rotation, model discovery, streaming, retries, usage accounting or secure OS credential vault yet. The API key is not persisted by OmniBrowse, but remains in the popup's memory while that popup is open. The provider receives the user's task and minimized page metadata, so users should avoid sending sensitive tasks or page context to providers they do not trust. Provider host access can be reviewed and revoked in Chrome's extension permissions.
