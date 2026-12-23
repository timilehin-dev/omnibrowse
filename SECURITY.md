# Security policy

OmniBrowse drives a real browser and can read page content, hold model API keys, and run high-impact actions. Security reports are welcome and take priority over feature work.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting:

**Security → Advisories → Report a vulnerability**

Do not open a public issue for a suspected vulnerability, and do not include API keys, cookies, page content, or other personal data in a report.

If private reporting is unavailable, open a minimal public issue asking for a private channel; do not disclose the details there.

## Supported versions

Security fixes are made on the latest release. Older releases may be asked to upgrade before a fix is issued.

## In scope

- Extension privilege boundaries: page/content script, service worker, offscreen host, panel, and sandbox
- Permission handling, the install-time `debugger` grant, and Power mode runtime gates
- API key, MCP header, cookie, and page-data exposure
- Prompt-injection or exfiltration paths that move page data to another origin
- SSRF or unsafe outbound requests from document, MCP, or network tools
- Release integrity, dependency compromise, and build reproducibility
- Sandbox escape or unintended `chrome.*` access from skill code

## Out of scope

- A model endpoint or MCP server the user intentionally configured being untrusted
- Browser vulnerabilities that reproduce without OmniBrowse
- Social engineering that does not cross an extension boundary
- Denial of service against a user's own browser profile

## Disclosure

We will acknowledge a report, investigate, and coordinate a fix and disclosure date with the reporter. Please give us a reasonable window before publishing details.
