// Reading-list tool.

import type { ToolDefinition } from "../../defs";
import { displayUrl } from "../../../lib/url";
import { when } from "./helpers";

export const READING_TOOLS: ToolDefinition[] = [
  {
    name: "reading_list",
    group: "history",
    description: "List the user's reading list (Read later), or add a page to it. Read-only unless you pass url and title to add an entry.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to add. Omit to just list." },
        title: { type: "string", description: "Title for the new entry. Required when url is given." },
        hasBeenRead: { type: "boolean", description: "Mark the entry as already read. Default false." }
      }
    },
    handler: async (args, ctx) => {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (url) {
        if (typeof args.title !== "string" || !args.title.trim()) {
          throw new Error("title is required when adding a reading list entry.");
        }
        const added = await ctx.rpc<{ added: { url: string; title: string } }>("readingList.add", {
          url,
          title: args.title,
          hasBeenRead: args.hasBeenRead === true
        });
        return {
          ok: true,
          summary: `added to reading list`,
          content: `Added "${added.added.title}" (${displayUrl(added.added.url)}) to the reading list.`,
          data: added
        };
      }

      const result = await ctx.rpc<{
        count: number;
        entries: Array<{ title: string; url: string; hasBeenRead: boolean; creationTime: number | null }>;
      }>("readingList.list", {});

      if (result.count === 0) {
        return { ok: true, summary: "reading list empty", content: "The reading list is empty.", data: result };
      }

      const lines = result.entries.map(
        (entry) => `${entry.hasBeenRead ? "✓" : "•"} ${entry.title || "(untitled)"} — ${displayUrl(entry.url)}`
      );
      return {
        ok: true,
        summary: `${result.count} reading list entries`,
        content: `Reading list (✓ = read):\n${lines.join("\n")}`,
        data: result
      };
    }
  }
];
