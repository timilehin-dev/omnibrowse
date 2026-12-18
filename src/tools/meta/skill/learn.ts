// Learn, delete, import and export skill tools.

import { deleteSkill, getSkill, parseSkillMarkdown, saveSkill, toSkillMarkdown } from "../../../runtime/skills/store";
import { clip } from "../../../lib/clip";
import type { ToolDefinition } from "../../defs";
import { asParams, asTags } from "./helpers";

export const SKILL_LIFE_TOOLS: ToolDefinition[] = [
  {
    name: "skill_learn",
    group: "skill",
    description:
      "Distil a run that just worked into a reusable skill. Call this once, at the end, when the task took several steps and is likely to recur. Steps must be concrete and tool-level (\"call page_find with by=role\"), not narrative. Do not include secrets or one-off data — use {{param}} placeholders instead.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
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
      },
      required: ["name", "description", "whenToUse", "steps"]
    },
    handler: async (args) => {
      const name = String(args.name ?? "").trim();
      const description = String(args.description ?? "").trim();
      const whenToUse = String(args.whenToUse ?? "").trim();
      const steps = Array.isArray(args.steps)
        ? args.steps.map((step) => String(step).trim()).filter((step) => step.length > 0)
        : [];

      if (!name || steps.length === 0) {
        return {
          ok: false,
          summary: "nothing to learn",
          content: "skill_learn needs a name and at least one step.",
          error: "missing name or steps"
        };
      }

      const body = steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
      const skill = await saveSkill({
        name,
        description: description || clip(steps[0], 160),
        whenToUse,
        body,
        tags: asTags(args.tags)
      });

      return {
        ok: true,
        summary: `learned ${skill.name} v${skill.version}`,
        content: `Learned skill "${skill.name}" (v${skill.version}, ${steps.length} steps, id ${skill.id}). It will appear in the skill index when a future goal matches it.`,
        data: { id: skill.id, name: skill.name, version: skill.version, steps: steps.length }
      };
    }
  },

  {
    name: "skill_delete",
    group: "skill",
    description: "Delete a skill by name or id when it is wrong or no longer wanted. This cannot be undone.",
    effects: "destructive",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name or id." }
      },
      required: ["name"]
    },
    handler: async (args) => {
      const key = String(args.name ?? "").trim();
      if (!key) {
        return { ok: false, summary: "missing name", content: "skill_delete needs a skill name or id.", error: "missing name" };
      }

      const found = await getSkill(key);
      if (!found) {
        return {
          ok: false,
          summary: "no such skill",
          content: `No skill named "${key}". Use skill_list to see what exists.`,
          error: "not found"
        };
      }

      await deleteSkill(found.id);
      return {
        ok: true,
        summary: `deleted ${found.name}`,
        content: `Deleted skill "${found.name}" (${found.id}).`,
        data: { id: found.id, name: found.name }
      };
    }
  },

  {
    name: "skill_import",
    group: "skill",
    description:
      "Import a skill written in the agentskills.io SKILL.md format (YAML frontmatter plus a markdown body). Use it when the user pastes a skill from another tool, or to restore one you exported.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        markdown: { type: "string", description: "The full SKILL.md text, starting with --- frontmatter." }
      },
      required: ["markdown"]
    },
    handler: async (args) => {
      const markdown = String(args.markdown ?? "").trim();
      if (!markdown) throw new Error("markdown is required.");

      const parsed = parseSkillMarkdown(markdown);
      if (!parsed.name || !parsed.body) {
        return {
          ok: false,
          summary: "not a skill document",
          content:
            "That text has no usable name/body. A SKILL.md needs --- frontmatter with name and description, then the procedure below the closing ---.",
          error: "missing name or body"
        };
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

      return {
        ok: true,
        summary: `imported ${skill.name}`,
        content: `Imported "${skill.name}" v${skill.version} from SKILL.md. It is indexed by name and description; call skill_get for the full steps.`,
        data: { id: skill.id, name: skill.name, version: skill.version }
      };
    }
  },

  {
    name: "skill_export",
    group: "skill",
    description:
      "Export a skill as an agentskills.io SKILL.md document that can be pasted into another agent or saved to disk. Round-trips through skill_import.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name or id." }
      },
      required: ["name"]
    },
    handler: async (args) => {
      const wanted = String(args.name ?? "").trim();
      if (!wanted) throw new Error("name is required.");
      const skill = await getSkill(wanted);
      if (!skill) {
        return {
          ok: false,
          summary: "no such skill",
          content: `There is no skill named "${wanted}". Call skill_list to see what exists.`,
          error: "not found"
        };
      }
      const markdown = toSkillMarkdown(skill);
      return {
        ok: true,
        summary: `exported ${skill.name}`,
        content: markdown,
        data: { name: skill.name, markdown }
      };
    }
  }
];
