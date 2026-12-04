# External agents: REST and MCP

OmniBrowse can expose its browser and workspace tools to another local agent through a Native Messaging companion.

## Install on Windows

1. Load the unpacked extension in Chrome.
2. Open \`chrome://extensions\` and copy the OmniBrowse extension ID.
3. Open PowerShell in \`apps/native-host\`.
4. Run:

\`\`\`powershell
Set-ExecutionPolicy -Scope Process Bypass
.\\install.ps1 -ExtensionId YOUR_EXTENSION_ID
\`\`\`

5. Restart Chrome.
6. Open OmniBrowse side panel settings.
7. Choose a workspace folder if local file tools are needed.
8. Select **Connect external agent bridge** and copy the endpoint/token details.

Node.js must be installed. The native host is launched by Chrome; it does not run as a public or LAN service.

## MCP connection

Configure the MCP client with the copied endpoint plus \`/mcp\`, and use the token as a Bearer authorization value.

Example connection values:

- URL: \`http://127.0.0.1:<assigned-port>/mcp\`
- Authorization: \`Bearer <copied-token>\`

The host implements stateless MCP Streamable HTTP protocol version \`2026-07-28\`, including \`server/discover\`, \`tools/list\` and \`tools/call\`. It does not use the legacy initialize/session handshake. Use an MCP client that supports this protocol revision.

## REST connection

The same host exposes:
- \`GET /v1/health\`
- \`GET /v1/tools\`
- \`POST /v1/tools/call\`

For REST calls, send \`Authorization: Bearer <token>\` and JSON such as:

\`\`\`json
{
  "name": "browser.list_tabs",
  "arguments": {}
}
\`\`\`

## Available tools

- Browser: list capabilities, list tabs, create, navigate, activate, reload, back, forward, close.
- Page: get semantic snapshot, execute a page action, run a sequential workflow.
- Vision: capture a screenshot of the active tab.
- Downloads: list recent downloads and download a requested file.
- Network: inspect recent resource timing metadata.
- Workspace: list files, read text, write text, create directories and delete files.

The capability-discovery tool reports current optional permission and workspace availability. A missing permission or selected workspace is reported as unavailable rather than silently bypassed.

## Safety and limits

- The HTTP server binds only to \`127.0.0.1\`.
- A random per-process bearer token is required.
- Requests with browser Origin headers, invalid Host headers, unknown tool names or oversized bodies are rejected.
- The server rate-limits requests and caps concurrent tool calls.
- File access is restricted to the folder selected by the user in OmniBrowse. Paths cannot escape that root.
- Text file reads/writes are limited to 1 MB inside OmniBrowse; native bridge payloads are capped lower to fit Chrome Native Messaging.
- Workspace writes/deletions, downloads, network metadata sharing, tab closure/reload and consequential page actions require user approval.
- The model or external agent cannot approve its own action.
- If the side panel is closed or an approval times out, the operation is rejected.
- The token is private. If Chrome or the native host restarts, reconnect and copy the new endpoint/token.
