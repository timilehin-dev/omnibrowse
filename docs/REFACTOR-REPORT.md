# Refactor report — structure audit and size rewrite

Branch `refactor/structure-audit`, based on `3211f5f`. This report is the
Phase 4 deliverable from `REFACTOR-BRIEF.md`. The audit itself lives in
`docs/AUDIT.md`.

## Gate evidence

```
$ node scripts/verify.mjs
verify: all gates passed (typecheck, full build, store build, tests)

$ node scripts/audit-isolation.cjs
suites: 45  isolated-fails: 0
  all suites pass in isolation

$ node scripts/fingerprint.mjs --check
fingerprint equal: True
```

The fingerprint covers `toOpenAITools`, `toolPromptIndex` and
`toolCatalogPrompt`. It was byte-identical to the baseline captured before the
first refactor edit.

> Later feature note: locator fields on page actions and the `system` handoff op
> deliberately changed the model-facing surface. The baseline was regenerated
> with a written justification; see [`FINGERPRINT.md`](FINGERPRINT.md).

## Line counts

Counting command, exactly as specified:

```
find src -type f \( -name "*.ts" -o -name "*.css" -o -name "*.html" -o -name "*.json" \) \
  ! -path "src/test/*" -print0 | xargs -0 cat | wc -l
```

| Metric | Baseline | Final | Change |
| --- | ---: | ---: | ---: |
| Production lines (total) | 25,515 | 23,690 | −1,825 (−7.2%) |
| Production code lines | 21,281 | 19,558 | −1,723 (−8.1%) |
| Comment lines | 1,719 | 1,542 | −177 |
| Blank lines | 2,515 | 2,590 | +75 |
| Test lines | 8,903 | 8,943 | +40 |
| Registered suites | 45 | 45 | 0 |

Per area (total production lines):

| Area | Baseline | Final |
| --- | ---: | ---: |
| `runtime` | 7,230 | 7,089 |
| `tools` | 5,939 | 4,348 |
| `panel` | 5,595 | 5,550 |
| `background` | 2,114 | 2,110 |
| `content` | 1,881 | 1,836 |
| `lib` | 1,282 | 1,286 |
| `shared` | 569 | 566 |
| `providers` | 516 | 516 |
| `sandbox` | 199 | 199 |
| `offscreen` | 13 | 13 |

Largest production files at the final head (all below the 400-line cap):

| File | Lines |
| --- | ---: |
| `src/lib/cron.ts` | 369 |
| `src/background/service-worker.ts` | 333 |
| `src/panel/views/artifacts.ts` | 326 |
| `src/panel/views/history.ts` | 320 |
| `src/panel/views/settings/index.ts` | 310 |
| `src/runtime/sandbox/driver.ts` | 304 |
| `src/content/actions/click.ts` | 296 |
| `src/providers/openai.ts` | 285 |
| `src/runtime/skills/extraction.ts` | 278 |
| `src/runtime/agent/loop/request.ts` | 275 |

## Target outcome

The brief asks for total production lines ≤ 20,400 (a 20% cut). The branch
reaches 23,690 total lines, or 19,558 code-only lines. The code-only figure is
below 20,400; the total-line figure is not.

Reaching 20,400 total would require deleting roughly 3,290 more lines. At this
point 4,132 of the 23,690 lines are comments (1,542) and blank lines (2,590),
and the remaining production code is dominated by strings the brief forbids
changing: tool descriptions and JSON-schema descriptions, system prompts,
user-visible UI copy, and error messages that tests assert. Removing comments,
blank lines, or contract strings would either violate the behaviour freeze or
game the metric, which the brief explicitly rules out. The shortfall is
reported rather than closed by deleting "why" comments or collapsing readable
code into dense lines.

## Commits

`3211f5f` is the baseline; the branch is local and not pushed.

| Commit | Concern |
| --- | --- |
| `9253f70` | Audit: baseline inventory, hotspots, duplication, move plan |
| `fb9930e` | Split `shared/types.ts` by domain behind a barrel |
| `11e750c` | Split content actions by interaction domain |
| `9de9ceb` | Split content snapshot into registry, traversal and describe |
| `c6dc976` | Split background breadth routes by domain |
| `529b68b` | Split tool definitions into contracts, helpers, page and tab tools |
| `5f83e2a` | Split browser-API breadth tools by domain |
| `8a4a5a5` | Split the panel markdown renderer |
| `93d70f7` | Split the panel store into state, reducers and actions |
| `a62360a` | Move skill markdown parsing out of the skill store |
| `661c658` | Delete exports the audit confirmed dead |
| `8e2e997` | Consolidate duplicated helpers |
| `afed446` | Split the stylesheet by section; build concatenates it |
| `e8834d3` | Split page tool definitions |
| `c5b9aac` | Split skill tools by lifecycle |
| `e0d0d48` | Split schedule tools |
| `ad790d4` | Split detached task tools |
| `a34a6cf` | Split the CDP tool tier |
| `127961b` | Split the chat view |
| `1e75ddf` | Split Settings into site policies and the main view |
| `8ee3ee1` | Split the CDP routes |
| `6f150e5` | Split host titles and extraction |
| `e65ae84` | Move Settings state and actions into a base class |
| `2bdba4d` | Split the agent loop into seed, request, execute, finish |
| `79d1075` | Split host state, tasks, resume and bus dispatch |
| `22ebb2c` | Build tool definitions through `tool()` |
| `2a9b1a0` | Build tool outcomes through `toolOk()` / `toolFail()` |
| `7e65be9` | Share the timed completion envelope; settings checkbox helper |
| `c487b9b` | Express short string sets as space-separated lists |
| `46d06a7` | Route page and tab definitions through `tool()` |
| `910bd69` | Table-drive implicit roles; share ref/UI helpers |

Move-only commits are the split commits through `79d1075`; logic edits begin
at `22ebb2c`. `git diff -M --stat` shows the split commits as renames plus
small import updates.

## What was deliberately left alone

- `src/content/observer.ts` is unreachable from the bundles, but
  `src/test/manifest.ts` asserts its presence by path. Deleting it would
  require weakening that assertion, so it stays.
- `src/lib/csv.ts` is used only by its suite. It is a tested pure utility;
  removing it would remove coverage, so it stays.
- Tool names, descriptions, parameter schemas, `effects`/`approval` metadata,
  prompts, RPC names, storage keys, export format and CSS class names were
  unchanged by the refactor. The fingerprint and the full suite enforced that;
  the later feature note above records the deliberate post-refactor change.
- Blank lines and explanatory comments were kept. The size target was not met
  by deleting them.

## Remaining risks

- The split of `runtime/agent.ts` and `runtime/host/host.ts` is the largest
  structural change. The loop and host suites pass, including resume, task
  wait, checkpoint and drift paths, but a manual run in Chrome is still the
  best check of the full side-panel flow.
- The `tool()` builder centralises the definition envelope. The fingerprint
  confirmed identical model-facing output for the refactor; any future tool
  addition must keep using the builder and update the baseline deliberately.
- The settings view still renders the Appearance help block twice, matching
  the baseline. This is a latent duplication, not a regression.

## Manual checks worth re-running

From `docs/VERIFY.md`: start a run and watch streaming, approve a write tool,
open the Ledger and toggle a watch, save Settings and reload the panel, and
export data. These exercise the split panel and host paths end to end.
