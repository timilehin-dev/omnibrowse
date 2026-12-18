// Skill storage and lookup.

import { db } from "../../lib/db";
import type { Skill, SkillParam } from "../../shared/types";
import { cleanParams, cleanTags, keywords, newId, parseSkillMarkdown, toSkillMarkdown } from "./markdown";

export { parseSkillMarkdown, toSkillMarkdown } from "./markdown";

export async function saveSkill(input: {
  name: string;
  description: string;
  whenToUse: string;
  params?: SkillParam[];
  body: string;
  code?: string;
  tags?: string[];
  requiresToolsets?: string[];
  fallbackForToolsets?: string[];
  sourceRunId?: string;
  sourceUrl?: string;
  confidence?: number;
  supersedes?: string[];
}): Promise<Skill> {
  const name = String(input.name ?? "").trim();
  if (!name) throw new Error("A skill needs a name.");

  const body = String(input.body ?? "").trim();
  const description = String(input.description ?? "").trim() || body.split("\n")[0]?.slice(0, 160) || name;
  const whenToUse = String(input.whenToUse ?? "").trim();
  const params = cleanParams(input.params);
  const tags = cleanTags(input.tags);
  const requiresToolsets = input.requiresToolsets ? cleanTags(input.requiresToolsets) : undefined;
  const fallbackForToolsets = input.fallbackForToolsets ? cleanTags(input.fallbackForToolsets) : undefined;
  const now = Date.now();

  const existing = (await db.all<Skill>("skills")).find(
    (skill) => skill.name.toLowerCase() === name.toLowerCase()
  );

  const skill: Skill = existing
    ? {
        ...existing,
        name,
        description,
        whenToUse: whenToUse || existing.whenToUse,
        params: input.params ? params : existing.params,
        body: body || existing.body,
        code: input.code ?? existing.code,
        tags: tags.length > 0 ? tags : existing.tags,
        requiresToolsets: requiresToolsets ?? existing.requiresToolsets,
        fallbackForToolsets: fallbackForToolsets ?? existing.fallbackForToolsets,
        version: existing.version + 1,
        updatedAt: now,
        sourceRunId: input.sourceRunId ?? existing.sourceRunId,
        sourceUrl: input.sourceUrl ?? existing.sourceUrl,
        confidence: input.confidence ?? existing.confidence,
        ...(input.supersedes?.length
          ? { supersedes: cleanTextList([...(existing.supersedes ?? []), ...input.supersedes]) }
          : {})
      }
    : {
        id: newId(),
        name,
        description,
        whenToUse,
        params,
        body,
        code: input.code,
        version: 1,
        tags,
        ...(requiresToolsets?.length ? { requiresToolsets } : {}),
        ...(fallbackForToolsets?.length ? { fallbackForToolsets } : {}),
        createdAt: now,
        updatedAt: now,
        uses: 0,
        successes: 0,
        ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
        ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
        ...(typeof input.confidence === "number" ? { confidence: input.confidence } : {}),
        ...(input.supersedes?.length ? { supersedes: cleanTextList(input.supersedes) } : {})
      };

  await db.put("skills", skill);
  return skill;
}

function cleanTextList(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out.slice(0, 8);
}

/** Mark older skills that a saved candidate replaced. */
export async function markSupersededSkills(names: string[], byId: string): Promise<number> {
  const wanted = new Set(names.map((name) => name.trim().toLowerCase()));
  if (!wanted.size) return 0;
  const skills = await db.all<Skill>("skills");
  let count = 0;
  for (const skill of skills) {
    if (skill.id === byId) continue;
    if (!wanted.has(skill.name.toLowerCase())) continue;
    if (skill.supersededBy === byId) continue;
    await db.put("skills", { ...skill, supersededBy: byId });
    count += 1;
  }
  return count;
}

export async function listSkills(): Promise<Skill[]> {
  const skills = await db.all<Skill>("skills");
  return skills.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSkill(idOrName: string): Promise<Skill | undefined> {
  const key = String(idOrName ?? "").trim();
  if (!key) return undefined;

  const direct = await db.get<Skill>("skills", key);
  if (direct) return direct;

  const lower = key.toLowerCase();
  const slug = lower.replace(/\s+/g, "-");
  const skills = await db.all<Skill>("skills");
  return (
    skills.find((skill) => skill.name.toLowerCase() === lower) ??
    skills.find((skill) => skill.name.toLowerCase().replace(/\s+/g, "-") === slug)
  );
}

export async function deleteSkill(id: string): Promise<void> {
  const key = String(id ?? "").trim();
  if (!key) return;
  const direct = await db.get<Skill>("skills", key);
  if (direct) {
    await db.delete("skills", key);
    return;
  }
  const match = await getSkill(key);
  if (match) await db.delete("skills", match.id);
}

/**
 * Progressive disclosure index: only name, description and whenToUse, ranked
 * by keyword overlap with the goal. The body stays behind skill_get.
 */
/**
 * agentskills.io conditional activation. A skill with `requires_toolsets` is
 * offered only when every listed group is mounted; a skill with
 * `fallback_for_toolsets` disappears once any listed group is available.
 */
export function isSkillActive(skill: Skill, mountedToolsets?: string[]): boolean {
  if (!mountedToolsets) return true;
  const mounted = new Set(mountedToolsets.map((tool) => tool.toLowerCase()));
  const requires = skill.requiresToolsets ?? [];
  if (requires.length > 0 && !requires.every((tool) => mounted.has(tool))) return false;
  const fallback = skill.fallbackForToolsets ?? [];
  if (fallback.length > 0 && fallback.some((tool) => mounted.has(tool))) return false;
  return true;
}

export async function skillIndex(goal: string, limit: number, mountedToolsets?: string[]): Promise<string> {
  const skills = (await listSkills()).filter((skill) => isSkillActive(skill, mountedToolsets));
  if (skills.length === 0) return "";

  const cap = Math.max(1, Math.min(limit, 25));
  const goalTokens = [...new Set(keywords(goal))];

  const ranked = skills.map((skill) => {
    if (goalTokens.length === 0) return { skill, score: skill.uses * 0.1 + 0.01 };
    const nameTokens = new Set(keywords(skill.name));
    const tagTokens = new Set((skill.tags ?? []).flatMap((tag) => keywords(tag)));
    const bodyTokens = new Set(keywords(`${skill.description} ${skill.whenToUse}`));
    let score = 0;
    for (const token of goalTokens) {
      if (nameTokens.has(token)) score += 3;
      if (tagTokens.has(token)) score += 3;
      if (bodyTokens.has(token)) score += 1.5;
    }
    return { skill, score };
  });

  const picked = ranked
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.skill.uses - a.skill.uses)
    .slice(0, cap);

  if (picked.length === 0) return "";

  return picked
    .map(({ skill }) => {
      const description = skill.description.replace(/\s+/g, " ").trim().slice(0, 140);
      const when = skill.whenToUse.replace(/\s+/g, " ").trim().slice(0, 120);
      return when ? `- ${skill.name} — ${description} (${when})` : `- ${skill.name} — ${description}`;
    })
    .join("\n");
}
