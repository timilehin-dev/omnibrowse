This release was published by an AI agent (OpenHands) on behalf of the maintainer.

## What changed in 0.3.1

Power mode works in the full build again. Chrome does not allow `debugger` as an
optional permission, so the full build now installs it. Power mode is still off
until you enable it in Settings → Capabilities, and every debugger-backed tool is
refused before then. The store build has no `debugger` and no Power mode.

## Install as an unpacked extension

1. Download the full zip asset from this release.
2. Extract it into a folder. The folder must contain `manifest.json` at its root.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Choose **Load unpacked** and select the extracted folder.
5. Open the side panel, then add your model API key in Settings.

## Build profiles

- **full** — all features, 23 install-time permissions including `debugger`. Power mode is still off until you enable it in Settings → Capabilities.
- **store** — reduced-permission build, 18 install-time permissions, no `debugger` and no Power mode.

## Integrity

Download `SHA256SUMS` from the same release and verify the zips before loading them:

```bash
sha256sum -c SHA256SUMS
```

## Verification

Every release is built from its tag after `npm run verify` passes: typecheck, tool-doc and contract checks, both builds, and the full Node test suite.

## License

Apache-2.0. See `LICENSE` in the repository.
