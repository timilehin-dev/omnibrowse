# ADR 0001: Local-first execution

- Status: Accepted
- Date: 2026-12-04

## Context

The initial product must run on the user's own computer without requiring deployment to a hosting platform. The user-facing experience is natural-language commands and reusable workflows. External agent integration is desired later but must not be required.

## Decision

Keep browser orchestration, workflow state and local integrations on-device. Use a Chrome Manifest V3 extension for the existing browser session and a native companion for capabilities that extensions cannot provide. Remote AI inference is optional and provider-configurable. Support local inference as an additional provider.

## Consequences

- No mandatory hosted backend.
- Remote model providers receive only the context needed for inference.
- Local services require authentication and loopback-only binding.
- MCP and REST are adapters over the same core interfaces, not the core execution architecture.
- Browser automation must remain useful when external agent integrations are disabled.
