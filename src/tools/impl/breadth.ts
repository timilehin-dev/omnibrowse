import type { ToolContext, ToolDefinition } from "../defs";
import { displayUrl, hostOf } from "../../lib/url";
import { redactSecrets } from "../../lib/redact";
import type { Artifact } from "../../shared/types";
import { db } from "../../lib/db";
import type { Memory, MemoryReview, SitePolicy, SkillReview } from "../../shared/types";
import { readDocument, writeDocument, type DocumentName } from "../../runtime/memory/documents";

/**
 * Browser-API breadth: cookies, site storage, history, bookmarks, downloads,
 * the reading list, the clipboard, request blocking and MHTML capture. All of
 * these run in the service worker through plain chrome.* APIs.
 */

const tabIdParam = { type: "number" as const, description: "Target tab id. Defaults to the active tab." };

/**
 * UTF-8 text to base64, safe for a service worker (no unescape, no
 * ArrayBuffer spread of a full-size array). Chunked so a multi-megabyte
 * export does not blow the call stack.
 */
function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Above this the export is split or shrunk by the model instead. */
const DATA_SAVE_MAX_BYTES = 4 * 1024 * 1024;

async function resolveTab(ctx: ToolContext, tabId: unknown): Promise<number> {
  const id = typeof tabId === "number" && Number.isFinite(tabId) ? tabId : undefined;
  const info = await ctx.rpc<{ tabId?: number }>("page.info", { tabId: id });
  if (typeof info.tabId !== "number") {
    throw new Error("Could not tell which tab to use. Call tab_list and pass an explicit tabId.");
  }
  return info.tabId;
}

function when(ms: number | null | undefined): string {
  if (!ms) return "unknown time";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "unknown time" : date.toISOString().slice(0, 16).replace("T", " ");
}

