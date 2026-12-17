import type { Skill, SkillParam } from "../../shared/types";
import { db } from "../../lib/db";
import { truncateMiddle } from "../../lib/text";
import {
  deleteSkill,
  getSkill,
  listSkills,
  parseSkillMarkdown,
  saveSkill,
  toSkillMarkdown
} from "../../runtime/skills/store";
import type { ToolDefinition } from "../defs";

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function asParams(value: unknown): SkillParam[] {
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

function asTags(value: unknown): string[] {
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
function describeEmptySandboxResult(data: unknown): string | undefined {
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

async function bumpUses(skill: Skill): Promise<Skill> {
  const next: Skill = { ...skill, uses: skill.uses + 1 };
  await db.put("skills", next);
  return next;
}

function renderSkill(skill: Skill): string {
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

export const TOOLS: ToolDefinition[] = [
  {
    name: "skill_save",
    group: "skill",
    description:
      "Save a reusable procedure so a later run can repeat it without rediscovering it. Pass either structured fields (name, description, whenToUse, params, body) or a single `markdown` string with YAML frontmatter. Saving an existing name updates it and bumps the version. Write the body as numbered, tool-level steps — not a transcript of this run.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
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
      }
    },
    handler: async (args) => {
      const markdown = typeof args.markdown === "string" ? args.markdown.trim() : "";
      const parsed = markdown ? parseSkillMarkdown(markdown) : undefined;

      const name = String(args.name ?? "").trim() || parsed?.name || "";
      const body = String(args.body ?? "").trim() || parsed?.body || "";
      if (!name || !body) {
        return {
          ok: false,
          summary: "missing name or body",
          content:
            "skill_save needs a name and a body — either as structured fields or inside a `markdown` string with frontmatter.",
          error: "missing name or body"
        };
      }

      const description = String(args.description ?? "").trim() || parsed?.description || "";
      const whenToUse = String(args.whenToUse ?? "").trim() || parsed?.whenToUse || "";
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

      return {
        ok: true,
        summary: `saved ${skill.name} v${skill.version}`,
        content: `Saved skill "${skill.name}" (v${skill.version}, id ${skill.id}). It is indexed by name and description only; call skill_get when you need the full procedure.`,
        data: { id: skill.id, name: skill.name, version: skill.version }
      };
    }
  },

  {
    name: "skill_list",
    group: "skill",
    description:
      "List saved skills with their description and usage counts. Use this when you suspect a procedure already exists before writing a new one.",
    effects: "read",
    approval: "never",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      const skills = await listSkills();
      if (skills.length === 0) {
        return {
          ok: true,
          summary: "no skills",
          content: "No skills saved yet. Use skill_learn after a successful multi-step run worth repeating.",
          data: { count: 0 }
        };
      }

      const lines = skills.map(
        (skill) =>
          `- ${skill.name} (v${skill.version}, ${skill.uses} uses, ${skill.successes} successes, id ${skill.id}) — ${clip(skill.description, 160)}${
            skill.whenToUse ? ` · when: ${clip(skill.whenToUse, 120)}` : ""
          }`
      );

      return {
        ok: true,
        summary: `${skills.length} skills`,
        content: `Saved skills:\n${lines.join("\n")}`,
        data: {
          skills: skills.map((skill) => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            version: skill.version,
            uses: skill.uses,
            successes: skill.successes
          }))
        }
      };
    }
  },

  {
    name: "skill_get",
    group: "skill",
    description:
      "Load the full body of one skill by name or id. Call this only after the skill index shows a relevant match — bodies are large and are deliberately hidden from the index.",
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
      const key = String(args.name ?? "").trim();
      if (!key) {
        return { ok: false, summary: "missing name", content: "skill_get needs a skill name or id.", error: "missing name" };
      }

      const found = await getSkill(key);
      if (!found) {
        const skills = await listSkills();
        const names = skills.map((skill) => skill.name).join(", ") || "(none)";
        return {
          ok: false,
          summary: "no such skill",
          content: `No skill named "${key}". Saved skills: ${names}.`,
          error: "not found"
        };
      }

      const skill = await bumpUses(found);
      return {
        ok: true,
        summary: `loaded ${skill.name}`,
        content: renderSkill(skill),
        data: { id: skill.id, name: skill.name, version: skill.version, uses: skill.uses }
      };
    }
  },

  {
    name: "skill_run",
    group: "skill",
    description:
      "Resolve a skill into concrete instructions: fills {{param}} placeholders in the body and returns the procedure for you to execute with your normal tools. If the skill carries a code body, it is executed in the sandbox runner and its result is returned alongside the resolved procedure.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name or id." },
        params: {
          type: "object",
          description: "Values for the skill's placeholders, e.g. { \"owner\": \"acme\", \"repo\": \"api\" }."
        }
      },
      required: ["name"]
    },
    handler: async (args, ctx) => {
      const key = String(args.name ?? "").trim();
      if (!key) {
        return { ok: false, summary: "missing name", content: "skill_run needs a skill name or id.", error: "missing name" };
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

      const rawParams = args.params && typeof args.params === "object" ? (args.params as Record<string, unknown>) : {};
      const values: Record<string, string> = {};
      for (const [param, value] of Object.entries(rawParams)) {
        values[param] = typeof value === "string" ? value : JSON.stringify(value);
      }

      const missingRequired = found.params
        .filter((param) => param.required && !(param.name in values))
        .map((param) => param.name);
      if (missingRequired.length > 0) {
        return {
          ok: false,
          summary: "missing parameters",
          content: `skill_run for "${found.name}" needs: ${missingRequired.join(", ")}. Re-issue the call with a params object containing them.`,
          error: `missing params: ${missingRequired.join(", ")}`
        };
      }

      const unresolved = new Set<string>();
      const body = (found.body || "").replace(PLACEHOLDER, (whole, param: string) => {
        if (param in values) return values[param];
        unresolved.add(param);
        return whole;
      });

      const skill = await bumpUses(found);

      // If the skill carries a code body and we are running inside the offscreen
      // host, execute it in the sandbox runner so the code path is live.
      const codeSection: string[] = [];
      if (found.code && ctx.host) {
        const codeResult = await ctx.host.runCode(found.code, values);
        if (codeResult.ok) {
          const dataText =
            typeof codeResult.data === "string"
              ? codeResult.data
              : JSON.stringify(codeResult.data ?? null, null, 2);
          codeSection.push(
            `Sandbox result: ${dataText}${codeResult.logs?.length ? `\nLogs:\n${codeResult.logs.join("\n")}` : ""}`
          );
          const empty = describeEmptySandboxResult(codeResult.data);
          if (empty) codeSection.push(`Note: ${empty}`);
        } else {
          codeSection.push(`Sandbox execution failed: ${codeResult.error}`);
        }
      } else if (found.code && !ctx.host) {
        codeSection.push(
          "This skill has a code body, but the sandbox runner is only available when the agent runs in the background host. Execute the procedural steps above with your normal tools instead."
        );
      }

      const notes: string[] = [];
      if (unresolved.size > 0) {
        notes.push(`Unfilled placeholders: ${[...unresolved].join(", ")}. Decide sensible values or ask the user.`);
      }
      notes.push(
        found.code && ctx.host
          ? "The sandbox result above is authoritative. Do not re-execute the code or duplicate its tool calls."
          : "Execute these steps with your normal tools, verifying after each action. Do not call skill_run again for the same skill."
      );

      const contentParts: string[] = [
        `Procedure "${skill.name}" (v${skill.version}), resolved with your parameters:\n\n${body}`
      ];
      if (codeSection.length > 0) contentParts.push(codeSection.join("\n"));
      contentParts.push(notes.join(" "));

      return {
        ok: true,
        summary: found.code && ctx.host ? `executed ${skill.name}` : `resolved ${skill.name}`,
        content: contentParts.join("\n\n"),
        data: {
          id: skill.id,
          name: skill.name,
          unresolved: [...unresolved],
          codeExecuted: Boolean(found.code && ctx.host)
        }
      };
    }
  },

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
