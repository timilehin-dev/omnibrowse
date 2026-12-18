// Download tools.

import type { ToolDefinition } from "../../defs";
import { displayUrl } from "../../../lib/url";
import { bytes, when } from "./helpers";
import { tool } from "../../defs";

export const DOWNLOAD_TOOLS: ToolDefinition[] = [
  tool("data", "download_list", "List recent downloads with state, progress and error. Use it to check whether a download finished, stalled or was blocked.", "read", "never", {
        limit: { type: "number", description: "How many recent downloads to return. Default 20, max 100.", minimum: 1, maximum: 100 }
      }, undefined, async (args, ctx) => {
      const result = await ctx.rpc<{
        count: number;
        downloads: Array<{
          id: number;
          filename: string;
          url: string;
          state: string;
          paused: boolean;
          bytesReceived: number;
          totalBytes: number;
          percent: number | null;
          error: string | null;
          startTime: number | null;
        }>;
      }>("downloads.list", { limit: args.limit });

      if (result.count === 0) {
        return { ok: true, summary: "no downloads", content: "There are no downloads in this profile.", data: result };
      }

      const lines = result.downloads.map((download) => {
        const progress =
          download.state === "complete"
            ? bytes(download.totalBytes)
            : `${download.percent ?? 0}% of ${bytes(download.totalBytes)}`;
        const problem = download.error ? ` · error: ${download.error}` : "";
        return `${download.id} · ${download.state}${download.paused ? " (paused)" : ""} · ${progress} · ${download.filename || displayUrl(download.url)}${problem}`;
      });

      return {
        ok: true,
        summary: `${result.count} downloads`,
        content: `Recent downloads:\n${lines.join("\n")}`,
        data: result
      };
    }),

  tool("data", "download_start", "Start a download to the Downloads folder without opening a tab. Give a relative filename to control where it lands; Chrome renames duplicates instead of overwriting.", "write", "never", {
        url: { type: "string", description: "Absolute http(s), data: or file: URL to download." },
        filename: { type: "string", description: "Relative path inside Downloads, e.g. reports/invoice.pdf. No absolute paths, no .." }
      }, ["url"], async (args, ctx) => {
      const result = await ctx.rpc<{ id: number; url: string; filename: string | null }>("downloads.start", {
        url: args.url,
        filename: args.filename
      });
      return {
        ok: true,
        summary: `download ${result.id} started`,
        content: `Started download ${result.id} from ${displayUrl(result.url)}${
          result.filename ? ` to Downloads/${result.filename}` : " to the Downloads folder"
        }. Call download_list to watch its progress.`,
        data: result
      };
    }),

  tool("data", "download_cancel", "Cancel an in-progress download by id. Partial files are left on disk and cannot be resumed by Chrome.", "destructive", "always", {
        id: { type: "number", description: "Download id from download_list." }
      }, ["id"], async (args, ctx) => {
      const result = await ctx.rpc<{ cancelled: number }>("downloads.cancel", { id: args.id });
      return {
        ok: true,
        summary: `cancelled download ${result.cancelled}`,
        content: `Cancelled download ${result.cancelled}. Any partial file stays in the Downloads folder.`,
        data: result
      };
    }),
];
