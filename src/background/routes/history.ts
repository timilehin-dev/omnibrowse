// History, bookmark and reading-list routes.

import { absoluteUrl, bool, clamp, num, reqStr, short, str, textOf, type RouteHandler } from "./params";

type ReadingListEntry = {
  url: string;
  title: string;
  hasBeenRead: boolean;
  creationTime?: number;
  lastUpdateTime?: number;
};

type ReadingListApi = {
  query(info: { url?: string; title?: string; hasBeenRead?: boolean }): Promise<ReadingListEntry[]>;
  addEntry(entry: { url: string; title: string; hasBeenRead?: boolean }): Promise<void>;
};

/** chrome.readingList is newer than the bundled @types/chrome, so reach it structurally. */
function readingListApi(): ReadingListApi {
  const api = (chrome as unknown as { readingList?: ReadingListApi }).readingList;
  if (!api) {
    throw new Error("This Chrome build does not expose chrome.readingList. Use bookmark_add instead, or update Chrome.");
  }
  return api;
}

export const historyRoutes: Record<string, RouteHandler> = {
  "history.search": async (params) => {
    const query = str(params, "query") ?? "";
    const maxResults = clamp(Math.round(num(params, "maxResults") ?? 50), 1, 200);
    const sinceMs = num(params, "sinceMs");

    const items = await chrome.history.search({
      text: query,
      maxResults,
      startTime: sinceMs !== undefined ? Math.max(0, sinceMs) : 0
    });

    const visits = items
      .filter((item) => typeof item.url === "string")
      .map((item) => ({
        title: short(item.title ?? "", 200),
        url: item.url ?? "",
        lastVisitTime: item.lastVisitTime ?? null,
        visitCount: item.visitCount ?? 0
      }));

    return { query, count: visits.length, visits };
  },

  "history.delete": async (params) => {
    const url = absoluteUrl(reqStr(params, "url"));
    try {
      await chrome.history.deleteUrl({ url });
    } catch (error) {
      throw new Error(`Could not delete history for ${url} (${textOf(error)}). The URL must be absolute.`);
    }
    return { deleted: url };
  },
  "bookmarks.list": async (params) => {
    const query = str(params, "query");
    let nodes: chrome.bookmarks.BookmarkTreeNode[];
    try {
      nodes = query && query.trim() ? await chrome.bookmarks.search(query.trim()) : await chrome.bookmarks.getTree();
    } catch (error) {
      throw new Error(`Could not read bookmarks (${textOf(error)}).`);
    }

    const rows: Array<{ id: string; title: string; url: string | null; folder: string; parentId: string | null }> = [];
    const walk = (node: chrome.bookmarks.BookmarkTreeNode, path: string): void => {
      const isFolder = !node.url;
      const label = node.title || (node.id === "0" ? "root" : "(untitled)");
      if (!isFolder) {
        rows.push({ id: node.id, title: short(node.title ?? "", 200), url: node.url ?? null, folder: path, parentId: node.parentId ?? null });
      }
      for (const child of node.children ?? []) {
        walk(child, isFolder ? (path ? `${path}/${label}` : label) : path);
      }
    };

    for (const node of nodes) walk(node, "");

    return { count: rows.length, bookmarks: rows.slice(0, 500), truncated: rows.length > 500 };
  },

  "bookmarks.add": async (params) => {
    const title = reqStr(params, "title");
    const url = absoluteUrl(reqStr(params, "url"));
    const parentId = str(params, "parentId");

    const details: chrome.bookmarks.BookmarkCreateArg = { title: short(title, 300), url };
    if (parentId) details.parentId = parentId;

    try {
      const created = await chrome.bookmarks.create(details);
      return { bookmark: { id: created.id, title: created.title, url: created.url ?? url, parentId: created.parentId ?? null } };
    } catch (error) {
      throw new Error(
        `Could not create the bookmark (${textOf(error)}). If parentId was passed, check it exists — call bookmark_list to see folder ids.`
      );
    }
  },

  "bookmarks.remove": async (params) => {
    const id = reqStr(params, "id");
    try {
      await chrome.bookmarks.remove(id);
    } catch (error) {
      throw new Error(`Could not remove bookmark ${id} (${textOf(error)}). Call bookmark_list to get a current id; folders need their children removed first.`);
    }
    return { removed: id };
  },
  "readingList.list": async () => {
    const api = readingListApi();
    const entries = await api.query({});
    return {
      count: entries.length,
      entries: entries.map((entry) => ({
        title: short(entry.title ?? "", 200),
        url: entry.url,
        hasBeenRead: Boolean(entry.hasBeenRead),
        creationTime: entry.creationTime ?? null
      }))
    };
  },

  "readingList.add": async (params) => {
    const api = readingListApi();
    const url = absoluteUrl(reqStr(params, "url"));
    if (!/^https?:/.test(url)) throw new Error(`The reading list only accepts http(s) URLs — "${url}" is not one.`);
    const title = reqStr(params, "title");
    const hasBeenRead = bool(params, "hasBeenRead");

    try {
      await api.addEntry({ url, title: short(title, 300), hasBeenRead: hasBeenRead === true });
    } catch (error) {
      throw new Error(
        `Could not add ${url} to the reading list (${textOf(error)}). It may already be there — call reading_list to check.`
      );
    }

    return { added: { url, title, hasBeenRead: hasBeenRead === true } };
  },
};
