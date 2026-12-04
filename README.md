# OmniBrowse

A local-first, agent-native browser harness for Chrome. OmniBrowse gives a configurable AI model a typed set of browser, page, workflow, screenshot, download, network and user-scoped workspace tools. The extension owns execution, validation, approvals, persistence and recovery.

## What is implemented

- Conversational Chrome side panel with context across tabs and windows.
- Multi-round agent planner with bounded schema repair and live capability discovery.
- Typed browser tools: list/create/navigate/activate/reload/back/forward/close tabs.
- Semantic DOM snapshots, stable element references and page actions: click, type, select, key press, wait, scroll and extract.
- Durable sequential workflows with variables, execution history, import/export and step-level results.
- Durable task states, checkpoints, cancellation, approval queue and safe continuation from current browser state.
- Screenshot capture with multimodal image input for vision-capable models.
- Recent Chrome download listing and user-requested downloads.
- Recent resource timing inspection through the page Performance API.
- User-selected local workspace for listing, reading and writing UTF-8 text files, creating directories and deleting files.
- Optional Windows Native Messaging companion with loopback REST and stateless MCP Streamable HTTP.
- Live capability registry shared with the internal planner and external agents.

## Architecture

- \`apps/extension\`: Manifest V3 extension, background runtime, content script and conversational side panel.
- \`apps/native-host\`: Windows Native Messaging host, authenticated loopback REST API, MCP transport and installation scripts.
- \`docs\`: architecture, security, workflow, capability and integration documentation.

The model proposes typed operations. The extension validates and executes them. The model cannot run arbitrary JavaScript, shell commands or arbitrary extension APIs.

## Requirements

- Windows 10/11 and Google Chrome for the current supported setup.
- Node.js 24 or later for development and the optional native host.
- An OpenAI-compatible Chat Completions endpoint and API key for AI features.
- The native host is optional. Browser automation inside the extension works without it.

## Development

From the repository root:

\`\`\`powershell
npm ci
npm run typecheck
npm run test
npm run test:native
npm run build
\`\`\`

Load the unpacked extension from \`apps/extension/dist\` using \`chrome://extensions\` with Developer mode enabled.

GitHub Actions runs typecheck, extension tests, native-host integration tests, native-host syntax validation and production build.

## Configure the agent

Open the OmniBrowse side panel settings and provide:
- AI endpoint
- Model name
- API key

The API key is kept in the side panel's runtime state and is sent to the background only for the current request. It is not stored in Chrome local storage or the durable task journal.

The current provider adapter supports one configured OpenAI-compatible endpoint/model per run. Provider discovery, model routing, key rotation and streaming are future work.

## Enable local workspace tools

In side panel settings, choose a folder and grant read/write access. The agent is confined to this selected root:
- Paths are relative; absolute paths and parent traversal are rejected.
- Text reads and writes are limited to 1 MB.
- Binary files are not supported by the text reader.
- Writes and deletions require explicit approval.
- Workspace handles are persisted in IndexedDB; Chrome may require permission to be granted again.

## Enable downloads

The Downloads permission is optional. Enable it from side panel settings before asking the agent to list recent downloads or download a file. Starting a download requires approval.

## Connect an external agent with MCP

1. Load the extension and copy its ID from \`chrome://extensions\`.
2. Open PowerShell in \`apps/native-host\`.
3. Install the native host:

\`\`\`powershell
Set-ExecutionPolicy -Scope Process Bypass
.\\install.ps1 -ExtensionId YOUR_EXTENSION_ID
\`\`\`

4. Restart Chrome.
5. In OmniBrowse settings, connect the external agent bridge and copy the endpoint/token.
6. Configure an MCP client to use the copied endpoint with \`/mcp\` and the Bearer token.

The native host supports stateless MCP Streamable HTTP protocol \`2026-07-28\` plus a local REST adapter. See [External agent integration](docs/integrations/mcp.md).

## Safety and autonomy

Routine browsing, observation and ordinary page interactions can run autonomously. OmniBrowse pauses before actions classified as destructive or sensitive, including account changes, purchases, sending/publishing, tab closure, downloads, workspace writes/deletions and network metadata sharing.

The model cannot approve its own actions. If a task is interrupted, OmniBrowse inspects the current browser state and creates a new plan. It never blindly replays an uncertain action.

Risk classification uses semantic labels and heuristics; it is not a guarantee that every website action is harmless. Keep the side panel open when external agents may need user approval.

## Current limits

- Up to four reasoning rounds per task, 15 page steps per generated plan and eight browser operations per round.
- Screenshot inspection depends on vision support at the configured provider.
- Network inspection reads recent resource timing metadata; it is not a full HAR recorder and does not expose request/response bodies, headers, methods or status codes.
- External native bridge payloads are capped to fit Chrome Native Messaging.
- The native host binds only to loopback and uses a per-process bearer token.
- No arbitrary filesystem access, unrestricted desktop automation or unattended destructive actions.
- No provider/model routing, key rotation, streaming or exact restoration of hidden provider reasoning state yet.

## Security

Never commit API keys, browser cookies, session tokens, private downloads, local databases or machine-specific configuration. The native bridge binds to \`127.0.0.1\`, requires a random bearer token, rejects browser Origin requests and exposes only registered tools. Workspace operations are scoped to the user-selected folder.

## License

TBD. Select a license before public distribution.
