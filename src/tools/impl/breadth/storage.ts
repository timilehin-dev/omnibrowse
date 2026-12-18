// Site storage, clipboard and site-data tools.

import type { Memory, MemoryReview, SitePolicy, SkillReview } from "../../../shared/types";
import { db } from "../../../lib/db";
import { hostOf } from "../../../lib/url";
import { redactSecrets } from "../../../lib/redact";
import { readDocument, writeDocument, type DocumentName } from "../../../runtime/memory/documents";
import type { ToolDefinition } from "../../defs";
import { resolveTab, tabIdParam } from "./helpers";

export const STORAGE_TOOLS: ToolDefinition[] = [
  {
    name: "storage_get",
    group: "storage",
    description:
      "Read localStorage or sessionStorage from the live page — one key, or all keys. Use it to find tokens, feature flags or state a SPA keeps out of cookies.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Read just this key. Omit to list all keys (values truncated)." },
        area: { type: "string", enum: ["local", "session"], description: "Which storage area. Default local." },
        tabId: tabIdParam
      }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const area = args.area === "session" ? "session" : "local";

      const result = await ctx.rpc<{
        result: { key?: string; value?: string | null; length?: number; entries?: Record<string, string>; truncated?: boolean };
      }>("storage.site", { tabId, area, action: "get", key: args.key });

      const payload = result.result;

      if (typeof payload.key === "string") {
        const value = payload.value ?? null;
        return {
          ok: true,
          summary: value === null ? "key not set" : "value read",
          content:
            value === null
              ? `${area}Storage has no key "${payload.key}" on tab ${tabId}.`
              : `${area}Storage["${payload.key}"] on tab ${tabId}:\n${value}`,
          data: { tabId, area, key: payload.key, value }
        };
      }

      const entries = payload.entries ?? {};
      const names = Object.keys(entries);
      if (names.length === 0) {
        return {
          ok: true,
          summary: "storage empty",
          content: `${area}Storage is empty on tab ${tabId}.`,
          data: { tabId, area, length: payload.length ?? 0 }
        };
      }

      const lines = names.map((name) => `${name} = ${entries[name]}`);
      const more = payload.truncated ? `\n…truncated at ${names.length} keys of ${payload.length ?? names.length}.` : "";

      return {
        ok: true,
        summary: `${names.length} storage keys`,
        content: `${area}Storage on tab ${tabId} (${payload.length ?? names.length} keys):\n${lines.join("\n")}${more}`,
        data: { tabId, area, entries, length: payload.length ?? names.length }
      };
    }
  },

  {
    name: "storage_set",
    group: "storage",
    description: "Write a single localStorage or sessionStorage key in the live page. The page sees it on its next read; some apps only notice after a reload.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Storage key." },
        value: { type: "string", description: "Value to store, as a string (JSON-encode objects yourself)." },
        area: { type: "string", enum: ["local", "session"], description: "Which storage area. Default local." },
        tabId: tabIdParam
      },
      required: ["key", "value"]
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const area = args.area === "session" ? "session" : "local";

      const result = await ctx.rpc<{ result: { verified: boolean; length: number } }>("storage.site", {
        tabId,
        area,
        action: "set",
        key: args.key,
        value: args.value
      });

      return {
        ok: true,
        summary: `set ${String(args.key)}`,
        content: `Wrote ${area}Storage["${String(args.key)}"] on tab ${tabId}${
          result.result.verified ? " and read it back" : ""
        }. The area now holds ${result.result.length} keys. Reload the tab if the page caches its state.`,
        data: { tabId, area, key: args.key, length: result.result.length }
      };
    }
  },

  {
    name: "storage_clear",
    group: "storage",
    description: "Wipe localStorage or sessionStorage for the current page. Signs the app out if it keeps its session there — check with storage_get first.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        area: { type: "string", enum: ["local", "session"], description: "Which storage area. Default local." },
        tabId: tabIdParam
      }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const area = args.area === "session" ? "session" : "local";

      const result = await ctx.rpc<{ result: { removedKeys: number; length: number } }>("storage.site", {
        tabId,
        area,
        action: "clear"
      });

      return {
        ok: true,
        summary: `cleared ${result.result.removedKeys} keys`,
        content: `Cleared ${result.result.removedKeys} key(s) from ${area}Storage on tab ${tabId}. The page keeps running with whatever it already loaded in memory; reload it for a clean state.`,
        data: { tabId, area, removedKeys: result.result.removedKeys }
      };
    }
  },

  {
    name: "clipboard_write",
    group: "data",
    description: "Put text on the system clipboard so the user can paste it elsewhere. Only works when the extension has a clipboard-capable context; otherwise it reports why.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to copy. Plain text only." }
      },
      required: ["text"]
    },
    handler: async (args, ctx) => {
      const text = String(args.text ?? "");
      const result = await ctx.rpc<{ written: number }>("clipboard.write", { text });
      return {
        ok: true,
        summary: `copied ${result.written} chars`,
        content: `Copied ${result.written} character(s) to the clipboard. Tell the user it is ready to paste.`,
        data: result
      };
    }
  },

  {
    name: "site_clear",
    group: "storage",
    description:
      "Erase all site data for an origin: cookies, localStorage, IndexedDB, cache storage, service workers and HTTP cache. This signs the user out and can break offline apps — it cannot be undone.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        origin: { type: "string", description: "Origin to wipe, e.g. https://example.com (a full URL is accepted and reduced to its origin)." }
      },
      required: ["origin"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ origin: string; cleared: string[] }>("site.clear", { origin: args.origin });
      return {
        ok: true,
        summary: `cleared data for ${result.origin}`,
        content: `Erased ${result.cleared.join(", ")} for ${result.origin}. Cookies are cleared for the whole registrable domain, so sibling subdomains may be signed out too. Reload the tab to see the clean state.`,
        data: result
      };
    }
  },

  {
    name: "site_forget",
    group: "data",
    description:
      "Forget everything OmniBrowse has learned about one site: its site policy, memories scoped to that host, pending memory/skill suggestions about it, and any lines in the standing documents that mention it. This only touches OmniBrowse's local data — it does not clear browser cookies or storage (use site_clear for that). Destructive and irreversible; confirm with the user before calling it.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        site: {
          type: "string",
          description: "A host (example.com) or a full URL (https://example.com/page)."
        }
      },
      required: ["site"]
    },
    handler: async (args, ctx) => {
      const raw = String(args.site ?? "").trim();
      if (!raw) throw new Error("site is required — give a host or a full URL.");
      const host = (hostOf(raw.includes("://") ? raw : `https://${raw}`) || raw).toLowerCase();
      if (!host || /\s/.test(host)) throw new Error(`Could not read a host from "${raw}".`);

      const needle = host.toLowerCase();
      const scoped = (scope: string): boolean => {
        const value = scope.toLowerCase();
        return value === needle || value === `site:${needle}`;
      };

      let policies = 0;
      for (const policy of await db.all<SitePolicy>("sites")) {
        if (policy.host.toLowerCase() === needle) {
          await db.delete("sites", policy.host);
          policies += 1;
        }
      }

      let memories = 0;
      for (const memory of await db.all<Memory>("memories")) {
        if (scoped(memory.scope) || memory.tags.some((tag) => tag.toLowerCase().includes(needle))) {
          await db.delete("memories", memory.id);
          memories += 1;
        }
      }

      let documents = 0;
      for (const name of ["soul", "memory", "user"] as DocumentName[]) {
        const document = await readDocument(name);
        if (!document.text) continue;
        const kept = document.text
          .split("\n")
          .filter((line) => !line.toLowerCase().includes(needle));
        if (kept.length !== document.text.split("\n").length) {
          await writeDocument(name, kept.join("\n"));
          documents += 1;
        }
      }

      let suggestions = 0;
      const reviewKeys = ["pending-reviews", "pending-skill-reviews"] as const;
      for (const key of reviewKeys) {
        const row = await db.get<{ key: string; value: MemoryReview[] | SkillReview[] }>("kv", key);
        if (!row) continue;
        let removedCandidates = 0;
        const kept = row.value
          .map((review) => ({
            ...review,
            candidates: review.candidates.filter((candidate) => {
              const scope = "scope" in candidate ? String(candidate.scope ?? "") : "";
              const text = "text" in candidate ? String(candidate.text ?? "") : "";
              const body = "body" in candidate ? String(candidate.body ?? "") : "";
              const matches = scoped(scope) || `${text} ${body}`.toLowerCase().includes(needle);
              if (matches) removedCandidates += 1;
              return !matches;
            })
          }))
          .filter((review) => review.candidates.length > 0);
        if (removedCandidates === 0) continue;
        suggestions += removedCandidates;
        if (kept.length === 0) await db.delete("kv", key);
        else await db.put("kv", { key, value: kept });
      }

      void ctx;
      return {
        ok: true,
        summary: `forgot ${host}`,
        content:
          `Forgot ${host}: ${policies} site polic${policies === 1 ? "y" : "ies"}, ${memories} scoped memories, ` +
          `${suggestions} pending suggestion${suggestions === 1 ? "" : "s"}, and site mentions in ${documents} standing document${documents === 1 ? "" : "s"}. ` +
          "Chats, runs and browser storage were left untouched — use site_clear if you also want cookies and site storage erased.",
        data: { host, policies, memories, suggestions, documents }
      };
    }
  },
];
