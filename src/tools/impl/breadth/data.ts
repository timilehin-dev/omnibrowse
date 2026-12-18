// Artifact and download-export tools.

import type { Artifact } from "../../../shared/types";
import { db } from "../../../lib/db";
import { redactSecrets } from "../../../lib/redact";
import type { ToolDefinition } from "../../defs";
import { utf8ToBase64, DATA_SAVE_MAX_BYTES } from "./helpers";
import {
  ARTIFACT_DEFAULT_MATCHES,
  ARTIFACT_DEFAULT_SLICE,
  getArtifact,
  searchArtifact,
  sliceArtifact
} from "../../../runtime/toolResults";
import { tool } from "../../defs";
import { toolOk, toolFail } from "../../defs";

export const DATA_TOOLS: ToolDefinition[] = [
  tool("data", "artifact_get", "Read a locally attached file from the Clippings notebook. Use it when the user's message contains @artifact:<id>, or when they ask you to work with a file they attached. Returns the stored text, never a network fetch.", "read", "never", {
        id: { type: "string", description: "Artifact id from the user's @artifact: mention." },
        name: { type: "string", description: "Alternative to id: a filename to look up." }
      }, [], async (args) => {
      const id = String(args.id ?? "").trim();
      const name = String(args.name ?? "").trim();
      if (!id && !name) throw new Error("id or name is required.");
      const artifacts = await db.all<Artifact>("artifacts");
      const found = id ? artifacts.find((entry) => entry.id === id) : artifacts.find((entry) => entry.internal !== true && entry.name === name);
      if (!found) {
        return toolFail("no such artifact", "not found", `No attached file matches "${id || name}". Ask the user to re-attach it.`);
      }
      if (found.internal) {
        return toolFail("internal artifact", "use artifact_read", `Artifact ${found.id} is an internal tool result. Read it with artifact_read instead, using offset/limit or query.`);
      }
      return toolOk(`${found.name} (${found.size} chars)`, `Attached file ${found.name} (${found.kind}, ${found.size} chars):\n${found.text ?? ""}`, { artifact: found });
    }),

  tool("data", "artifact_read", "Read back a large tool result that was stored as an artifact. Oversized page reads, snapshots and structured results are replaced in the transcript by a short digest plus an artifact id; call this to read the rest. Pass offset/limit to read a character range, or query to return matching lines. The result says when more remains.", "read", "never", {
        id: { type: "string", description: "Artifact id from a tool result digest, e.g. art_9f2c…." },
        offset: { type: "number", description: "Character offset for a range read, or match index to skip when query is set. Default 0.", minimum: 0 },
        limit: { type: "number", description: "Maximum characters for a range read (default 4000, max 20000), or maximum matching lines for a query (default 40, max 200).", minimum: 1 },
        query: { type: "string", description: "Return lines containing this text instead of a character range." }
      }, ["id"], async (args) => {
      const id = String(args.id ?? "").trim();
      if (!id) {
        return toolFail("missing id", "id is required", "Pass the artifact id from the tool result digest, e.g. artifact_read({ id: \"art_…\" }).");
      }
      const artifact = await getArtifact(id);
      if (!artifact) {
        return toolFail("no such artifact", "not found", `No artifact ${id} is stored. It may have been deleted; call the original tool again to regenerate it.`);
      }
      const offset = typeof args.offset === "number" ? args.offset : 0;

      if (typeof artifact.text !== "string") {
        return toolFail("binary artifact", "artifact has no text body", `${artifact.name} is a binary ${artifact.kind} artifact (${artifact.size} bytes). This reader only handles text; use artifact_get for attached files.`);
      }

      const query = String(args.query ?? "").trim();
      if (query) {
        const limit = typeof args.limit === "number" ? args.limit : ARTIFACT_DEFAULT_MATCHES;
        const found = searchArtifact(artifact, query, offset, limit);
        if (found.total === 0) {
          return toolOk(`no matches in ${artifact.name}`, `No lines in ${artifact.name} match ${JSON.stringify(query)}.`, {
            artifact: { id: artifact.id, name: artifact.name, kind: artifact.kind, total: artifact.text.length },
            total: 0,
            matches: []
          });
        }
        const moreNote = found.hasMore
          ? `\n\n${found.total - found.nextOffset} more match(es). Call artifact_read with id="${artifact.id}", query=${JSON.stringify(query)} and offset=${found.nextOffset} for more.`
          : "\n\n(End of matches.)";
        const body = found.matches.map((match) => `${match.line}: ${match.text}`).join("\n");
        return toolOk(`${found.matches.length} of ${found.total} matching lines in ${artifact.name}`, `${artifact.name}: ${found.total} line(s) match ${JSON.stringify(query)}.\n${body}${moreNote}`, {
          artifact: { id: artifact.id, name: artifact.name, kind: artifact.kind, total: artifact.text.length },
          total: found.total,
          offset: found.offset,
          nextOffset: found.nextOffset,
          hasMore: found.hasMore,
          matches: found.matches
        });
      }

      const limit = typeof args.limit === "number" ? args.limit : ARTIFACT_DEFAULT_SLICE;
      const slice = sliceArtifact(artifact, offset, limit);
      const moreNote = slice.hasMore
        ? `\n\nShowing chars ${slice.offset}–${slice.end} of ${slice.total}. Call artifact_read with id="${artifact.id}" and offset=${slice.nextOffset} for more.`
        : `\n\n(End of artifact; ${slice.total} chars.)`;
      return toolOk(`${artifact.name}: chars ${slice.offset}–${slice.end} of ${slice.total}`, `${artifact.name} (${artifact.kind}, ${slice.total} chars)\n\n${slice.text}${moreNote}`, {
        artifact: { id: artifact.id, name: artifact.name, kind: artifact.kind, total: slice.total },
        offset: slice.offset,
        end: slice.end,
        total: slice.total,
        hasMore: slice.hasMore,
        nextOffset: slice.nextOffset
      });
    }),

  tool("data", "data_save", "Save text you produced - a CSV of scraped rows, a JSON export, a Markdown report - as a real file in the Downloads folder. Use it when the user wants their data out of the chat and into a file. For a table, pipe it through a CSV writer (quote cells containing commas or quotes).", "write", "never", {
        filename: { type: "string", description: "Relative path inside Downloads, e.g. reports/prices.csv. No absolute paths, no .." },
        content: { type: "string", description: "The full file contents as text." },
        mime: { type: "string", description: "MIME type of the content, e.g. text/csv or application/json. Default text/plain." }
      }, ["filename", "content"], async (args, ctx) => {
      const filename = String(args.filename ?? "").trim().replace(/\\/g, "/");
      if (!filename) {
        return toolFail("missing filename", "filename is required", "data_save needs a filename, relative to the Downloads folder, e.g. reports/prices.csv.");
      }
      if (/^[a-zA-Z]:/.test(filename) || filename.startsWith("/") || filename.split("/").includes("..")) {
        return toolFail("bad filename", "filename must be relative", "The filename must be relative to the Downloads folder and may not contain '..'. Try 'reports/prices.csv'.");
      }
      // A downloaded file is a durable artefact outside the browser: never let
      // an API key pasted into a prompt leave with it.
      const content = redactSecrets(String(args.content ?? ""));
      const mime = (String(args.mime ?? "text/plain") || "text/plain").replace(/[^\w+.\-/]/g, "") || "text/plain";
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > DATA_SAVE_MAX_BYTES) {
        return toolFail(`export too large (${Math.round(bytes / 1024 / 1024)} MB)`, "content exceeds the 4 MB save limit", `The file is ~${Math.round(bytes / 1024 / 1024)} MB, over the ${Math.round(DATA_SAVE_MAX_BYTES / 1024 / 1024)} MB limit. Trim the columns or split it into several smaller files and save each.`);
      }
      const url = `data:${mime};base64,${utf8ToBase64(content)}`;
      const result = await ctx.rpc<{ id: number; url: string; filename: string | null }>("downloads.start", {
        url,
        filename
      });
      return toolOk(`saved ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB)`, `Wrote ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB) to the Downloads folder as download ${result.id}. Tell the user the filename; Chrome renames duplicates instead of overwriting.`, { downloadId: result.id, filename, bytes });
    }),
];
