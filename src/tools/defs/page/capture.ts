// Page attribute and capture tools.

import type { SnapshotNode } from "../../../shared/types";
import { renderSnapshot, subtreeOf } from "../../../shared/protocol";
import { displayUrl } from "../../../lib/url";
import type { ToolDefinition } from "../types";
import { frameIdParam, lastSnapshot, shouldEscalateToScreenshot, snapshotOf, tabIdParam, tabInfo } from "../helpers";
import { toolOk } from "..";
import { tool } from "..";

export const PAGE_CAPTURE_TOOLS: ToolDefinition[] = [
  tool("page", "page_attrs", "Inspect one element in detail: tag, attributes, computed style, box and text.", "read", "never", {
        ref: { type: "string", description: "Element reference." },
        tabId: tabIdParam,
        frameId: frameIdParam
      }, ["ref"], async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: unknown }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "attrs",
        payload: { ref: args.ref }
      });
      return toolOk("element detail", JSON.stringify(result, null, 2).slice(0, 6000), result);
    }),

  tool("page", "page_screenshot", "Capture the visible tab as an image for the user to look at.", "read", "never", {
    tabId: tabIdParam,
    frameId: frameIdParam,
    onlyIfUnchanged: {
      type: "boolean",
      description: "Capture only when the page text/DOM is unchanged since the last snapshot. Omit to always capture."
    }
  }, undefined, async (args, ctx) => {
      const tabId = args.tabId as number | undefined;
      const frameId = (args.frameId as number | undefined) ?? 0;
      const onlyIfUnchanged = args.onlyIfUnchanged === true;

      if (onlyIfUnchanged) {
        // observeAfter and page_snapshot cache under the resolved tab id, so
        // resolve first; fall back to the raw id for callers that pass one.
        let resolvedTabId = tabId;
        try {
          const info = await tabInfo(ctx, tabId);
          if (typeof info.id === "number") resolvedTabId = info.id;
        } catch {
          /* keep the raw id */
        }
        const last = lastSnapshot(resolvedTabId, frameId) ?? lastSnapshot(tabId, frameId);
        if (last) {
          let currentVersion: number | undefined;
          try {
            // Reuse the cached view so an unchanged page short-circuits instead
            // of forcing a fresh walk. Do not remember the probe: the change
            // must stay visible to the next diff.
            const probe = await snapshotOf(ctx, resolvedTabId, frameId, last.mode, last.max, {
              sinceVersion: last.version,
              remember: false
            });
            currentVersion = probe.version;
          } catch {
            currentVersion = undefined;
          }
          if (!shouldEscalateToScreenshot({ requested: true, onlyIfUnchanged, lastVersion: last.version, currentVersion })) {
            return toolOk(
              "screenshot skipped",
              "The page text/DOM changed since the last snapshot. Inspect the snapshot diff first, or call page_screenshot without onlyIfUnchanged to force it.",
              { skipped: true, lastVersion: last.version, currentVersion }
            );
          }
        }
      }

      const shot = await ctx.rpc<{ dataUrl: string; tabId: number }>("page.screenshot", { tabId: args.tabId });
      const visible = ctx.settings?.vision
        ? "You can see it: the image is attached to your next step with its token cost, so read the pixels, not just the text snapshot."
        : "You cannot see it (vision is off). Use page_snapshot or page_text to reason about the page yourself.";
      return toolOk("screenshot captured", `Screenshot captured and shown to the user. ${visible}`, { dataUrl: shot.dataUrl });
    }),

  tool("page", "page_frames", "List the frames inside a tab so you can target content inside an iframe.", "read", "never", { tabId: tabIdParam }, undefined, async (args, ctx) => {
      const { frames } = await ctx.rpc<{ frames: Array<{ frameId: number; url: string; parentFrameId: number }> }>(
        "page.frames",
        { tabId: args.tabId }
      );
      const lines = frames.map((frame) => `frameId ${frame.frameId} (parent ${frame.parentFrameId}) ${displayUrl(frame.url)}`);
      return toolOk(`${frames.length} frames`, lines.join("\n") || "No frames.", { frames });
    }),
];