function bytes(value: number): string {
  if (value < 0) return "unknown size";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "cookie_get",
    group: "storage",
    description:
      "List the cookies a URL would send: name, value, domain, path, expiry and flags. Use it to check whether a session is still valid, which flags a site sets, or what changed after a login.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL whose cookie jar to read, e.g. https://example.com/app." }
      },
      required: ["url"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{
        url: string;
        count: number;
        cookies: Array<{
          name: string;
          value: string;
          domain: string;
          path: string;
          secure: boolean;
          httpOnly: boolean;
          sameSite: string;
          session: boolean;
          expirationDate: number | null;
        }>;
      }>("cookie.list", { url: args.url });

      if (result.count === 0) {
        return {
          ok: true,
          summary: "no cookies",
          content: `No cookies are stored for ${displayUrl(result.url)}. Either the site is not signed in or it keeps state in localStorage — try storage_get.`,
          data: result
        };
      }

      const lines = result.cookies.map((cookie) => {
        const flags = [
          cookie.secure ? "Secure" : "",
          cookie.httpOnly ? "HttpOnly" : "",
          cookie.sameSite !== "unspecified" ? `SameSite=${cookie.sameSite}` : "",
          cookie.session ? "session" : `expires ${when(cookie.expirationDate)}`
        ].filter(Boolean);
        return `${cookie.name}=${cookie.value} — ${cookie.domain}${cookie.path} [${flags.join(" ")}]`;
      });

      return {
        ok: true,
        summary: `${result.count} cookies`,
        content: `Cookies for ${displayUrl(result.url)}:\n${lines.join("\n")}`,
        data: result
      };
    }
  },

  {
    name: "cookie_set",
    group: "storage",
    description:
      "Create or overwrite a cookie for a URL. Values are stored verbatim. Handy for seeding a session token or a feature flag; the domain and path must be compatible with the URL or Chrome rejects it.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL the cookie belongs to." },
        name: { type: "string", description: "Cookie name." },
        value: { type: "string", description: "Cookie value, stored as-is." },
        domain: { type: "string", description: "Cookie domain, e.g. .example.com. Defaults to the URL's host." },
        path: { type: "string", description: "Cookie path. Default /." },
        secure: { type: "boolean", description: "Only send over HTTPS. Required for SameSite=None." },
        httpOnly: { type: "boolean", description: "Hide from page scripts." },
        sameSite: { type: "string", enum: ["unspecified", "lax", "strict", "none"], description: "SameSite policy." },
        expirationDate: {
          type: "number",
          description: "Expiry as a Unix timestamp in seconds (or milliseconds). Omit for a session cookie."
        }
      },
      required: ["url", "name", "value"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ cookie: { name: string; domain: string; path: string; session: boolean } }>("cookie.set", {
        url: args.url,
        name: args.name,
        value: args.value,
        domain: args.domain,
        path: args.path,
        secure: args.secure,
        httpOnly: args.httpOnly,
        sameSite: args.sameSite,
        expirationDate: args.expirationDate
      });

      const cookie = result.cookie;
      return {
        ok: true,
        summary: `set cookie ${cookie.name}`,
        content: `Set ${cookie.name} for ${cookie.domain}${cookie.path}${cookie.session ? " as a session cookie" : ""}. Reload the tab if the page needs to pick it up.`,
        data: result
      };
    }
  },

  {
    name: "cookie_clear",
    group: "storage",
    description: "Delete one cookie by name for a URL. This signs the user out of that site if the cookie was the session — it cannot be undone.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL the cookie belongs to." },
        name: { type: "string", description: "Exact cookie name (case sensitive)." }
      },
      required: ["url", "name"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ removed: { name: string; url: string } }>("cookie.remove", {
        url: args.url,
        name: args.name
      });
      return {
        ok: true,
        summary: `removed ${result.removed.name}`,
        content: `Deleted the cookie ${result.removed.name} for ${displayUrl(result.removed.url)}. If it was a session cookie, that site is now signed out.`,
        data: result
      };
    }
  },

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
  },

  {
    name: "download_list",
    group: "data",
    description: "List recent downloads with state, progress and error. Use it to check whether a download finished, stalled or was blocked.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many recent downloads to return. Default 20, max 100.", minimum: 1, maximum: 100 }
      }
    },
    handler: async (args, ctx) => {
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
    }
  },

  {
    name: "download_start",
    group: "data",
    description:
      "Start a download to the Downloads folder without opening a tab. Give a relative filename to control where it lands; Chrome renames duplicates instead of overwriting.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s), data: or file: URL to download." },
        filename: { type: "string", description: "Relative path inside Downloads, e.g. reports/invoice.pdf. No absolute paths, no .." }
      },
      required: ["url"]
    },
    handler: async (args, ctx) => {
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
    }
  },

  {
    name: "download_cancel",
    group: "data",
    description: "Cancel an in-progress download by id. Partial files are left on disk and cannot be resumed by Chrome.",
    effects: "destructive",
    approval: "always",
    parameters: {
      type: "object",
      properties: {
        id: { type: "number", description: "Download id from download_list." }
      },
      required: ["id"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ cancelled: number }>("downloads.cancel", { id: args.id });
      return {
        ok: true,
        summary: `cancelled download ${result.cancelled}`,
        content: `Cancelled download ${result.cancelled}. Any partial file stays in the Downloads folder.`,
        data: result
      };
    }
  },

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
  },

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

  {
    name: "page_mhtml",
    group: "data",
    description:
      "Capture the current page as a self-contained MHTML archive (HTML plus every inlined resource) and report its size. Useful to confirm a page can be archived; the archive itself stays in the extension.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const tabId = await resolveTab(ctx, args.tabId);
      const result = await ctx.rpc<{ bytes: number; kb: number; type: string }>("page.mhtml", { tabId });
      return {
        ok: true,
        summary: `MHTML ${result.kb} KB`,
        content: `Captured tab ${tabId} as a ${result.kb} KB MHTML archive (${result.type}), with images, CSS and fonts inlined. Only the size is reported — the blob is not written to disk, so tell the user to use Save page as… if they need the file.`,
        data: result
      };
    }
  },

  {
    name: "net_block",
    group: "network",
    description:
      "Block or unblock network requests matching a pattern for this browser session. Use it to stop tracking, ads or a noisy API while testing. Patterns use Chrome's filter syntax: \"||ads.example.com^\" blocks a domain, \"*/analytics/*\" matches a path. Rules are session-scoped and vanish when Chrome restarts.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        urlPattern: { type: "string", description: "Chrome urlFilter pattern, e.g. ||doubleclick.net^ or */track/*." },
        action: { type: "string", enum: ["block", "allow"], description: "block adds the rule, allow removes it." }
      },
      required: ["urlPattern", "action"]
    },
    handler: async (args, ctx) => {
      const result = await ctx.rpc<{ urlPattern: string; action: string; ruleId?: number; removed?: number; note?: string }>(
        "net.block",
        { urlPattern: args.urlPattern, action: args.action }
      );

      const content =
        result.action === "block"
          ? `Blocking requests matching "${result.urlPattern}" (rule ${result.ruleId}). Existing requests are not cancelled — reload the tab to apply it.`
          : `Removed the block on "${result.urlPattern}" (${result.removed ?? 0} rule(s) dropped). Reload the tab to fetch those requests again.`;

      return {
        ok: true,
        summary: `${result.action} ${result.urlPattern}`,
        content: `${content}${result.note ? ` ${result.note}` : ""}`,
        data: result
      };
    }
  }
];
