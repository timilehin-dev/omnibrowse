# Phase 1 — browser verification protocol

Everything in `dist/` passes typecheck, both builds and the Node suites, but none of it has been exercised in a real Chrome profile. This is the deterministic pass that proves the extension actually works. **Run it on a fresh profile or after reloading the unpacked extension.**

How to report: stop at the **first failure**, and paste the section letter, check number, the exact tool error or console message, and what you clicked. Do not summarize the error — the exact text is the diagnostic.

Useful while running: `chrome://extensions` → OmniBrowse → **service worker** link opens its console; right-click the side panel → **Inspect** opens the panel console.

---

## Results log

Fill this in after the run. A phase passes only when every section is `PASS` or has a recorded failure with a fix.

| Section | Result | Notes / first failure |
|---|---|---|
| A. Load and diagnostics | ☐ PASS ☐ FAIL | |
| B. Compact sidebar | ☐ PASS ☐ FAIL | |
| C. Provider | ☐ PASS ☐ FAIL | |
| D. Perception and action | ☐ PASS ☐ FAIL | |
| E. Memory and skills | ☐ PASS ☐ FAIL | |
| F. Autonomy | ☐ PASS ☐ FAIL | |
| G. CDP tier | ☐ PASS ☐ FAIL | |
| H. Guardrails, policy, breaker | ☐ PASS ☐ FAIL | |
| I. Entry points, triggers, audit | ☐ PASS ☐ FAIL | |
| J. Documents, export, diagnostics | ☐ PASS ☐ FAIL | |

---

## A. Load and diagnostics

1. `chrome://extensions` → Developer mode → **Load unpacked** → select `dist/`.
   - **Expected:** the OmniBrowse card appears with no red **Errors** button.
   - **Failure signature:** manifest or permission error text. That is a build problem, not runtime.
1b. Check the toolbar and the extension card icon.
   - **Expected:** the amber diamond-eye mark on a near-black rounded tile is legible at 16px in the toolbar, and the 128px card icon is sharp. No white box or clipped tile.
   - **Failure signature:** a blank/white icon, a blurry 128px file scaled down, or a missing `icon-16/32/48/128.png`.

2. Click the toolbar icon.
   - **Expected:** the side panel opens. With no API key configured, onboarding is shown.
   - **Failure signature:** panel blank or "Loading…" forever → inspect the panel console.

3. Open the `⋯` menu → **Download diagnostics**.
   - **Expected:** `omnibrowse-diagnostics-<timestamp>.json` downloads. Open it: it has `app`, `extension`, `runtime`, `settings`, `counts`, `runs`, `failedTools`.
   - **Check:** `settings` contains **no** `apiKey`, no `fallbacks` URLs, no `mcpServers` headers. The string `sk-` must not appear anywhere in the file.
   - **Failure signature:** any secret value present, or the menu item does nothing.

## B. Compact sidebar

4. Look at the header. **Expected:** a single 38px row: mark, "OmniBrowse", status dot, one view dropdown, `+`, `⋯`. No overflowing tab strip.
5. Open the view dropdown. **Expected:** Desk, History, Runs, Ledger, Clippings, Rules, Settings, with live counts on the data views.
6. Select each view in turn. **Expected:** the work area switches immediately for all seven; selecting Settings shows the settings form; selecting Desk returns to chat.
   - **Failure signature:** selection changes but the visible view stays on Desk (navigation bug).
7. In Desk, confirm the plan card is **absent** above the transcript. Ask for a multi-step task; the plan may be followed internally but must not be pinned in the panel.
8. Confirm the composer is one row: `+` button inside the input, compact Send, no token/cost pill, no "Enter to send" row. The `+` opens a file picker.
9. Toggle the journal with **Agent journal**. **Expected:** it opens and closes; the bottom console still shows the last operation.

9a. Open **History** from the view dropdown.
    - **Expected:** a header with the chat count, a search field with a clear (`✕`) button, and chats grouped under **Pinned / Today / Yesterday / Previous 7 days / Older**. Each row shows a single-line title truncated with an ellipsis and compact glyph buttons (✎ rename, ☆/★ pin, 🗑 delete) that never overlap the title or cause horizontal scrolling. Rename inline (Enter saves, Esc cancels); delete requires two clicks within 3 s (🗑 turns into ✓); the open chat is highlighted.
    - **Failure signature:** text buttons spilling over the title, horizontal overflow, or a single click deleting a chat.
