# Live Chrome eval

`scripts/live-eval.mjs` is an opt-in smoke/eval that loads the built extension
into a real headless Chromium and drives it over the DevTools protocol. It is
the live counterpart to `docs/EVAL.md` (fixtures under Node, no browser) and to
`docs/VERIFY.md` (the manual browser protocol).

It uses only Node built-ins — `WebSocket`, `fetch`, `child_process`, `fs` — so
there is nothing to install. `node_modules` is still needed for the build
(`esbuild`, `typescript`), exactly as for `npm run build`.

The runner is **not** part of `scripts/verify.mjs`. It needs a browser binary
and a display-free Chromium build, so it stays a separate command that CI can
gate on explicitly.

## Prerequisites

- Node 22 or newer (Node 24 tested). Node's global `WebSocket` is required.
- Chromium or Chrome, version 116+ (116 is the manifest minimum). Chromium 156
  is what this checkout was validated against.
- The binary is found via `CHROMIUM_PATH`, `CHROME_PATH`, `--chromium`, or one
  of `/usr/bin/chromium`, `/usr/bin/chromium-browser`,
  `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`.
- A working `node_modules` for the build; symlink or install it as usual.

Missing Chromium is reported as a prerequisite failure (exit `2`), not as a
passing/skipped run. Missing `dist/manifest.json` when using `--no-build` is
also exit `2`.

## Usage

```sh
npm run live-eval                         # build, launch headless, run checks
node scripts/live-eval.mjs --json         # machine-readable report on stdout
node scripts/live-eval.mjs --keep         # keep profile, log and report
node scripts/live-eval.mjs --headed       # visible browser, needs a display
node scripts/live-eval.mjs --no-build     # use the current dist/
node scripts/live-eval.mjs --timeout 30000
CHROMIUM_PATH=/path/to/chrome node scripts/live-eval.mjs
```

| Flag | Effect |
|---|---|
| `--headed` | Omit `--headless=new`; requires a display (or Xvfb). |
| `--keep` | Keep the temporary profile and `chromium.log`; write `.tmp/live-eval-<timestamp>.json`. |
| `--json` | Print only the JSON report on stdout; progress goes to stderr. |
| `--no-build` | Skip `scripts/build.mjs`; fail if `dist/` is missing. |
| `--chromium <path>` | Explicit browser binary (same as `CHROMIUM_PATH`). |
| `--timeout <ms>` | Per-wait budget, default 15000 ms. |

Every run uses a fresh `mkdtemp` profile, `--remote-debugging-port=0`, and
reads the chosen port from `DevToolsActivePort` (with `/json/version` as the
fallback/validation). The browser process, the socket, the local HTTP server
and the profile are cleaned up in `finally`; `--keep` retains the profile and
log for inspection. `--no-sandbox` is passed because containers usually cannot
use Chromium's user-namespace sandbox; the profile is disposable.

## What it checks

Each check is timed and reported as `pass`, `fail` or `skip` (dependent checks
skip when an earlier prerequisite failed). Any failure exits `1`.

1. **devtools endpoint** — Chromium starts, `DevToolsActivePort` appears and
   `/json/version` answers.
2. **extension manifest** — `dist/manifest.json` is MV3, has a background
   service worker and a `side_panel.default_path`.
3. **extension service worker target** — a `service_worker` target under
   `chrome-extension://` is discovered, and its extension id is a valid 32-char
   Chrome id.
4. **service worker runtime** — evaluating inside the worker reports the same
   `chrome.runtime.id`, name and manifest version.
5. **local page target** — a tiny page is served from `127.0.0.1` and loads
   with the expected title.
6. **side panel DOM** — opens
   `chrome-extension://<id>/<side_panel.default_path>` (currently
   `panel.html`), waits for the app shell and verifies the nameplate, the view
   dropdown with seven views, and that no `#omnibrowse-fatal` error rendered.
7. **content bridge (isolated world)** — finds the extension's isolated
   execution context on the page and verifies
   `window.__OMNIBROWSE_BRIDGE__` and `window.__OMNIBROWSE_WATCHER__` are set.
8. **content bridge ping** — from the panel page, calls
   `chrome.tabs.sendMessage(tabId, { __omnibrowse_bridge_v1: true, op: "ping" })`
   and expects `{ ok: true, data: { alive: true, url, title } }`. This is the
   same message path the product uses.
9. **content bridge snapshot** — requests a full snapshot through the bridge,
   expects nodes and the page heading in the result.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Every check passed. |
| `1` | A check failed, or the run errored after the browser launched. |
| `2` | Usage error or missing prerequisite (Chromium, or `dist/` with `--no-build`). |

## CI use

Keep it opt-in and make the no-browser case explicit. For example:

```sh
if [ -n "$CHROMIUM_PATH" ] || command -v chromium >/dev/null 2>&1; then
  node scripts/live-eval.mjs --json > live-eval.json
else
  echo "live-eval: skipped (Chromium not installed)"
fi
```

A job that should be strict can simply run `npm run live-eval` — exit `2`
makes the missing browser visible instead of silently skipping. A headless
Xvfb is not required for `--headless=new`; only `--headed` needs a display.

## Related runner

`scripts/live-task-eval.mjs` (see `docs/LIVE-TASKS.md`) builds on the same
Chromium/CDP helpers and drives real browser tasks through the extension with a
scripted local provider. Use `live-eval` for the load/bridge smoke check and
`live-tasks` for end-to-end task behavior.

## Limitations

- **Isolated world.** `window.__OMNIBROWSE_BRIDGE__` is set by the content
  script in its own isolated world, so it is always `false` from the page's
  main world. The runner checks it in the extension's isolated execution
  context and additionally exercises the bridge through `chrome.tabs.sendMessage`.
- **Side panel UI.** Headless Chromium cannot open the real side-panel surface.
  The runner opens the manifest's `side_panel.default_path` as a normal tab,
  which exercises the same panel document, script and CSS, but not the panel
  chrome or `chrome.sidePanel` behavior. `chrome.sidePanel.open()` also requires
  a user gesture that CDP does not provide here.
- **No model or network.** The checks stop at extension startup, the bridge and
  panel rendering. They do not configure a provider, run an agent task, or touch
  remote sites; the only page is a local `127.0.0.1` fixture.
- **Headless extension support varies.** MV3 service workers and extension
  pages are reachable in the Chromium 156 new-headless mode used here. Older
  Chromium versions (and some vendor builds) do not load extensions headless;
  the runner then fails with `extension service worker target timed out` rather
  than pretending to pass. Use `--headed` under Xvfb on such builds.
- **Not a replacement for `docs/VERIFY.md`.** Real side-panel interaction,
  provider configuration, CDP tier, downloads and user-gesture paths still need
  the manual protocol.

## Troubleshooting

- Run with `--keep` and inspect `<profile>/chromium.log`; the tail is also
  printed on failure (benign D-Bus/GPU noise is filtered).
- `extension service worker target timed out` usually means the extension did
  not load; check the build (`npm run build`) and that `--load-extension` points
  at `dist/`.
- Increase `--timeout` on slow machines. A run typically takes 1–2 seconds
  after the build.
