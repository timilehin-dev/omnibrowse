# Browser control engine

The extension now exposes a typed, internal browser-control message surface.

## Supported operations

- Enumerate open tabs and retrieve the active tab.
- Navigate the active or a specified tab to HTTP(S) URLs.
- Activate and close tabs.
- Request a fresh page snapshot containing URL, title, visible text and indexed interactive elements.
- Execute bounded page interactions: click, type into supported text controls, select a dropdown option, and scroll.

## Execution boundaries

- Browser operations are initiated by the extension UI and routed through the service worker.
- Page operations run in the content script in the target tab.
- Element indexes are ephemeral. Take a fresh snapshot immediately before acting; page changes can invalidate indexes.
- Navigation is restricted to HTTP and HTTPS. Chrome internal pages, extension pages and protected browser UI are not controlled.
- The current popup exposes tab management, navigation and inspection. The lower-level typed action API is ready for the command centre, but page-action controls are not yet exposed as natural-language commands.
- This milestone does not yet include CDP, screenshots, network inspection, native companion, AI planning or automatic retries.

## Safety and reliability

Page content is untrusted. The content script performs only the explicitly requested operation and does not interpret page text as instructions. The service worker returns errors rather than silently retrying. Higher-impact actions and policy approvals will be enforced by the command execution layer before AI-driven automation is enabled.