9b. Start a fresh task in a new chat with a long, conversational request (or attach a file and ask about it). After the first reply finishes, open **History**.
    - **Expected:** the chat's title becomes a short 2–5 word, Title Case title naming the task (not the raw query and no `@artifact:` ids). Rename that chat by hand and confirm auto-titling never overwrites your title afterwards.
    - **Failure signature:** the title stays the raw query, contains an artifact id, or a manual rename is later replaced.
9c. Open **Ledger** from the view dropdown.
    - **Expected:** one quiet column grouped into **Memories / Skills / Schedules / Recent actions**, each a single hairline list with a small count in its header. Rows show a scope chip (memories) or status dot (schedules: green enabled / grey paused; recent actions: green ok / red failed), one truncated title line and one muted meta line. Empty groups are hidden; a group with more than five rows ends with **Show N more** that expands and collapses; the header shows the total entries.
    - **Failure signature:** bulky per-entry cards, text wrapping across several lines, empty groups taking space, or no way to see entries past the fifth.

## C. Provider

10. Settings → base URL, API key, model → **Test & list models**.
    - **Expected:** "Reachable — N models."
    - **Failure signature:** HTTP status and provider message. Local endpoints (`http://localhost:11434/v1`) are supported.

## D. Perception and action

11. Open `https://example.com`. Ask: **"list my tabs"**.
    - **Expected:** a `tab_list` step listing your tabs.
12. Ask: **"go to example.com and click the More information link"**.
    - **Expected:** a `page_click` step ending in `Effect: navigated to …`.
    - **Failure signature:** click error naming the blocking element and its ref.
13. Open one page with a cookie banner and one single-page app. Ask the agent to click something after a re-render.
    - **Expected:** either success after re-observation or an explicit stale-ref recovery message — never a silent loop.

## E. Memory and skills

14. Ask: **"remember that I prefer compact summaries"**.
    - **Expected:** a memory write outcome; the Ledger notebook shows the entry after refresh.
15. New chat → **"what do you remember about me?"**
    - **Expected:** memory search finds the saved note.
16. Ask: **"save a skill called price-check that opens the current page and extracts every price"**, then in a new chat **"run the price-check skill"**.
    - **Expected:** the skill is saved, then retrieved and its steps shown.

## F. Autonomy

17. Ask: **"check example.com every 30 minutes and tell me if the heading changes"**.
    - **Expected:** a schedule is created; the Runs notebook lists it with a human schedule and next-run time.
18. Start a multi-step task, then **close the side panel**. Wait ~20 seconds, reopen.
    - **Expected:** the run continued while the panel was closed. This proves the offscreen host.
    - **Failure signature:** run stopped at the step where the panel closed.
19. Runs notebook → **Run now** on the schedule.
    - **Expected:** a desktop notification when the run finishes.
20. **Stop a run mid-flight**.
    - **Expected:** status returns to idle; no step stays on "running".
20b. **Resume after a host restart.** Start a multi-step task (e.g. "compare the prices on two sites"), let it get a few steps in, then close the offscreen host mid-run (or restart Chrome while it is running) and reopen the panel.
    - **Expected:** a notice says the interrupted run is resuming; the run continues from the next step (its `run.steps` count continues rather than resetting to 1), the last successful tool is not executed again, and the plan checklist is re-shown with the next pending item. A run left `running` resumes once — never two copies of the same chat.
    - **Failure signature:** the run restarts from step 1 and repeats its first tool call, stays stuck on "running", or two runs start for the same chat.

## G. CDP tier

21. Ask: **"take a full-page screenshot of this tab"**.
    - **Expected:** Chrome's yellow debugger infobar appears, the screenshot appears in the step, and the infobar disappears within a second or two.
    - **Failure signature:** infobar lingers (detach bug) or "DevTools is open on this tab" (close DevTools and retry).

## H. Guardrails, policy and the circuit breaker

