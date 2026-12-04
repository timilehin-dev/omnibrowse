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

The API is a local REST tool bridge in this milestone. A standards-compliant MCP transport adapter is a separate follow-up; do not configure an MCP client to treat this REST endpoint as an MCP server.

## Security

The token is random per host process. Keep it private. The server binds only to `127.0.0.1`, limits request bodies to 64 KB, allows only registered tool names, and forwards typed calls to the extension. Destructive and sensitive operations still pass through OmniBrowse's approval policy.
