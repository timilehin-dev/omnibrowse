# Contributing

OmniBrowse is a Chrome MV3 extension. Keep changes small, keep the user's data local, and keep the permission boundary explicit.

## Set up

```bash
npm ci
npm run verify
```

`npm run verify` is the merge gate: strict typecheck, generated tool docs, the tool-surface fingerprint, the full build, the store build, and the whole test suite. `npm test` alone runs the suites.

Load `dist/` from `chrome://extensions` with Developer mode on. Use `npm run dev` for a watch build.

## What to send

- Open one pull request per concern.
- Add or update tests when behavior changes. Suites live in `src/test/` and are registered in `scripts/test.mjs`.
- Run `npm run verify` before requesting review.
- Do not commit `dist/`, `dist-store/`, API keys, cookies, page content, or personal data.
- Update `README.md`, `docs/PRIVACY.md`, and `docs/CAPABILITIES.md` when a change affects capabilities, permissions, or data handling.

## Security and permissions

- Do not add an install-time permission for a feature that can be optional. Prefer `optional_permissions` and request it from a user gesture. `debugger` is the exception: Chrome does not allow it as an optional permission, so the full build installs it and the store build omits it.
- Gate a sensitive tool in `src/tools/capabilities.ts`, not only in the UI. The registry, agent loop, and sandbox all enforce that gate.
- Power mode is the only path to `debugger`. Do not attach the debugger outside a tool call.
- Report a vulnerability through GitHub private vulnerability reporting, not a public issue. See [SECURITY.md](SECURITY.md).

## Code style

- TypeScript strict mode; no `any` unless the surrounding code already uses it at a typed boundary.
- Comments explain invariants and trade-offs, not the diff.
- Prefer existing helpers and facades over a new parallel abstraction.

## License

By contributing, you agree that your contribution is licensed under Apache-2.0.
