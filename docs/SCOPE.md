# What can actually be built here

This project is an MV3 Chrome extension with no native host and no server. That boundary decides the scope: if a capability needs OS-level credentials, arbitrary local files, another desktop app, or audio/video capture, it is **not implementable** without a native messaging bridge and is excluded.

## Being implemented in this pass

| Item | Why it is in scope |
|---|---|
| Durable audit log with secret redaction | All state is already local in IndexedDB; a bounded, queryable action history is cheap and makes "local-first" provable. |
| Model routing for internal calls | Extraction and compaction do not need the planning model. A per-task model id is a settings field and a config override. |
| Provider request headers | Some gateways need extra headers (prompt caching, routing hints). A parsed `Header: value` list is a safe extension of the existing endpoint config. |
| Keyboard shortcuts | `chrome.commands` is an MV3 permission; the service worker can open the side panel and publish bus requests. |
| Omnibox entry | `chrome.omnibox` is MV3; typing `ob <task>` can start a real run through the same bus. |
| Event triggers | `webNavigation`, `bookmarks` and `idle` are already permissions or are trivial to add. A trigger row in `kv` plus service-worker listeners can start unattended runs. |
| Broad document ingestion | User-gesture file input plus dependency-free parsers for txt/md/csv/json/docx/xlsx/pdf; bounded PDF text extraction without OCR. |
| Web document discovery and download | Public search endpoint plus bounded service-worker HTTP fetch, site policy and local artifact storage. |
| Documentation synchronisation | The capability and verification docs currently contradict shipped code; that is a correctness problem for users. |

## Deliberately not implemented

- OS file/app control, credential storage and 2FA, desktop automation, media capture — require a native messaging host.
- PDF OCR (scanned pages) — text extraction from content streams is implemented; OCR needs a native or model-based service.
- Server mode (exposing OmniBrowse as an MCP server), telemetry, RL training — architecture or privacy decisions, not missing code.
- Provenance-tagged exfiltration detection — needs string-level tainting through the content bridge, a separate subsystem.

Every build below is verified with `scripts/verify.mjs` (typecheck, both builds, all tests). Browser E2E remains a separate, user-run gate.
