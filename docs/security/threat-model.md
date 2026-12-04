# Initial threat model

## Assets

Browser sessions, cookies, authenticated pages, provider API keys, local files, downloads, workflow definitions and execution history.

## Threats

- Malicious webpage content attempting prompt injection.
- A compromised or over-permissioned local client.
- Accidental exposure of API keys or session data to an AI provider.
- Local network access to the companion API.
- Duplicate execution after timeouts or service-worker suspension.
- Unsafe downloads, uploads or filesystem paths.

## Initial controls

- Treat all webpage content as untrusted data.
- Separate model planning from privileged execution.
- Enforce action schemas and permission checks in the executor.
- Bind local services to loopback and require per-install authentication.
- Store secrets in the operating-system credential vault.
- Redact secrets and sensitive page fields from model context.
- Require approval for high-impact actions.
- Verify state before retrying uncertain actions.
- Keep an auditable local execution log.

This document is an initial design baseline, not a completed security certification. Each capability must add tests and update the threat model before release.
