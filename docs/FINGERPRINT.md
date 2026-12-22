# Tool-surface fingerprint

`scripts/fingerprint.mjs` hashes the model-facing surface covered by the
refactor contract:

- `toOpenAITools(DEFAULT_GROUPS)`
- `toolPromptIndex(DEFAULT_GROUPS)`
- `toolCatalogPrompt(DEFAULT_GROUPS)`

The expected hash lives in [`fingerprint.json`](fingerprint.json). It is checked
by `node scripts/verify.mjs` and can be checked directly with:

```sh
node scripts/fingerprint.mjs --check
```

## Why the baseline moved

The original refactor baseline was `3211f5f`, where the fingerprint was
byte-identical because the refactor did not change the model-facing surface.

The locator and handoff feature deliberately changes that surface:

- `page_click`, `page_select` and `page_hover` gained optional `role`, `name`
  and `text` locator fields; `page_type` gained `role`, `name` and
  `locatorText`.
- the `system` facade gained the `handoff` op and its `reason`/`instruction`
  arguments.
- the corresponding descriptions and property notes changed.

Keeping the old hash would therefore assert the wrong contract. The baseline
was regenerated for the feature commit and the reason is recorded in
[`fingerprint.json`](fingerprint.json). Any future deliberate tool-surface
change must run:

```sh
node scripts/fingerprint.mjs --write --commit=<feature-commit>
```

and explain the change in this file. An accidental change fails `verify`.
