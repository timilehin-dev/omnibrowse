// Save, list and get skill tools.

import { getSkill, listSkills, parseSkillMarkdown, saveSkill } from "../../../runtime/skills/store";
import { clip } from "../../../lib/clip";
import { isUnsafeLearningText } from "../../../runtime/learning";
import type { ToolDefinition } from "../../defs";
import { asParams, asTags, bumpUses, renderSkill } from "./helpers";
import { tool } from "../../defs";
import { toolOk, toolFail } from "../../defs";

export const SKILL_SAVE_TOOLS: ToolDefinition[] = [
  tool("skill", "skill_save", "Save a reusable procedure so a later run can repeat it without rediscovering it. Pass either structured fields (name, description, whenToUse, params, body) or a single `markdown` string with YAML frontmatter. Saving an existing name updates it and bumps the version. Write the body as numbered, tool-level steps — not a transcript of this run.", "write", "never", {
        name: { type: "string", description: "Short kebab-case name, e.g. 'export-github-issues'." },
        description: { type: "string", description: "One line describing what the skill does." },
        whenToUse: { type: "string", description: "The situation that should trigger this skill." },
        params: {
          type: "array",
          items: { type: "object", description: "A parameter: { name, description, required }." },
          description: "Inputs the procedure expects, referenced in the body as {{name}}."
        },
        body: { type: "string", description: "The procedure as numbered steps." },
        code: { type: "string", description: "Optional JavaScript for the sandboxed runner." },
        tags: {
          type: "array",
          items: { type: "string", description: "A short lowercase tag." },
          description: "Tags used to find the skill later."
        },
        requires_toolsets: {
          type: "array",
          items: { type: "string", description: "A tool group name." },
          description: "agentskills.io: only offer this skill when every listed tool group is mounted."
        },
        fallback_for_toolsets: {
          type: "array",
          items: { type: "string", description: "A tool group name." },
          description: "agentskills.io: hide this skill once any listed tool group is available."
        },
        markdown: {
          type: "string",
          description: "Alternative to structured fields: markdown with --- frontmatter (name, description, whenToUse, tags, params, requires_toolsets, fallback_for_toolsets) and the body below it."
        }
      }, undefined, async (args) => {
      const markdown = typeof args.markdown === "string" ? args.markdown.trim() : "";
      const parsed = markdown ? parseSkillMarkdown(markdown) : undefined;

      const name = String(args.name ?? "").trim() || parsed?.name || "";
      const body = String(args.body ?? "").trim() || parsed?.body || "";
      if (!name || !body) {
        return toolFail("missing name or body", "missing name or body", "skill_save needs a name and a body — either as structured fields or inside a `markdown` string with frontmatter.");
      }

      const description = String(args.description ?? "").trim() || parsed?.description || "";
      const whenToUse = String(args.whenToUse ?? "").trim() || parsed?.whenToUse || "";
      // A skill body is replayed to later runs as instructions, so one poisoned
      // field disqualifies the whole procedure — the same rule the learning
      // pipeline applies to the candidates it parses.
      if ([name, description, whenToUse, body].some(isUnsafeLearningText)) {
        return toolFail(
          "refused unsafe skill",
          "refused: credential or instruction",
          "Not saved: a field contains a credential or an instruction aimed at the agent. Write the procedure as plain tool-level steps and use {{param}} placeholders instead of real secrets."
        );
      }
      const explicitParams = args.params !== undefined ? asParams(args.params) : undefined;
      const explicitTags = asTags(args.tags);
      const explicitRequires = asTags(args.requires_toolsets);
      const explicitFallback = asTags(args.fallback_for_toolsets);

      const skill = await saveSkill({
        name,
        description,
        whenToUse,
        params: explicitParams ?? parsed?.params ?? [],
        body,
        code: typeof args.code === "string" ? args.code : parsed?.code,
        tags: explicitTags.length > 0 ? explicitTags : (parsed?.tags ?? []),
        requiresToolsets: explicitRequires.length > 0 ? explicitRequires : parsed?.requiresToolsets,
        fallbackForToolsets: explicitFallback.length > 0 ? explicitFallback : parsed?.fallbackForToolsets
      });

      return toolOk(`saved ${skill.name} v${skill.version}`, `Saved skill "${skill.name}" (v${skill.version}, id ${skill.id}). It is indexed by name and description only; call skill_get when you need the full procedure.`, { id: skill.id, name: skill.name, version: skill.version });
    }),

  tool("skill", "skill_list", "List saved skills with their description and usage counts. Use this when you suspect a procedure already exists before writing a new one.", "read", "never", {}, undefined, async () => {
      const skills = await listSkills();
      if (skills.length === 0) {
        return toolOk("no skills", "No skills saved yet. Use skill_learn after a successful multi-step run worth repeating.", { count: 0 });
      }

      const lines = skills.map(
        (skill) =>
          `- ${skill.name} (v${skill.version}, ${skill.uses} uses, ${skill.successes} successes, id ${skill.id}) — ${clip(skill.description, 160)}${
            skill.whenToUse ? ` · when: ${clip(skill.whenToUse, 120)}` : ""
          }`
      );

      return toolOk(`${skills.length} skills`, `Saved skills:\n${lines.join("\n")}`, {
          skills: skills.map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            version: skill.version,
            uses: skill.uses,
            successes: skill.successes
          }))
        });
    }),

  tool("skill", "skill_get", "Load the full body of one skill by name or id. Call this only after the skill index shows a relevant match — bodies are large and are deliberately hidden from the index.", "read", "never", {
        name: { type: "string", description: "Skill name or id." }
      }, ["name"], async (args) => {
      const key = String(args.name ?? "").trim();
      if (!key) {
        return toolFail("missing name", "missing name", "skill_get needs a skill name or id.");
      }

      const found = await getSkill(key);
      if (!found) {
        const skills = await listSkills();
        const names = skills.map((skill) => skill.name).join(", ") || "(none)";
        return toolFail("no such skill", "not found", `No skill named "${key}". Saved skills: ${names}.`);
      }

      const skill = await bumpUses(found);
      return toolOk(`loaded ${skill.name}`, renderSkill(skill), { id: skill.id, name: skill.name, version: skill.version, uses: skill.uses });
    }),
];
