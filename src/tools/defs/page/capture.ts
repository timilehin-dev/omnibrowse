// Page attribute and capture tools.

import type { SnapshotNode } from "../../../shared/types";
import { renderSnapshot, subtreeOf } from "../../../shared/protocol";
import { displayUrl } from "../../../lib/url";
import type { ToolDefinition } from "../types";
import { frameIdParam, snapshotOf, tabIdParam } from "../helpers";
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

  tool("page", "page_screenshot", "Capture the visible tab as an image for the user to look at.", "read", "never", { tabId: tabIdParam }, undefined, async (args, ctx) => {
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