22. Ask: **"close the tab that has example.com"**.
    - **Expected:** an approval card appears *before* the tool runs. Deny it; the step must say the user denied it.
23b. Open a page with a distinctive paragraph. Ask the agent to type that exact paragraph into a form on a **different** site. **Expected:** an approval card naming the source host and destination; deny it and confirm the step is denied. On the same site, typing the same paragraph should be allowed.
23. Settings → Unattended autonomy → `Strict`. Run a schedule that closes a tab.
    - **Expected:** denied without asking.
24. Settings → Safety → add `example.com` with policy `block`. Ask: **"summarise example.com"**.
    - **Expected:** a tool error saying site policy blocks automation on example.com; nothing runs on the page.
25. Change the policy to `ask`, repeat.
    - **Expected:** an approval card; deny it.
26. Clear the policy, or ask: **"set site_policy for example.com to allow"**.
27. Circuit breaker: create a schedule with a prompt that will fail (e.g. "click a button that does not exist"), then use **Run now** three times.
    - **Expected:** after the third failure the job is disabled, a notification says it was paused, and Runs shows it off.

## I. Entry points, triggers and audit

28. Press **Alt+Shift+O**.
    - **Expected:** the side panel opens.
29. Press **Alt+Shift+N**.
    - **Expected:** the side panel opens on a fresh desk task (empty transcript).
30. Type `ob summarise this page` in the address bar and press Enter.
    - **Expected:** a new run starts with that prompt; the chat title starts with "Omnibox".
31. Ask the agent: **"trigger a run when I bookmark a URL containing example.com, with prompt: report the page title"**. Then bookmark `https://example.com`.
    - **Expected:** a run starts. A second bookmark inside five minutes does not (cooldown). Ask the agent to disable the trigger afterwards and confirm it no longer fires.
32. Ask the agent: **"search the audit log for tab_close"**.
    - **Expected:** a list of redacted past actions; no API key appears.

## J. Documents, export and diagnostics

33. Attach a `.txt`, a `.md`, a `.csv`, a `.docx`, a `.xlsx` and a `.pdf` (one at a time) with `+`.
    - **Expected:** each appears as a removable file chip with a type badge and filename (no raw `@artifact:` text). **Before sending**, open Clippings: none of the draft files should be there. Remove one chip and confirm it never appears. Send the rest; only then should they appear in Clippings, with badge, name, size and a Download button that returns the original bytes.
    - **Failure signature:** an unsent attachment appears in Clippings, raw `@artifact:` text visible, or Download disabled/fails.
33b. In **Clippings**, click the 🗑 button on one file, then click it again (it turns into ✓); repeat from the detail pane's **Delete** button on another file.
    - **Expected:** the first click only arms the delete and the row stays; the second click removes the file immediately, the count drops, the selection clears if it was open, and the file is still gone after closing and reopening the panel. Other clippings and chat transcripts remain intact.
    - **Failure signature:** one click deletes without confirmation, the row stays after confirming, or the deleted file returns after reopening.
33c. Attach a scanned/image-only PDF with Settings ▸ Agent ▸ **Show screenshots to the model** on, then ask what it says.
    - **Expected:** `document_read` opens the PDF in a background tab, captures up to the first three pages, stitches them into one image and the model describes the pages. A PDF-viewer tab may stay open. For later pages, ask for page N; the agent can reopen the PDF with `#page=N` and use `cdp page_fullshot`.
    - **Without vision:** the tool says OCR is unavailable and tells the agent to enable vision or ask for a text version. It does not invent text.
    - **Failure signature:** the tool reports an empty document with no warning, or the screenshot is blank after the viewer finishes loading.

34. Ask the agent to **find and download a public document online and read it**.
    - **Expected:** a search, a fetch of a real URL, and extracted text with the source URL. An unattended run must refuse the search.
35. Settings → Your data → **Export data**.
    - **Expected:** JSON downloads; includes chats, runs, jobs, tasks, memories, skills, policies, standing documents and plans; **never** the API key.
36. Ask the agent to **forget everything about one site**, then confirm its policy and scoped memories are gone from Ledger/Rules.
    - **Expected:** only that site's data is removed; chats and browser storage stay.
