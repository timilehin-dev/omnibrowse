// MHTML capture.

import { tabIdOf, textOf, type RouteHandler } from "./params";

export const captureRoutes: Record<string, RouteHandler> = {
  "page.mhtml": async (params) => {
    const tabId = await tabIdOf(params);

    let blob: Blob | undefined;
    try {
      blob = await chrome.pageCapture.saveAsMHTML({ tabId });
    } catch (error) {
      throw new Error(
        `Could not capture tab ${tabId} as MHTML (${textOf(error)}). Chrome cannot capture chrome:// pages, the Web Store, PDF viewers, or a tab that is still loading.`
      );
    }

    if (!blob) throw new Error(`Chrome produced no MHTML for tab ${tabId}. The page may have navigated while it was being captured.`);

    return {
      tabId,
      bytes: blob.size,
      kb: Math.round(blob.size / 1024),
      type: blob.type || "multipart/related"
    };
  }
};
