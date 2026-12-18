// Download routes.

import { clamp, num, reqNum, reqStr, short, str, textOf, type RouteHandler } from "./params";

export const downloadRoutes: Record<string, RouteHandler> = {
  "downloads.list": async (params) => {
    const limit = clamp(Math.round(num(params, "limit") ?? 20), 1, 100);
    const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit });

    const downloads = items.map((item) => ({
      id: item.id,
      filename: short(item.filename, 300),
      url: short(item.url, 300),
      state: item.state,
      paused: item.paused,
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      percent: item.totalBytes > 0 ? Math.round((item.bytesReceived / item.totalBytes) * 100) : null,
      error: item.error ?? null,
      startTime: item.startTime ?? null,
      mime: item.mime ?? ""
    }));

    return { count: downloads.length, downloads };
  },

  "downloads.start": async (params) => {
    const raw = reqStr(params, "url");
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw new Error(`"url" must be absolute, e.g. https://example.com/file.zip (received "${raw}").`);
    }
    if (!/^(https?|data|file):$/.test(parsed.protocol)) {
      throw new Error(`Chrome cannot download ${parsed.protocol} URLs from an extension. Use http(s), data: or file:.`);
    }

    const options: chrome.downloads.DownloadOptions = { url: parsed.toString(), saveAs: false, conflictAction: "uniquify" };
    const filename = str(params, "filename");
    if (filename && filename.trim()) {
      const clean = filename.trim().replace(/\\/g, "/");
      if (/^([a-zA-Z]:|\/)/.test(clean) || clean.split("/").includes("..")) {
        throw new Error(
          `"filename" must be relative to the Downloads folder and may not contain ".." (received "${filename}"). Use something like "reports/invoice.pdf".`
        );
      }
      options.filename = clean;
    }

    try {
      const id = await chrome.downloads.download(options);
      return { id, url: options.url, filename: options.filename ?? null };
    } catch (error) {
      throw new Error(`Chrome refused the download (${textOf(error)}). Check the URL is reachable and the filename is a relative path.`);
    }
  },

  "downloads.cancel": async (params) => {
    const id = Math.round(reqNum(params, "id"));
    try {
      await chrome.downloads.cancel(id);
    } catch (error) {
      throw new Error(`Could not cancel download ${id} (${textOf(error)}). Call download_list to get live ids; finished downloads cannot be cancelled.`);
    }
    return { cancelled: id };
  },
};
