# OmniBrowse

Local-first browser automation for natural-language workflows.

OmniBrowse is designed to control an existing Chrome session through a locally installed Manifest V3 extension, with an optional native companion for filesystem and desktop capabilities. AI providers are configurable and replaceable; browser execution does not depend on a particular model vendor.

## Product principles

- Local-first: browser orchestration and state remain on the user's computer.
- Natural-language first: the initial product experience is a built-in command interface and workflow runner.
- Provider-independent: multiple AI providers, models, keys, routing policies and capability checks.
- Reliable execution: observe, act, verify, recover; never blindly replay uncertain actions.
- Agent-ready: versioned MCP and REST interfaces are designed in from the beginning, but external agents are not required for initial use.
- Permission-aware: privileged browser and desktop actions are explicit, scoped and auditable.

## Repository status

The repository is being bootstrapped. The first milestone establishes the extension foundation, local companion contract, shared types, documentation and development workflow. Features will be added incrementally with tests and documented capability boundaries.

## Planned components

- `apps/extension`: Chrome Manifest V3 extension and user interface.
- `apps/companion`: local native companion and local API.
- `apps/mcp-server`: optional MCP adapter for future agent connectivity.
- `packages/*`: shared browser, execution, AI routing, workflow and security modules.
- `docs/*`: architecture, setup, API and security documentation.

## Development

Requirements and exact commands will be documented as the initial scaffold lands. The initial target is Windows 10/11 with Chrome; the extension itself uses cross-platform Chrome extension APIs where available.

## Security notice

Do not commit API keys, browser cookies, session tokens, downloaded private data, local databases or machine-specific configuration. Use the operating-system credential store for provider secrets. The local service must bind to loopback only and authenticate local clients.

## License

TBD. The repository owner should select a license before public distribution.
