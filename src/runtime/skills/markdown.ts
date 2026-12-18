// Skill markdown: frontmatter parsing and serialisation.

import type { Skill, SkillParam } from "../../shared/types";

export type ParsedSkill = {
  name: string;
  description: string;
  whenToUse: string;
  params: SkillParam[];
  body: string;
  code?: string;
  tags: string[];
  requiresToolsets: string[];
  fallbackForToolsets: string[];
};

const KEY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "your",
  "you",
  "use",
  "using",
  "used",
  "how",
  "can",
  "all",
  "any",
  "into",
  "when"
]);

export function newId(): string {
  try {
    return `skill_${crypto.randomUUID()}`;
  } catch {
    return `skill_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function keywords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3 && !KEY_STOPWORDS.has(token));
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

function parseList(raw: string): string[] {
  const value = raw.trim();
  if (!value) return [];
  const inner =
    value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return inner
    .split(",")
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

export function cleanTags(tags: string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = String(tag).trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(0, 12);
}

export function cleanParams(params: SkillParam[] | undefined): SkillParam[] {
  if (!Array.isArray(params)) return [];
  const out: SkillParam[] = [];
  for (const param of params) {
    if (!param || typeof param !== "object") continue;
    const name = String(param.name ?? "").trim();
    if (!name) continue;
    out.push({
      name,
      description: String(param.description ?? "").trim(),
      required: param.required === true
    });
  }
  return out;
}

function parseFrontmatter(lines: string[]): { meta: Record<string, string>; params: SkillParam[] } {
  const meta: Record<string, string> = {};
  const params: SkillParam[] = [];
  let inParams = false;
  let current: SkillParam | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, "  ");
    const trimmed = line.trim();
    if (!trimmed) continue;

    const dash = /^-\s*(.+)$/.exec(trimmed);
    if (dash && inParams) {
      const entry = dash[1].trim();
      const inline = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(entry);
      current = { name: inline ? unquote(inline[2]) : unquote(entry), description: "" };
      params.push(current);
      continue;
    }

    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!pair) continue;

    const key = pair[1].toLowerCase();
    const value = pair[2].trim();

    if (inParams && current && (key === "name" || key === "description" || key === "required")) {
      if (key === "name") current.name = unquote(value) || current.name;
      else if (key === "description") current.description = unquote(value);
      else current.required = /^(true|yes|1)$/i.test(unquote(value));
      continue;
    }

    if (key === "params") {
      inParams = true;
      current = null;
      continue;
    }

    inParams = false;
    current = null;
    meta[key] = value;
  }

  return { meta, params };
}

function firstHeading(body: string): string {
  const match = /^#{1,3}\s+(.+)$/m.exec(body);
  return match ? match[1].trim() : "";
}

function firstParagraph(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("```")) continue;
    return trimmed.slice(0, 200);
  }
  return "";
}

/**
 * Parse a skill written as markdown with YAML-ish frontmatter. Never throws:
 * malformed input degrades to "body only" with empty metadata.
 */
export function parseSkillMarkdown(source: string): ParsedSkill {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  let index = 0;
  while (index < lines.length && lines[index].trim() === "") index += 1;

  let meta: Record<string, string> = {};
  let params: SkillParam[] = [];
  let body = text.trim();

  if (lines[index]?.trim() === "---") {
    let end = -1;
    for (let i = index + 1; i < lines.length; i += 1) {
      if (lines[i].trim() === "---") {
        end = i;
        break;
      }
    }
    if (end > index) {
      const parsed = parseFrontmatter(lines.slice(index + 1, end));
      meta = parsed.meta;
      params = parsed.params;
      body = lines.slice(end + 1).join("\n").trim();
    }
  }

  let code = meta.code ? unquote(meta.code) : undefined;
  if (!code) {
    const fence = /```(?:js|javascript|ts|typescript)\s*\n([\s\S]*?)```/i.exec(body);
    if (fence) {
      code = fence[1].trim();
      body = `${body.slice(0, fence.index)}${body.slice(fence.index + fence[0].length)}`.trim();
    }
  }

  const name = unquote(meta.name ?? meta.title ?? "") || firstHeading(body);
  const description = unquote(meta.description ?? meta.summary ?? "") || firstParagraph(body);
  const whenToUse = unquote(meta.whentouse ?? meta["when-to-use"] ?? meta.when_to_use ?? meta.when ?? "");
  const tags = cleanTags(
    meta.tags ? parseList(meta.tags) : meta.tag ? parseList(meta.tag) : []
  );
  const requiresToolsets = cleanTags(
    meta.requires_toolsets ? parseList(meta.requires_toolsets) : meta.requirestoolsets ? parseList(meta.requirestoolsets) : []
  );
  const fallbackForToolsets = cleanTags(
    meta.fallback_for_toolsets
      ? parseList(meta.fallback_for_toolsets)
      : meta.fallbackfortoolsets
        ? parseList(meta.fallbackfortoolsets)
        : []
  );

  return {
    name,
    description,
    whenToUse,
    params: cleanParams(params),
    body,
    ...(code ? { code } : {}),
    tags,
    requiresToolsets,
    fallbackForToolsets
  };
}

/** Quote a frontmatter scalar only when it would otherwise parse as structure. */
function yamlScalar(value: string): string {
  const clean = String(value ?? "").replace(/"/g, "'").replace(/\s+/g, " ").trim();
  if (!clean) return '""';
  if (/^[\w .,'()/&+-]+$/.test(clean) && !clean.startsWith(" ") && !clean.endsWith(" ")) return clean;
  return `"${clean}"`;
}

/**
 * Serialise a skill to the agentskills.io SKILL.md shape: YAML frontmatter plus
 * an unrestricted markdown body. Round-trips through parseSkillMarkdown.
 */
export function toSkillMarkdown(skill: Skill): string {
  const lines: string[] = ["---", `name: ${yamlScalar(skill.name)}`, `description: ${yamlScalar(skill.description)}`];
  if (skill.whenToUse) lines.push(`when_to_use: ${yamlScalar(skill.whenToUse)}`);
  if (skill.tags?.length) lines.push(`tags: [${skill.tags.join(", ")}]`);
  if (skill.requiresToolsets?.length) lines.push(`requires_toolsets: [${skill.requiresToolsets.join(", ")}]`);
  if (skill.fallbackForToolsets?.length) lines.push(`fallback_for_toolsets: [${skill.fallbackForToolsets.join(", ")}]`);
  if (skill.params?.length) {
    lines.push("params:");
    for (const param of skill.params) {
      lines.push(`  - name: ${yamlScalar(param.name)}`);
      lines.push(`    description: ${yamlScalar(param.description)}`);
      if (param.required) lines.push("    required: true");
    }
  }
  lines.push("---", "", skill.body.trim());
  if (skill.code) lines.push("", "```js", skill.code.trim(), "```");
  return lines.join("\n");
}

/** Create or update a skill, keyed by name. Existing skills gain a version bump. */
