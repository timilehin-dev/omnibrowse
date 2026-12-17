import assert from "node:assert/strict";
import { installIdbShim } from "./idb-shim";
import { db } from "../lib/db";
import { deleteSkill, getSkill, listSkills, skillIndex } from "../runtime/skills/store";
import { seedStarterSkills, starterSkillNames } from "../runtime/skills/seed";

installIdbShim();

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

const NAMES = starterSkillNames();

async function wipeSkills(): Promise<void> {
  for (const skill of await listSkills()) await deleteSkill(skill.id);
}

async function freshInstall(): Promise<void> {
  await wipeSkills();
  await db.delete("kv", "starter-skills");
}

console.log("\nstarter skill kit");

await check("a fresh install seeds the whole starter kit", async () => {
  await freshInstall();
  const result = await seedStarterSkills();
  assert.equal(result.seeded, NAMES.length, "every starter was seeded");
  assert.equal(result.skipped, 0, "nothing pre-existed to skip");

  for (const name of NAMES) {
    const skill = await getSkill(name);
    assert.ok(skill, `starter "${name}" is present`);
    assert.ok(skill!.description.length > 0, "each starter carries a description");
    assert.ok(skill!.body.length > 0, "each starter carries a procedure body");
    assert.equal(skill!.version, 1, "a fresh starter is version 1");
  }
});

await check("seed is idempotent: a second start re-seeds nothing", async () => {
  await freshInstall();
  await seedStarterSkills(); // first start sets the marker
  const again = await seedStarterSkills();
  assert.equal(again.seeded, 0, "the marker makes seeding a once-per-install act");
  assert.equal(again.skipped, 0);
});

await check("a user's own skill is never overwritten by a starter", async () => {
  await freshInstall();
  // Pre-create one starter's name as a user-owned skill with a distinctive body.
  const target = NAMES[0];
  await db.put("skills", {
    id: "user-owned",
    name: target,
    description: "user's own words",
    whenToUse: "",
    params: [],
    body: "user edited body",
    version: 4,
    tags: [],
    createdAt: 0,
    updatedAt: 0,
    uses: 0,
    successes: 0
  });

  const result = await seedStarterSkills();
  assert.equal(result.seeded, NAMES.length - 1, "the other starters were seeded");
  assert.equal(result.skipped, 1, "the user-owned starter was skipped");

  const fresh = await getSkill(target);
  assert.equal(fresh?.id, "user-owned", "the user's skill kept its id");
  assert.equal(fresh?.body, "user edited body", "the user's edits were not clobbered");
  assert.equal(fresh?.version, 4, "no version bump was forced onto the user's skill");
});

await check("a deleted starter is not re-seeded on a later start", async () => {
  await freshInstall();
  await seedStarterSkills(); // first start: seeds all, sets marker
  const victim = NAMES[NAMES.length - 1];
  await deleteSkill(victim);

  const result = await seedStarterSkills(); // later start
  assert.equal(result.seeded, 0, "the marker means later starts do not re-seed");
  assert.equal(await getSkill(victim), undefined, "the user's deletion was respected");
});

await check("a starter is discoverable through the skill index by keyword", async () => {
  await freshInstall();
  await seedStarterSkills();
  const index = await skillIndex("compare the price on two sites", 5);
  assert.match(index, /Compare two sites/i, "the comparison starter is offered for a compare goal");
});

console.log(`\n${passed} starter-kit checks passed${process.exitCode ? " (with failures)" : ""}\n`);
