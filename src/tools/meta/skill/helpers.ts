// Shared helpers for the skill tools.

import type { Skill, SkillParam } from "../../../shared/types";
import { db } from "../../../lib/db";
import { truncateMiddle } from "../../../lib/text";

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

export function asParams(value: unknown): SkillParam[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const record = entry as Record<string, unknown>;
      const name = String(record.name ?? "").trim();
      if (!name) return null;
      const param: SkillParam = { name, description: String(record.description ?? "").trim() };
      if (record.required === true) param.required = true;
      return param;
    })
    .filter((entry): entry is SkillParam => entry !== null);
}

export function asTags(value: unknown): string[] {
  return Array.isArray(value) ? value.map((tag) => String(tag)) : [];
}

/**
 * When a skill's sandbox code succeeds but hands back nothing usable, say why
 * and what to do about it, instead of leaving the agent staring at a bare
 * `Sandbox result: null`. The sandbox is an isolated blank origin: it has no
 * page DOM and no `chrome.*`, so the only way its code reaches the viewed page
 * is through the proxied `call(tool, args)` — whose reply now carries the full
 * tool outcome. Skill code that probes `document` / `page` globals, or that
 * forgets to `return` a value, therefore gets an empty/null result.
 */
export function describeEmptySandboxResult(data: unknown): string | undefined {
  const isEmpty =
    data === null ||
    data === undefined ||
    data === "" ||
    (typeof data === "string" && data.length === 0);
  if (isEmpty) {
    return (
      "The sandbox code returned an empty result. The sandbox is an isolated origin with no page DOM and no " +
      "`chrome.*`: read the page through the proxied `call(tool, args)` helper (e.g. `call('page_text')` then " +
      "inspect `result.content`) rather than `document` / `page` globals, and make sure the code ends with an " +
      "explicit `return` of the value it should produce."
    );
  }
  const record = data as Record<string, unknown> | null;
  if (record && typeof record === "object") {
    const count = record.count;
    if (count === 0 || count === "0") {
      return (
        "The sandbox code reported zero matches, but the sandbox has no page DOM of its own: the only way to reach " +
        "the viewed page is the proxied `call(tool, args)` helper (e.g. `call('page_text')`, then read the text from " +
        "the returned outcome's `content` field and parse it there). Re-issue with that approach."
      );
    }
  }
  return undefined;
}

export async function bumpUses(skill: Skill): Promise<Skill> {
  const next: Skill = { ...skill, uses: skill.uses + 1 };
  await db.put("skills", next);
  return next;
}

export function renderSkill(skill: Skill): string {
  const parts: string[] = [];
  parts.push(`${skill.name} — ${skill.description}`);
  if (skill.whenToUse) parts.push(`When to use: ${skill.whenToUse}`);
  if (skill.params.length > 0) {
    const params = skill.params.map((param) => `  ${param.name}${param.required ? " (required)" : ""}: ${param.description}`);
    parts.push(`Parameters:\n${params.join("\n")}`);
  }
  parts.push(`Version ${skill.version} · ${skill.uses} uses · ${skill.successes} successes · id ${skill.id}`);
  if (skill.tags.length > 0) parts.push(`Tags: ${skill.tags.join(", ")}`);
  parts.push("", "Procedure:", truncateMiddle(skill.body || "(no body)", 6000));
  if (skill.code) parts.push("", "Code:", truncateMiddle(skill.code, 4000));
  return parts.join("\n");
}
