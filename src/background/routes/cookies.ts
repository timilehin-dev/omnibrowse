// Cookie routes.

import { absoluteUrl, bool, num, reqStr, short, str, textOf, type RouteHandler } from "./params";

/* ------------------------------------------------------------------ */
/* Cookies                                                             */
/* ------------------------------------------------------------------ */

function summarizeCookie(cookie: chrome.cookies.Cookie): Record<string, unknown> {
  return {
    name: cookie.name,
    value: short(cookie.value, 160),
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    session: cookie.session,
    expirationDate: cookie.expirationDate ?? null,
    hostOnly: cookie.hostOnly
  };
}

function sameSiteOf(raw: string): chrome.cookies.SameSiteStatus {
  const normalised = raw.trim().toLowerCase().replace(/[-_\s]/g, "");
  if (normalised === "strict") return "strict";
  if (normalised === "lax") return "lax";
  if (normalised === "none" || normalised === "norestriction") return "no_restriction";
  if (normalised === "unspecified" || normalised === "default") return "unspecified";
  throw new Error(`"sameSite" must be one of: unspecified, lax, strict, none. Received "${raw}".`);
}

export const cookieRoutes: Record<string, RouteHandler> = {
  "cookie.list": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`Cookies only exist for http(s) pages — "${url}" has no cookie jar.`);

    let cookies: chrome.cookies.Cookie[];
    try {
      cookies = await chrome.cookies.getAll({ url });
    } catch (error) {
      throw new Error(`Could not read cookies for ${url} (${textOf(error)}). Check the URL is a full http(s) address.`);
    }

    const sorted = cookies
      .slice()
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name))
      .map(summarizeCookie);

    return { url, count: sorted.length, cookies: sorted };
  },

  "cookie.set": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`Cookies can only be set on http(s) URLs — "${url}" is not one.`);
    const name = reqStr(params, "name");
    const value = str(params, "value");
    if (value === undefined) throw new Error('"value" must be a string (pass "" for an empty cookie).');

    const details: chrome.cookies.SetDetails = { url, name, value };
    const domain = str(params, "domain");
    if (domain) details.domain = domain.trim();
    const path = str(params, "path");
    if (path) details.path = path;
    const secure = bool(params, "secure");
    if (secure !== undefined) details.secure = secure;
    const httpOnly = bool(params, "httpOnly");
    if (httpOnly !== undefined) details.httpOnly = httpOnly;
    const sameSite = str(params, "sameSite");
    if (sameSite) details.sameSite = sameSiteOf(sameSite);
    const expirationDate = num(params, "expirationDate");
    if (expirationDate !== undefined) {
      details.expirationDate = expirationDate > 10_000_000_000 ? expirationDate / 1000 : expirationDate;
    }

    let cookie: chrome.cookies.Cookie | null;
    try {
      cookie = await chrome.cookies.set(details);
    } catch (error) {
      throw new Error(`Chrome rejected the cookie (${textOf(error)}). Check the domain/path combination and that the URL is http(s).`);
    }

    if (!cookie) {
      throw new Error(
        `Chrome refused to store "${name}" for ${url}. Usual causes: the domain does not match the URL's host, the path is not a prefix of the URL path, or sameSite "none" was requested without secure: true.`
      );
    }

    return { cookie: summarizeCookie(cookie) };
  },

  "cookie.remove": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    const name = reqStr(params, "name");

    const removed = await chrome.cookies.remove({ url, name }).catch((error: unknown) => {
      throw new Error(`Could not remove cookie "${name}" (${textOf(error)}). The URL must be http(s) and match the cookie's domain.`);
    });

    if (!removed) {
      throw new Error(`No cookie named "${name}" exists for ${url}. Call cookie_get first to see the exact names (they are case sensitive).`);
    }

    return { removed: { name: removed.name, url: removed.url } };
  },
};
