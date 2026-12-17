import type { Memory, MemoryKind } from "../../shared/types";
import { db } from "../../lib/db";
import {
  deleteMemory,
  listMemories,
  searchMemories,
  writeMemory
} from "../../runtime/memory/store";
import {
  appendDocument,
  asDocumentName,
  DOCUMENT_BUDGETS,
  DOCUMENT_FILES,
  readDocument,
  writeDocument
} from "../../runtime/memory/documents";
import { searchTranscript } from "../../runtime/memory/transcript";
import type { ToolDefinition } from "../defs";

const KINDS: MemoryKind[] = ["fact", "preference", "entity", "episode", "procedure"];

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "memory_write",
    group: "memory",
    description:
      "Store one durable fact for future sessions. Write when you learn something that will still matter later: a user preference (tone, format, units, language), a recurring account or identity detail, a site quirk or reliable workaround (\"GitHub's file search needs the repo filter\"), or a stable entity (\"the user's team is Platform\"). Do NOT write transient page state — current prices, a one-off search result, the page you are on, or anything the user asked you to do only once. Prefer one atomic sentence per call. Scope defaults to global; use site:<host> for facts that only hold on one site, and project:<name> for one project.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "One self-contained statement, e.g. 'Prefers prices in EUR and 24h time.'" },
        kind: {
          type: "string",
          enum: KINDS,
          description: "fact (default), preference, entity, episode, or procedure."
        },
        tags: {
          type: "array",
          items: { type: "string", description: "A short lowercase tag." },
          description: "Optional tags that help retrieval, e.g. [\"formatting\", \"email\"]."
        },
        scope: {
          type: "string",
          description: "global (default), site:<host> for one site, or project:<name>."
        }
      },
      required: ["text"]
    },
    handler: async (args, ctx) => {
      const text = String(args.text ?? "").trim();
      if (!text) {
        return { ok: false, summary: "empty memory", content: "memory_write needs a non-empty `text` statement.", error: "empty text" };
      }

      const kind = KINDS.includes(args.kind as MemoryKind) ? (args.kind as MemoryKind) : "fact";
      const tags = Array.isArray(args.tags) ? args.tags.map((tag) => String(tag)) : [];
      const scope = String(args.scope ?? "").trim() || "global";

      const memory = await writeMemory({ text, kind, tags, scope, sourceRunId: ctx.run.id });
      const reinforced = memory.lastUsedAt > memory.createdAt;

      return {
        ok: true,
        summary: reinforced ? `reinforced ${memory.id}` : `stored ${memory.id}`,
        content: reinforced
          ? `Reinforced an existing memory (${memory.id}) in scope ${memory.scope}; it is now stronger and more recent. Text: ${memory.text}`
          : `Stored memory ${memory.id} in scope ${memory.scope} (${memory.kind}). It will surface automatically when relevant — you do not need to repeat it.`,
        data: { id: memory.id, scope: memory.scope, kind: memory.kind, reinforced, strength: memory.strength }
      };
    }
  },

  {
    name: "memory_search",
    group: "memory",
    description:
      "Search long-term memory by keyword before asking the user something they may already have told you, or before re-deriving a site quirk you solved before. Pass scope 'site:<host>' when the answer is probably site-specific so those memories rank first.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are trying to recall, in plain words." },
        scope: { type: "string", description: "Optional scope to boost, e.g. site:github.com." },
        limit: { type: "number", description: "Maximum results. Default 8, max 50.", minimum: 1, maximum: 50 }
      },
      required: ["query"]
    },
    handler: async (args) => {
      const query = String(args.query ?? "").trim();
      if (!query) {
        return { ok: false, summary: "empty query", content: "memory_search needs a `query`.", error: "empty query" };
      }

      const results = await searchMemories(query, {
        scope: typeof args.scope === "string" ? args.scope : undefined,
        limit: typeof args.limit === "number" ? args.limit : 8
      });

      if (results.length === 0) {
        return {
          ok: true,
          summary: "no memories",
          content: `No stored memory matches "${query}". Ask the user rather than guessing, and write the answer with memory_write once you know it.`,
          data: { count: 0 }
        };
      }

      const lines = results.map((entry, index) => {
        const memory = entry.memory;
        const tags = memory.tags.length ? ` · tags: ${memory.tags.join(", ")}` : "";
        return `${index + 1}. [${entry.score.toFixed(2)}] (${memory.kind}) ${clip(memory.text, 240)} — scope ${memory.scope} · ${memory.id}${tags}`;
      });

      return {
        ok: true,
        summary: `${results.length} memories`,
        content: `Memories ranked by relevance (score in brackets):\n${lines.join("\n")}`,
        data: {
          results: results.map((entry) => ({
            id: entry.memory.id,
            text: entry.memory.text,
            scope: entry.memory.scope,
            kind: entry.memory.kind,
            tags: entry.memory.tags,
            score: Number(entry.score.toFixed(3))
          }))
        }
      };
    }
  },

  {
    name: "memory_list",
    group: "memory",
    description: "List recently used memories, newest first. Use this to audit what you already know before writing duplicates.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum memories to return. Default 20, max 100.", minimum: 1, maximum: 100 }
      }
    },
    handler: async (args) => {
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const memories = await listMemories(limit);

      if (memories.length === 0) {
        return { ok: true, summary: "memory is empty", content: "No memories stored yet.", data: { count: 0 } };
      }

      const lines = memories.map((memory: Memory) => {
        const when = new Date(memory.lastUsedAt).toISOString().slice(0, 10);
        return `- ${memory.id} (${memory.kind}, ${memory.scope}, strength ${memory.strength.toFixed(1)}, ${when}) ${clip(memory.text, 200)}`;
      });

      return {
        ok: true,
        summary: `${memories.length} memories`,
        content: `Stored memories, most recently used first:\n${lines.join("\n")}`,
        data: { count: memories.length }
      };
    }
  },

  {
    name: "memory_delete",
    group: "memory",
    description: "Delete one memory by id when it is wrong, outdated, or the user asked you to forget it. This cannot be undone.",
    effects: "destructive",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory id, as returned by memory_write, memory_search or memory_list." }
      },
      required: ["id"]
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) {
        return { ok: false, summary: "missing id", content: "memory_delete needs an `id`.", error: "missing id" };
      }

      const existing = await db.get<Memory>("memories", id);
      if (!existing) {
        return {
          ok: false,
          summary: "not found",
          content: `No memory with id ${id}. Call memory_list or memory_search to find the right id.`,
          error: "not found"
        };
      }

      await deleteMemory(id);
      return {
        ok: true,
        summary: `deleted ${id}`,
        content: `Deleted memory ${id} (${existing.kind}, ${existing.scope}): ${clip(existing.text, 160)}`,
        data: { id }
      };
    }
  },

  {
    name: "memory_document",
    group: "memory",
    description:
      "Read or update the three standing documents that are injected into every step: SOUL.md (how you talk), MEMORY.md (durable notes about the work) and USER.md (stable conclusions about the user). Keep entries short and factual. Each has a hard character budget; when one fills, the oldest bullets are evicted, so consolidate instead of dumping.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", enum: ["soul", "memory", "user"], description: "Which document." },
        action: {
          type: "string",
          enum: ["read", "append", "replace"],
          description: "read returns the text; append adds one bullet; replace overwrites the document."
        },
        text: { type: "string", description: "Required for append and replace." }
      },
      required: ["name", "action"]
    },
    handler: async (args) => {
      const name = asDocumentName(args.name);
      if (!name) throw new Error('name must be "soul", "memory" or "user".');
      const action = String(args.action ?? "read");
      const file = DOCUMENT_FILES[name];
      const budget = DOCUMENT_BUDGETS[name];

      if (action === "read") {
        const document = await readDocument(name);
        return {
          ok: true,
          summary: `${file} (${document.text.length}/${budget})`,
          content: `${file} (${document.text.length}/${budget} chars):\n${document.text || "(empty)"}`,
          data: document
        };
      }

      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("text is required for append and replace.");

      if (action === "append") {
        const result = await appendDocument(name, text);
        const evicted = result.evicted.length
          ? ` Evicted ${result.evicted.length} older bullet(s) to stay within ${budget} chars.`
          : "";
        return {
          ok: true,
          summary: `appended to ${file}`,
          content: `Added to ${file} (${result.document.text.length}/${budget} chars).${evicted}`,
          data: { length: result.document.text.length, evicted: result.evicted }
        };
      }

      if (action === "replace") {
        const result = await writeDocument(name, text);
        const warning = result.overBudget
          ? ` It is now over the ${budget}-char budget — consolidate it down or older entries will be dropped on the next append.`
          : "";
        return {
          ok: !result.overBudget,
          summary: `replaced ${file}`,
          content: `${file} replaced (${result.length}/${budget} chars).${warning}`,
          data: { length: result.length, overBudget: result.overBudget }
        };
      }

      throw new Error('action must be "read", "append" or "replace".');
    }
  },

  {
    name: "conversation_search",
    group: "memory",
    description:
      "Search your own past conversations by content — message text, not just chat titles. Use it when the user refers to something from an earlier session, such as a price you found or a task you ran last week.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for." },
        limit: { type: "number", description: "Maximum hits. Default 8.", minimum: 1, maximum: 25 }
      },
      required: ["query"]
    },
    handler: async (args) => {
      const query = String(args.query ?? "");
      const limit = typeof args.limit === "number" ? args.limit : 8;
      const hits = await searchTranscript(query, limit);

      if (hits.length === 0) {
        return {
          ok: true,
          summary: "no matches",
          content: `No past messages match "${query}".`,
          data: { hits: [] }
        };
      }

      const lines = hits.map(
        (hit) => `- [${new Date(hit.at).toLocaleString()}] ${hit.role}: ${hit.snippet}`
      );
      return { ok: true, summary: `${hits.length} hits`, content: lines.join("\n"), data: { hits } };
    }
  }
];
