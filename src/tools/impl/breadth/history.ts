// History, bookmark and reading-list tools.

import type { ToolDefinition } from "../../defs";
import { displayUrl } from "../../../lib/url";
import { when } from "./helpers";

export const HISTORY_TOOLS: ToolDefinition[] = [
  {
    name: "history_search",
    group: "history",
    description:
      "Search the browsing history by text in the title or URL. Returns the most recent matches with visit counts. Use it to find a page the user saw before, or to check whether a site has been visited.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to match in titles and URLs. Empty string means everything." },
        maxResults: { type: "number", description: "Maximum matches. Default 50, max 200.", minimum: 1, maximum: 200 },
        sinceMs: { type: "number", description: "Only visits at or after this Unix time in milliseconds." }
      },
      required: ["query"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{
        count: number;
        visits: Array<{ title: string; url: string; lastVisitTime: number | null; visitCount: number }>;
      }>("history.search", { query: args.query, maxResults: args.maxResults, sinceMs: args.sinceMs });

      if (result.count === 0) {
        return {
          ok: true,
          summary: "no history matches",
          content: `No history entries match "${String(args.query)}". Try a shorter or different word, or drop the time filter.`,
          data: result
        };
      }

      const lines = result.visits.map(
        (visit) => `${visit.title || "(untitled)"} — ${displayUrl(visit.url)} · ${visit.visitCount} visit(s), last ${when(visit.lastVisitTime)}`
      );

      return {
        ok: true,
        summary: `${result.count} history matches`,
        content: `History matches for "${String(args.query)}":\n${lines.join("\n")}`,
        data: result
      };
    }
  },

  {
    name: "history_delete",
    group: "history",
    description: "Delete every history entry for one exact URL. Irreversible; the page itself is untouched.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Exact absolute URL to remove from history." }
      },
      required: ["url"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ deleted: string }>("history.delete", { url: args.url });
      return {
        ok: true,
        summary: "history entry deleted",
        content: `Removed ${displayUrl(result.deleted)} from history. Other URLs from the same site are untouched.`,
        data: result
      };
    }
  },

  {
    name: "bookmark_list",
    group: "history",
    description:
      "List bookmarks, optionally filtered by a search term. Each row shows the folder path and the bookmark id you need for bookmark_remove.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional text to match in bookmark titles and URLs." }
      }
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{
        count: number;
        truncated: boolean;
        bookmarks: Array<{ id: string; title: string; url: string | null; folder: string; parentId: string | null }>;
      }>("bookmarks.list", { query: args.query });

      if (result.count === 0) {
        return {
          ok: true,
          summary: "no bookmarks",
          content: args.query ? `No bookmarks match "${String(args.query)}".` : "There are no bookmarks in this profile.",
          data: result
        };
      }

      const lines = result.bookmarks.map(
        (bookmark) => `${bookmark.id} · ${bookmark.title || "(untitled)"} — ${displayUrl(bookmark.url ?? "")}${bookmark.folder ? ` [${bookmark.folder}]` : ""}`
      );
      const more = result.truncated ? `\n…truncated at ${result.bookmarks.length} of ${result.count}.` : "";

      return {
        ok: true,
        summary: `${result.count} bookmarks`,
        content: `Bookmarks (id · title — url [folder]):\n${lines.join("\n")}${more}`,
        data: result
      };
    }
  },

  {
    name: "bookmark_add",
    group: "history",
    description: "Save a URL as a bookmark, optionally inside a specific folder.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Bookmark title." },
        url: { type: "string", description: "Absolute URL to save." },
        parentId: { type: "string", description: "Folder id from bookmark_list. Defaults to Other Bookmarks." }
      },
      required: ["title", "url"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ bookmark: { id: string; title: string; url: string; parentId: string | null } }>(
        "bookmarks.add",
        { title: args.title, url: args.url, parentId: args.parentId }
      );
      return {
        ok: true,
        summary: `bookmarked ${result.bookmark.title}`,
        content: `Saved "${result.bookmark.title}" (${displayUrl(result.bookmark.url)}) as bookmark ${result.bookmark.id}.`,
        data: result
      };
    }
  },

  {
    name: "bookmark_remove",
    group: "history",
    description: "Delete a bookmark by id. Get the id from bookmark_list first; folders cannot be removed this way.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Bookmark id from bookmark_list." }
      },
      required: ["id"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ removed: string }>("bookmarks.remove", { id: args.id });
      return {
        ok: true,
        summary: `removed bookmark ${result.removed}`,
        content: `Deleted bookmark ${result.removed}.`,
        data: result
      };
    }
  }
];
