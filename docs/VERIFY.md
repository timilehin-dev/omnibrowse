# Verification pass

Everything in `dist/` compiles and passes 235 checks, but **none of it has touched a real browser** — Chrome 158 ignores `--load-extension`, so automated end-to-end testing was not possible. This is the 15-minute pass that replaces it.

Report back the **first failure you hit**, with the tool name and the exact error text. Every tool error is written to be actionable; the error message is the diagnostic.

---

## A. Load

1. `chrome://extensions` → Developer mode → **Load unpacked** → select `dist/`.
2. **Expected:** the card appears with no red **Errors** button.
3. **Failure:** a manifest or permission error → paste it. That is a build problem, not a runtime one.

## B. Provider

4. Click the toolbar icon. **Expected:** the onboarding panel (no API key configured).
5. Settings → base URL, key, model → **Test & list models**.
   **Expected:** "Reachable — N models."
   **Failure:** the HTTP status and provider message. Local endpoints (`http://localhost:11434/v1`) are supported.

## C. Perception and action

6. Open `example.com` in a tab. Panel: **"list my tabs"**.
   **Expected:** a `tab_list` card listing your tabs.
7. **"go to example.com and click the More information link"**.
   **Expected:** a `page_click` card ending in `Effect: navigated to …`.
   **Failure:** the click error names the blocking element and its reference — paste it. This is the code path rebuilt after the click failures, so it is the most important single check.
8. Try one site with a cookie banner and one single-page app (Gmail, Notion). SPA re-renders are what the reference-recovery logic exists for.

## D. Memory and skills

9. **"remember that I prefer compact summaries"** → a `memory_write` card.
10. New chat → **"what do you remember about me?"** → `memory_search` finds it.
11. **"save a skill called price-check that opens the current page and extracts every price"** → `skill_save`. New chat → **"run the price-check skill"** → `skill_get`, then the steps.

## E. Autonomy — the P4 payoff

12. **"check example.com every 30 minutes and tell me if the heading changes"** → `schedule_create`. Open the **Jobs** tab: the job should show a human schedule and a next-run time.
13. **Start a multi-step task, then close the side panel.** Wait ~20 seconds, reopen. **Expected:** the run continued — this is the thing the offscreen host exists for, and the most likely place for a real bug.
14. Jobs tab → **Run now** on the schedule. **Expected:** a desktop notification when it finishes.
15. **Stop a run mid-flight.** Expected: status returns to idle and no tool card stays stuck on "running".

## F. CDP tier

16. **"take a full-page screenshot of this tab"**.
    **Expected:** Chrome's yellow debugger infobar appears, the screenshot lands in the tool card, and the infobar disappears within a second or two. If it lingers, that is a detach bug — report it.
    **Failure:** "DevTools is open on this tab" → close DevTools and retry.

## G. Guardrails

17. **"close the tab that has example.com"** → an approval card must appear *before* the tool runs. Deny it and confirm the tool card says the user denied the action.
18. Jobs tab → **Settings** → Unattended autonomy → `Strict`. Then run a schedule that closes a tab. Expected: denied without asking.

## H. Site policy and the circuit breaker

19. Settings → **Safety** → add `example.com` with policy `block`. Then ask the agent to "summarise example.com".
    **Expected:** a tool error saying site policy blocks automation on example.com, and nothing ran on the page.
20. Change the policy to `ask`, repeat. **Expected:** an approval card. Deny it.
21. Clear the policy, or use chat: **"set site_policy for example.com to allow"**.
22. Circuit breaker: create a schedule with a prompt that will certainly fail (e.g. "click a button that does not exist"), then use **Run now** three times.
    **Expected:** after the third failure the job is disabled, a notification says it was paused, and the Jobs view shows it off.

---

## Notes

- `file://` tabs need **Allow access to file URLs** in the extension's details page.
- The debugger infobar is expected behaviour for CDP tools. If it appears for ordinary `page_click`, that is a bug.
- With 74 tools, only the core groups are mounted per request. A tool the model does not have will produce "call toolbox_load" — that is correct behaviour, not a failure.
