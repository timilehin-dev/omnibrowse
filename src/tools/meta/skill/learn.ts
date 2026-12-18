// Learn, delete, import and export skill tools.

import { deleteSkill, getSkill, parseSkillMarkdown, saveSkill, toSkillMarkdown } from "../../../runtime/skills/store";
import { clip } from "../../../lib/clip";
import { isUnsafeLearningText } from "../../../runtime/learning";
import type { ToolDefinition } from "../../defs";
import { asParams, asTags } from "./helpers";
import { tool } from "../../defs";
import { toolOk, toolFail } from "../../defs";

export const SKILL_LIFE_TOOLS: ToolDefinition[] = [
  tool("skill", "skill_learn", "Distil a run that just worked into a reusable skill. Call this once, at the end, when the task took several steps and is likely to recur. Steps must be concrete and tool-level (\"call page_find with by=role\"), not narrative. Do not include secrets or one-off data — use {{param}} placeholders instead.", "write", "never", {
        name: { type: "string", description: "Short kebab-case name, e.g. 'file-expense-report'." },
        description: { type: "string", description: "One line describing the outcome." },
        whenToUse: { type: "string", description: "The trigger situation." },
        steps: {
          type: "array",
          items: { type: "string", description: "One step." },
          description: "Ordered steps distilled from the successful run."
        },
        tags: {
          type: "array",
          items: { type: "string", description: "A short lowercase tag." },
          description: "Tags used to find the skill later."
        }
      }, ["name", "description", "whenToUse", "steps"], async (args) => {
      const name = String(args.name ?? "").trim();
      const description = String(args.description ?? "").trim();
      const whenToUse = String(args.whenToUse ?? "").trim();
      const steps = Array.isArray(args.steps)
        ? args.steps.map((step) => String(step).trim()).filter((step) => step.length > 0)
        : [];

      if (!name || steps.length === 0) {
        return toolFail("nothing to learn", "missing name or steps", "skill_learn needs a name and at least one step.");
      }

      const body = steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
      if ([name, description, whenToUse, body].some(isUnsafeLearningText)) {
        return toolFail(
          "refused unsafe skill",
          "refused: credential or instruction",
          "Not learned: the name, trigger or a step contains a credential or an instruction aimed at the agent. Distil concrete tool-level steps and keep secrets out."
        );
      }
      const skill = await saveSkill({
        name,
        description: description || clip(steps[0], 160),
        whenToUse,
        body,
        tags: asTags(args.tags)
      });

      return toolOk(`learned ${skill.name} v${skill.version}`, `Learned skill "${skill.name}" (v${skill.version}, ${steps.length} steps, id ${skill.id}). It will appear in the skill index when a future goal matches it.`, { id: skill.id, name: skill.name, version: skill.version, steps: steps.length });
    }),

  tool("skill", "skill_delete", "Delete a skill by name or id when it is wrong or no longer wanted. This cannot be undone.", "destructive", "never", {
        name: { type: "string", description: "Skill name or id." }
      }, ["name"], async (args) => {
      const key = String(args.name ?? "").trim();
      if (!key) {
        return toolFail("missing name", "missing name", "skill_delete needs a skill name or id.");
      }

      const found = await getSkill(key);
      if (!found) {
        return toolFail("no such skill", "not found", `No skill named "${key}". Use skill_list to see what exists.`);
      }

      await deleteSkill(found.id);
      return toolOk(`deleted ${found.name}`, `Deleted skill "${found.name}" (${found.id}).`, { id: found.id, name: found.name });
    }),

  tool("skill", "skill_import", "Import a skill written in the agentskills.io SKILL.md format (YAML frontmatter plus a markdown body). Use it when the user pastes a skill from another tool, or to restore one you exported.", "write", "never", {
        markdown: { type: "string", description: "The full SKILL.md text, starting with --- frontmatter." }
      }, ["markdown"], async (args) => {
      const markdown = String(args.markdown ?? "").trim();
      if (!markdown) throw new Error("markdown is required.");

      const parsed = parseSkillMarkdown(markdown);
      if (!parsed.name || !parsed.body) {
        return toolFail("not a skill document", "missing name or body", "That text has no usable name/body. A SKILL.md needs --- frontmatter with name and description, then the procedure below the closing ---.");
      }

      const skill = await saveSkill({
        name: parsed.name,
        description: parsed.description,
        whenToUse: parsed.whenToUse,
        params: parsed.params,
        body: parsed.body,
        code: parsed.code,
        tags: parsed.tags,
        requiresToolsets: parsed.requiresToolsets,
        fallbackForToolsets: parsed.fallbackForToolsets
      });

      return toolOk(`imported ${skill.name}`, `Imported "${skill.name}" v${skill.version} from SKILL.md. It is indexed by name and description; call skill_get for the full steps.`, { id: skill.id, name: skill.name, version: skill.version });
    }),

  tool("skill", "skill_export", "Export a skill as an agentskills.io SKILL.md document that can be pasted into another agent or saved to disk. Round-trips through skill_import.", "read", "never", {
        name: { type: "string", description: "Skill name or id." }
      }, ["name"], async (args) => {
      const wanted = String(args.name ?? "").trim();
      if (!wanted) throw new Error("name is required.");
      const skill = await getSkill(wanted);
      if (!skill) {
        return toolFail("no such skill", "not found", `There is no skill named "${wanted}". Call skill_list to see what exists.`);
      }
      const markdown = toSkillMarkdown(skill);
      return toolOk(`exported ${skill.name}`, markdown, { name: skill.name, markdown });
    })
];
