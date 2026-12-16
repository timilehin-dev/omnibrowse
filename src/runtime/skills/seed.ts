import type { Skill, SkillParam } from "../../shared/types";
import { db } from "../../lib/db";
import { getSkill, saveSkill } from "./store";

/**
 * The starter skill kit.
 *
 * A fresh install has an empty skill index, so the loop's skill block is silent
 * and the model improvises everything. Seeding a few built-in procedures on
 * the very first host start gives the index something to offer from step one.
 *
 * Seeding rules:
 *  - only when the kv marker `starter-skills` is absent (first host start);
 *  - a starter whose name already exists is skipped, never overwritten, so a
 *    user who edited or re-learned a starter keeps their version;
 *  - the marker is written even when everything already existed, so a later
 *    user deletion of a starter is respected and never re-seeded.
 */

export type StarterSkillInput = {
  name: string;
  description: string;
  whenToUse: string;
  params?: SkillParam[];
  body: string;
  tags?: string[];
};

const STARTERS: StarterSkillInput[] = [
  {
    name: "Compare two sites",
    description:
      "Read one field (price, plan, feature) from two sites and report it side by side.",
    whenToUse:
      "The user asks to compare the same thing across two or more sites - prices, plans, specs.",
    params: [
      { name: "field", description: "What to read from each site, e.g. 'annual price'.", required: true },
      { name: "site_a", description: "URL of the first site.", required: true },
      { name: "site_b", description: "URL of the second site.", required: true }
    ],
    tags: ["comparison", "pricing", "research"],
    body: `1. Open site A in a tab. Call page_snapshot, then page_find for the field. Read the exact value with page_text.
2. Repeat for site B in its own tab.
3. Report a side-by-side: one line per site with the value and where it came from. Note anything missing or paywalled.
When the two sites are independent, you may instead run both halves in parallel with task_fanout and merge the two results.`
  },
  {
    name: "Summarise a long page",
    description:
      "Turn an article, docs page or long list into a short structured summary with key figures.",
    whenToUse:
      "The user asks for a summary, the key points, or 'what is this about' of a content-heavy page.",
    params: [{ name: "focus", description: "Optional angle to prioritise, e.g. 'numbers only'." }],
    tags: ["summary", "article", "reading"],
    body: `1. Prefer page_text (with a main/article selector when available) over a full snapshot - it is far cheaper.
2. If the text is truncated, read the rest in chunks instead of re-snapshotting.
3. Reply with 3-6 bullets: the headline claim, the key figures (quoted exactly), and anything that contradicts the user's assumption.
Never invent a figure that is not on the page.`
  },
  {
    name: "Fill a form",
    description:
      "Fill a form's fields from the user's instructions and verify, without submitting unless asked.",
    whenToUse:
      "The user gives field values to enter - search boxes, filters, settings forms, checkout steps short of payment.",
    params: [{ name: "fields", description: "The fields and values to set, in the user's words.", required: true }],
    tags: ["form", "input", "settings"],
    body: `1. page_snapshot the form; map each requested field to a reference by its label.
2. page_type each reference one at a time; for selects use the option's text, not a guess.
3. Verify: re-snapshot (or read the values) and confirm each field actually shows the requested value.
4. Do NOT submit, save, or pay unless the user explicitly asked for that step. Say which step you stopped at.
If a reference goes stale between steps, re-snapshot and re-find the field by role and name before retyping.`
  },
  {
    name: "Extract structured data",
    description:
      "Pull structured records (prices, listings, rankings) out of a page as clean rows, optionally saved to a CSV file.",
    whenToUse:
      "The user wants a table or list of values from a page - rows of data, not a summary.",
    params: [
      { name: "record", description: "What one record is, e.g. 'a product with name and price'.", required: true }
    ],
    tags: ["data", "table", "extraction", "csv"],
    body: `1. page_find the table or listing region; expand just that subtree with page_node instead of re-reading the whole page.
2. Read the region with page_text; emit one line per record with the requested fields.
3. Report the record count and anything that did not fit the shape (missing price, collapsed rows).
4. If the user wants the data as a file, write each row as a CSV line (quote any cell containing a comma, quote, or newline) and save it with data_save, e.g. reports/prices.csv. Then tell them the filename.
For pages where the data is rendered visually only, take page_fullshot and read it with vision if your endpoint supports it.`
  },
  {
    name: "Scrape table to CSV",
    description:
      "Turn a table or list on a page into a real .csv file the user can open in Excel or Sheets.",
    whenToUse:
      "The user says 'export this table', 'scrape these rows to a csv', or wants the data in a spreadsheet.",
    params: [
      { name: "table", description: "Which table/list on the page, and what columns to keep.", required: true },
      { name: "filename", description: "Where to save it, e.g. reports/inventory.csv." }
    ],
    tags: ["csv", "export", "scrape", "table"],
    body: `1. Locate the table with page_find; expand it with page_node so you only read the rows you need.
2. Read the cells in order with page_text. Build the CSV in memory: one header row, then one line per row, comma-separated.
3. Quote any cell that contains a comma, a double quote, or a newline; double any quote inside a quoted cell. Join lines with CRLF. Keep the column order identical to the header row.
4. Save the result with data_save to the filename the user gave (default reports/<table>.csv). Tell them the exact filename and the row count.
5. If the table is paginated or lazy-loaded, page through it (click next / scroll) and keep appending rows before saving - the file must contain the whole table, not one page of it.`
  },
  {
    name: "Newsletter signup",
    description:
      "Find the sign-up form on a site, enter the user's email, submit it, and confirm the subscription actually went through.",
    whenToUse:
      "The user says 'sign me up for the newsletter', 'subscribe me', or gives an email to add to a mailing list.",
    params: [
      { name: "email", description: "The email address to subscribe with.", required: true }
    ],
    tags: ["newsletter", "subscribe", "email", "form"],
    body: `1. page_snapshot and page_find the newsletter / email / 'join' / 'subscribe' region; expand it with page_node.
2. Type the email into the address field (the input with type=email or an 'email' label).
3. If there is a visible submit button ('Subscribe', 'Sign up', 'Join'), click it.
4. Verify the result: a thank-you message, a confirmation prompt, or the field clearing. If a second confirmation step (double opt-in) appears, tell the user and its link rather than clicking it yourself.
5. Report exactly what happened - subscribed, needs a confirmation email, or the form was not found. Never invent success.`
  },
  {
    name: "Recover a stale reference",
    description:
      "Re-find a replaced element after a navigation or re-render, and retry the action exactly once.",
    whenToUse:
      "A click or type failed because the element reference no longer exists, changed, or is not visible.",
    tags: ["recovery", "snapshot", "stale-ref"],
    body: `1. Call page_snapshot again - references belong to the document they came from and die on navigation.
2. Re-find the element by role and name from the fresh snapshot.
3. Retry the action once. If it fails a second time, the target may genuinely be gone or blocked - stop and report what you observed instead of looping.
Never reuse an old reference string after a full navigation.`
  }
];

const MARKER_KEY = "starter-skills";

export type SeedResult = { seeded: number; skipped: number };

/** Seed the starter kit on first start. Idempotent and user-safe. */
export async function seedStarterSkills(): Promise<SeedResult> {
  const marker = await db.get<{ key: string; value: unknown }>("kv", MARKER_KEY);
  if (marker) return { seeded: 0, skipped: 0 };

  let seeded = 0;
  let skipped = 0;
  for (const starter of STARTERS) {
    const existing = await getSkill(starter.name);
    if (existing) {
      skipped += 1; // The user has this skill in their own form - never overwrite it.
      continue;
    }
    await saveSkill(starter);
    seeded += 1;
  }

  // Write the marker even when nothing was seeded, so a later deletion of a
  // starter is a deliberate user choice and is not undone on the next start.
  await db.put("kv", {
    key: MARKER_KEY,
    value: { seededAt: Date.now(), seeded, skipped }
  });

  return { seeded, skipped };
}

/** The starter names, for tests and the panel. */
export function starterSkillNames(): string[] {
  return STARTERS.map((starter) => starter.name);
}
