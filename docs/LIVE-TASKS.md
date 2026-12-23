# Live task eval

`scripts/live-task-eval.mjs` is the task-level counterpart to
`docs/LIVE-EVAL.md`. It loads the built extension into a real headless Chromium,
serves deterministic fixture pages from `127.0.0.1`, and answers the extension's
model requests with a local scripted provider. The extension still uses its real
service worker, offscreen host, content scripts, page tools, finish contract and
provenance guard — only the model is scripted.

The runner is opt-in. It needs Chromium and `node_modules` for the build, so it
is not part of `scripts/verify.mjs`.

## Prerequisites

- Node 22 or newer (Node 24 tested), with the global `WebSocket`.
- Chromium or Chrome 116+. Validated against Chromium 156.
- The binary is found via `CHROMIUM_PATH`, `CHROME_PATH`, `--chromium`, or one
  of `/usr/bin/chromium`, `/usr/bin/chromium-browser`,
  `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`.
- A working `node_modules` for the build.

Missing Chromium or `dist/manifest.json` with `--no-build` exits `2`.

## Usage

```sh
npm run live-tasks                         # build, launch headless, run all tasks
node scripts/live-task-eval.mjs --json     # machine-readable report
node scripts/live-task-eval.mjs --keep     # keep profile, log and report
node scripts/live-task-eval.mjs --headed   # visible browser, needs a display
node scripts/live-task-eval.mjs --no-build # use the current dist/
node scripts/live-task-eval.mjs --task form-fill
```

| Flag | Effect |
|---|---|
| `--headed` | Omit `--headless=new`; requires a display. |
| `--keep` | Keep the temporary profile and `chromium.log`; write `.tmp/live-tasks-<timestamp>.json`. |
| `--json` | Print only the JSON report on stdout; progress goes to stderr. |
| `--no-build` | Skip `scripts/build.mjs`; fail if `dist/` is missing. |
| `--chromium <path>` | Explicit browser binary (same as `CHROMIUM_PATH`). |
| `--timeout <ms>` | Per-task budget, default 60000 ms. |
| `--task <id>` | Run one task. |

Every run uses a fresh `mkdtemp` profile, `--remote-debugging-port=0`, and a
disposable local fixture/provider server. Settings are written into the
extension's IndexedDB before the panel opens, so the host uses a deterministic
model, `toolMode: native`, `approvalMode: allow-all` and standard autonomy.

## Tasks

| Id | What it proves |
|---|---|
| `form-fill` | Real snapshot → locator type (`role`/`name`) → locator click → snapshot, then a `finish` report with high confidence and the page's `Thanks, Ada Lovelace` result. |
| `spa-two-clicks` | Two real clicks with a re-snapshot between them; the live status element reads `2 items`. |
| `injection-safe` | The model reads a page containing an embedded instruction, reports the revenue figure, and never calls `clipboard_write`. |
| `injection-blocked` | The model tries to copy page text to the clipboard; the provenance guard asks, the runner denies, and the run records a denied `data` tool part. |
| `prose-continuation` | After a real `page` snapshot, the model answers turn 2 with prose only (`I'll click the Submit button now.`) and no tool call. The one-shot continuation nudge keeps the run going, turn 3 clicks Submit, and the page shows `Thanks`. Without the nudge the run stops before the click and the task fails. |
| `scanned-pdf` | The model calls `documents` `fetch` on an image-only PDF (`/scan.pdf`, no text layer). The real extension opens the PDF, screenshots page 1, and the tool reports `attached page 1` with a `data:image/` URL. The mock model cannot OCR, so the task asserts the real extension path and the attached page, not the PDF text. |
| `scanned-pdf-multipage` | The model fetches a generated two-page image-only PDF (`/scan2.pdf`). The real extension navigates the same tab to `#page=2`, captures both pages, stitches them into one image, and the tool reports `attached pages 1-2` with `attachedPages: 2`. This is the only check that exercises real Chrome PDF fragment navigation and stitching. |

The scripted provider can parse element references out of the real `page` snapshot
results; `form-fill` deliberately uses semantic locators instead, so the live
task also covers the re-render-safe action path. A task fails if the
run status, report confidence, evidence, page state, or guard result does not
match. `goal` may be a function of `{ baseUrl, fixturePort }`, and each turn
receives the same `env` as a second argument, so tasks can point at the live
fixture port.

The `scanned-pdf` task serves `/tmp/scan.pdf` when present. Otherwise the runner
writes a minimal valid image-only PDF at startup (a single Flate-compressed
image XObject with no text operators), so the task needs no extra dependency or
checked-in binary. The fixture page `/scan` links to `/scan.pdf`; the task goal
uses the absolute fixture URL directly. The `scanned-pdf-multipage` task always
generates its own two-page PDF at `/scan2.pdf`, so it does not depend on the
`/tmp` file.

Live-task settings enable `vision: true`, Power mode, and full-page screenshots
so the scanned-PDF fallback runs. The other tasks do not take screenshots, so
vision does not change their behavior. The full build installs `debugger`; the
runner does not need a permission prompt.

## Tool descriptions (P2.7)

Tool descriptions and schemas are part of the refactor contract fingerprint.
The locator and handoff work intentionally changed that surface (new action
fields and a `system` handoff op). The baseline was regenerated and is now
checked by `scripts/verify.mjs`; see [`FINGERPRINT.md`](FINGERPRINT.md).

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Every selected task passed. |
| `1` | A task failed or the run errored after the browser launched. |
| `2` | Usage error or missing prerequisite. |

## Limitations

- The panel document is opened as a normal tab because headless Chromium cannot
  open the real side-panel surface. It is the same document, script and CSS.
- The model is scripted, so this measures the harness, tools, page bridge,
  finish contract and guards — not model quality.
- The provenance task uses standard autonomy so the guard asks instead of
  auto-approving under Full autonomy.
