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

## Workflow execution foundation — in progress
- Sequential execution of typed page-action steps.
- Per-step results and bounded workflow size.
- Fail-fast behavior, optional continue-on-error and cancellation between steps.
- Automated tests for validation, execution order, failure handling and cancellation.
- Next: durable workflow history, checkpoints, retry policies, variables and conditional branches.

## Milestone 4 — Natural-language command centre
- Local companion and authenticated loopback API.
- Command interface and task state machine.
- Provider-independent planning interface.
- Human approval and execution history.

## Milestone 5 — AI provider router
- OpenAI-compatible adapter.
- OpenRouter, NVIDIA and user-configured endpoints.
- Multiple keys/models, free-only mode and rotation.
- Capability registry, quota/health tracking and safe failover.

## Milestone 6 — Visual and network intelligence
- Screenshot capture and vision tasks.
- CDP network events and response metadata.
- Redaction and sensitive-data controls.

## Milestone 7 — Native companion capabilities
- Native Messaging registration.
- Credential vault integration.
- Scoped filesystem operations.
- Windows desktop automation behind explicit permissions.

## Milestone 8 — Workflows and integrations
- Workflow authoring, persistence and replay.
- REST API and WebSocket events.
- Optional MCP server and agent documentation.

## Milestone 9 — Hardening
- Integration and security tests.
- Recovery, crash handling and audit logs.
- Windows installer/uninstaller and complete user documentation.
