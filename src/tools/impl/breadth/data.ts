// Artifact and download-export tools.

import type { Artifact } from "../../../shared/types";
import { db } from "../../../lib/db";
import { redactSecrets } from "../../../lib/redact";
import type { ToolDefinition } from "../../defs";
import { utf8ToBase64, DATA_SAVE_MAX_BYTES } from "./helpers";

export const DATA_TOOLS: ToolDefinition[] = [
  {
    name: "artifact_get",
    group: "data",
    description:
      "Read a locally attached file from the Clippings notebook. Use it when the user's message contains @artifact:<id>, or when they ask you to work with a file they attached. Returns the stored text, never a network fetch.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Artifact id from the user's @artifact: mention." },
        name: { type: "string", description: "Alternative to id: a filename to look up." }
      },
      required: []
    },
    handler: async (args) => {
      const id = String(args.id ?? "").trim();
      const name = String(args.name ?? "").trim();
      if (!id && !name) throw new Error("id or name is required.");
      const artifacts = await db.all<Artifact>("artifacts");
      const found = id ? artifacts.find((entry) => entry.id === id) : artifacts.find((entry) => entry.name === name);
      if (!found) {
        return {
          ok: false,
          summary: "no such artifact",
          content: `No attached file matches "${id || name}". Ask the user to re-attach it.`,
          error: "not found"
        };
      }
      return {
        ok: true,
        summary: `${found.name} (${found.size} chars)`,
        content: `Attached file ${found.name} (${found.kind}, ${found.size} chars):\n${found.text ?? ""}`,
        data: { artifact: found }
      };
    }
  },

  {
    name: "data_save",
    group: "data",
    description:
      "Save text you produced - a CSV of scraped rows, a JSON export, a Markdown report - as a real file in the Downloads folder. Use it when the user wants their data out of the chat and into a file. For a table, pipe it through a CSV writer (quote cells containing commas or quotes).",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Relative path inside Downloads, e.g. reports/prices.csv. No absolute paths, no .." },
        content: { type: "string", description: "The full file contents as text." },
        mime: { type: "string", description: "MIME type of the content, e.g. text/csv or application/json. Default text/plain." }
      },
      required: ["filename", "content"]
    },
    handler: async (args, ctx) => {
      const filename = String(args.filename ?? "").trim().replace(/\\/g, "/");
      if (!filename) {
        return { ok: false, summary: "missing filename", error: "filename is required", content: "data_save needs a filename, relative to the Downloads folder, e.g. reports/prices.csv." };
      }
      if (/^[a-zA-Z]:/.test(filename) || filename.startsWith("/") || filename.split("/").includes("..")) {
        return { ok: false, summary: "bad filename", error: "filename must be relative", content: "The filename must be relative to the Downloads folder and may not contain '..'. Try 'reports/prices.csv'." };
      }
      // A downloaded file is a durable artefact outside the browser: never let
      // an API key pasted into a prompt leave with it.
      const content = redactSecrets(String(args.content ?? ""));
      const mime = (String(args.mime ?? "text/plain") || "text/plain").replace(/[^\w+.\-/]/g, "") || "text/plain";
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > DATA_SAVE_MAX_BYTES) {
        return {
          ok: false,
          summary: `export too large (${Math.round(bytes / 1024 / 1024)} MB)`,
          error: "content exceeds the 4 MB save limit",
          content: `The file is ~${Math.round(bytes / 1024 / 1024)} MB, over the ${Math.round(DATA_SAVE_MAX_BYTES / 1024 / 1024)} MB limit. Trim the columns or split it into several smaller files and save each.`
        };
      }
      const url = `data:${mime};base64,${utf8ToBase64(content)}`;
      const result = await ctx.rpc<{ id: number; url: string; filename: string | null }>("downloads.start", {
        url,
        filename
      });
      return {
        ok: true,
        summary: `saved ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB)`,
        content: `Wrote ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB) to the Downloads folder as download ${result.id}. Tell the user the filename; Chrome renames duplicates instead of overwriting.`,
        data: { downloadId: result.id, filename, bytes }
      };
    }
  },
];
