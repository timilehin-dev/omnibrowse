# OmniBrowse native bridge

This companion exposes a loopback-only, bearer-authenticated REST tool endpoint to local external agents. Chrome launches it through Native Messaging. It does not bind to a LAN interface.

## Windows installation

1. Build and load the unpacked Chrome extension.
2. Copy the 32-character extension ID from `chrome://extensions`.
3. Open PowerShell in this folder.
4. Run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install.ps1 -ExtensionId YOUR_32_CHARACTER_EXTENSION_ID
```

5. Restart Chrome and connect the bridge from OmniBrowse settings.

Node.js must be installed. The host uses only Node built-in modules.

## REST API

The bridge reports a loopback endpoint and random bearer token to the extension. OmniBrowse displays these values only while the bridge is connected.

- `GET /v1/health`
- `GET /v1/tools`
- `POST /v1/tools/call` with `{"name":"browser.list_tabs","arguments":{}}`

Send `Authorization: Bearer <token>`. Requests without the token, requests with an Origin header, non-loopback Host headers and oversized bodies are rejected.

The host exposes both REST and a stateless MCP Streamable HTTP endpoint:
- REST: \`/v1/health\`, \`/v1/tools\`, \`/v1/tools/call\`
- MCP: \`/mcp\` using protocol version \`2026-07-28\`

The MCP endpoint implements \`server/discover\`, \`tools/list\` and \`tools/call\`. Each request carries the protocol version and client capabilities in \`params._meta\`; HTTP clients must also send \`MCP-Protocol-Version\` and \`Mcp-Method\`, plus \`Mcp-Name\` for \`tools/call\`. It is stateless and does not use the legacy initialize/session handshake. Older 2025-era clients are not supported by this first bridge version.

## Security

The token is random per host process. Keep it private. The workspace tools are limited to the directory selected by the user in the OmniBrowse side panel; they cannot read arbitrary paths. The side-panel workspace supports text files up to 1 MB; the external bridge limits individual payloads to 500 KB. Writes and deletions require user approval. The server binds only to `127.0.0.1`, limits request bodies to 512 KB, allows only registered tool names, and forwards typed calls to the extension. Destructive and sensitive operations still pass through OmniBrowse's approval policy.
