// Trusted input, typing and file upload routes.

import { withCdp } from "../../cdp";
import { clamp, num, reqNum, reqStr, requireTabId, str, strList, type RouteHandler } from "../params";
import { BUTTONS, NAMED_KEYS, modifierMask, resolveKey } from "./helpers";

export const cdpInputRoutes: Record<string, RouteHandler> = {
  "cdp.click": async (params) => {
    const tabId = requireTabId(params);
    const x = reqNum(params, "x");
    const y = reqNum(params, "y");
    if (x < 0 || y < 0) {
      throw new Error(`x and y must be viewport coordinates (>= 0). Received (${x}, ${y}).`);
    }
    const requested = (str(params, "button") ?? "left").toLowerCase();
    const button = BUTTONS[requested];
    if (!button) throw new Error(`"button" must be left, right or middle (received "${requested}").`);
    const clickCount = clamp(Math.round(num(params, "clickCount") ?? 1), 1, 3);

    await withCdp(tabId, async (send) => {
      // Trusted input is hit-tested against the visible viewport, so a point
      // below the fold silently hits nothing. Check the box before firing.
      let viewport: { width: number; height: number } | null = null;
      try {
        const metrics = (await send("Page.getLayoutMetrics", {})) as {
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        };
        const box = metrics.cssLayoutViewport;
        if (typeof box?.clientWidth === "number" && typeof box?.clientHeight === "number") {
          viewport = { width: box.clientWidth, height: box.clientHeight };
        }
      } catch {
        /* older targets do not expose layout metrics — click anyway */
      }

      if (viewport && (x > viewport.width || y > viewport.height)) {
        throw new Error(
          `(${x}, ${y}) is outside the visible viewport, which is ${Math.round(viewport.width)}×${Math.round(viewport.height)}. The click would hit nothing — scroll the element into view with page_scroll, then retry.`
        );
      }

      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: button.cdp,
        buttons: button.mask,
        clickCount
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: button.cdp,
        buttons: 0,
        clickCount
      });
    });

    return { tabId, x, y, button: button.cdp, clickCount };
  },

  "cdp.type": async (params) => {
    const tabId = requireTabId(params);
    const text = str(params, "text");
    if (text === undefined) throw new Error('"text" must be a string (pass "" only if you mean to insert nothing).');
    await withCdp(tabId, async (send) => {
      await send("Input.insertText", { text });
    });
    return { tabId, characters: text.length };
  },

  "cdp.key": async (params) => {
    const tabId = requireTabId(params);
    const spec = resolveKey(reqStr(params, "key"));
    const modifiers = modifierMask(params.modifiers);

    await withCdp(tabId, async (send) => {
      const base = {
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        modifiers
      };
      if (spec.text !== undefined) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", text: spec.text, unmodifiedText: spec.text, ...base });
      } else {
        await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      }
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    });

    return { tabId, key: spec.key, modifiers };
  },

  "cdp.upload": async (params) => {
    const tabId = requireTabId(params);
    const selector = reqStr(params, "selector");
    const files = strList(params, "files");
    if (!files || files.length === 0) {
      throw new Error('"files" must be a non-empty array of absolute paths on this machine, e.g. ["C:/Users/me/report.pdf"].');
    }
    for (const file of files) {
      if (!file.trim()) throw new Error('"files" contains an empty path.');
      if (!/^[a-zA-Z]:[\\/]|^\/|^\\\\/.test(file.trim())) {
        throw new Error(
          `"${file}" is not an absolute path. Chrome's file input needs a real local path (C:/Users/... or /Users/...), not a URL or a relative name.`
        );
      }
    }

    const nodeId = await withCdp(tabId, async (send) => {
      const document = (await send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
      const rootId = document.root?.nodeId;
      if (typeof rootId !== "number") throw new Error("Chrome returned no DOM root for this tab — the page may still be loading.");
      const found = (await send("DOM.querySelector", { nodeId: rootId, selector })) as { nodeId?: number };
      if (!found.nodeId) {
        throw new Error(
          `No element matches "${selector}" in the main frame. Check the selector with page_find (by: "selector"); elements inside iframes and shadow roots cannot be reached this way.`
        );
      }
      await send("DOM.setFileInputFiles", { nodeId: found.nodeId, files: files.map((file) => file.trim()) });
      return found.nodeId;
    });

    return { tabId, selector, nodeId, files };
  },
};
