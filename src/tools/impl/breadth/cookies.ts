// Cookie tools.

import type { ToolDefinition } from "../../defs";
import { displayUrl } from "../../../lib/url";
import { when } from "./helpers";

export const COOKIE_TOOLS: ToolDefinition[] = [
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
];
