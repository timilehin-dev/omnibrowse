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
