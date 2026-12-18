// Reading-list tool.

import type { ToolDefinition } from "../../defs";
import { displayUrl } from "../../../lib/url";
import { when } from "./helpers";
import { tool } from "../../defs";
import { toolOk } from "../../defs";

export const READING_TOOLS: ToolDefinition[] = [
  tool("history", "reading_list", "List the user's reading list (Read later), or add a page to it. Read-only unless you pass url and title to add an entry.", "read", "never", {
        url: { type: "string", description: "Absolute http(s) URL to add. Omit to just list." },
        title: { type: "string", description: "Title for the new entry. Required when url is given." },
        hasBeenRead: { type: "boolean", description: "Mark the entry as already read. Default false." }
      }, undefined, async (args, ctx) => {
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
        return toolOk(`added to reading list`, `Added "${added.added.title}" (${displayUrl(added.added.url)}) to the reading list.`, added);
      }

      const result = await ctx.rpc<{
        count: number;
        entries: Array<{ title: string; url: string; hasBeenRead: boolean; creationTime: number | null }>;
      }>("readingList.list", {});

      if (result.count === 0) {
        return toolOk("reading list empty", "The reading list is empty.", result);
      }

      const lines = result.entries.map(
        (entry) => `${entry.hasBeenRead ? "✓" : "•"} ${entry.title || "(untitled)"} — ${displayUrl(entry.url)}`
      );
      return toolOk(`${result.count} reading list entries`, `Reading list (✓ = read):\n${lines.join("\n")}`, result);
    })
];