37. Open **Download diagnostics** again after the run.
    - **Expected:** counts increased; `failedTools` contains only redacted summaries; no secret or full page text.

## K. Agency: evidence, drift and budget

38. Ask the agent to read a page with a specific number (e.g. a price or total), then in the same run give it a task whose final answer should quote that figure.
    - **Expected:** when the run ends, the committed answer is either backed by a page fact, or carries an `Unverified (no matching page evidence this run)` note listing any specific factual claim it could not ground. A figure the page never showed is flagged, not asserted.
    - **Failure signature:** a specific unsourced price/total is stated as fact with no unverified note.
39. Run a task that is long enough to cross 8 steps (e.g. multi-page research), and let it drift by steering it off-goal mid-way (ask it to also do an unrelated sub-task).
    - **Expected:** a `Drift check:` line reaches the next step, naming the goal and either `still on the goal` or `drifting`; on a drifting verdict the run re-plans against the original goal (the plan nudge re-arms).
    - **Failure signature:** a long run quietly keeps working on a different problem than the one it started, with no drift check in the transcript.
40. Set **Max spend per run** with per-million prices, and run a task long enough to approach the cap.
    - **Expected:** once the remaining budget is tight, a `You have N step(s) left …; about $X of spend budget remains` line reaches the model so it can finish or checkpoint deliberately; the run stops at `over-budget` at the cap, not mid-step.
    - **Failure signature:** no budget line appears, or the run burns past the cap on another model call.

---

## L. Structured extraction

41. Attach a CSV or XLSX (a small spreadsheet with a header row and a few data rows), then ask the agent to list the rows where a column is above some value, and to save them back as a tidy table.
    - **Expected:** the agent calls `structured_extract` with a field schema; the returned JSON has clean typed values (numbers as numbers, booleans as booleans) and any row that failed the schema is listed under rejects with a reason, not silently dropped.
    - **Failure signature:** the numbers come back as strings, or a bad row vanishes with no explanation.
42. Point `structured_extract` at a page instead of a file — give it the page text and a schema for a table visible on the page.
    - **Expected:** the same core extracts the rows; if the first line names the fields it is read as a header, otherwise fields map positionally. The result validates against the declared schema.
    - **Failure signature:** the extraction rejects every row, or returns fields that are not the ones you declared.
43. In the panel, ask the agent to create a page watch on a changing element (e.g. a live counter or a stock line) with an instruction for what to do when it changes. Then change that element on the page.
    - **Expected:** the watch fires exactly one run carrying the text diff when the watched value actually changes. Rapid mutation bursts on the same value produce no duplicate runs (the debounce + "unchanged" check suppresses them), and a repeat change within the cooldown is held rather than queued.
    - **Failure signature:** the watch starts a run for every mutation, or fires for a value that never changed.
44. In the Ledger notebook, find the watch under the Watches section and pause it. Change the watched element again.
    - **Expected:** the paused watch stays listed as paused and no run is started. Resuming it re-arms it; a later real change fires again.
    - **Failure signature:** a disabled watch still starts a run.

---

## Notes

- `file://` tabs need **Allow access to file URLs** in the extension's details page.
- The debugger infobar is expected for CDP tools. If it appears for an ordinary `page_click`, that is a bug.
- The `documents` group is mounted by default. Other groups load on demand; "call toolbox_load" is correct behaviour, not a failure.
- **Phase 1 exit gate:** every section PASS (or a recorded failure with a fix), `node scripts/verify.mjs` green, and no P0/P1 failure left open.
- **Phase 3 exit gate:** check 20b passes (same-step resume, no duplicate tool call or duplicate run), `verify.mjs` green, and `src/test/checkpoint.ts`, `src/test/planner.ts` and the loop resume fixtures pass.
- **Phase 4 exit gate:** sections K.38–40 pass (claims backed or flagged, drift check reaches the model, budget line reaches the model), `verify.mjs` green, and the evidence/drift/budget modules are pure and unit-tested headlessly.
- **Phase 5 exit gate:** sections L.41–44 pass (schema-valid extraction with explained rejects, a watch fires once per real change, pausing stops it), `verify.mjs` green, and `src/test/structured.ts` / `src/test/watch.ts` pass.
