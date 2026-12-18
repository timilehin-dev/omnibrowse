// Page attribute and capture tools.

import type { SnapshotNode } from "../../../shared/types";
import { renderSnapshot, subtreeOf } from "../../../shared/protocol";
import { displayUrl } from "../../../lib/url";
import type { ToolDefinition } from "../types";
import { frameIdParam, snapshotOf, tabIdParam } from "../helpers";

export const PAGE_CAPTURE_TOOLS: ToolDefinition[] = [
  {
    name: "page_attrs",
    description: "Inspect one element in detail: tag, attributes, computed style, box and text.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element reference." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["ref"]
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: unknown }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "attrs",
        payload: { ref: args.ref }
      });
      return {
        ok: true,
        summary: "element detail",
        content: JSON.stringify(result, null, 2).slice(0, 6000),
        data: result
      };
    }
  },

  {
    name: "page_screenshot",
    description: "Capture the visible tab as an image for the user to look at.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const shot = await ctx.rpc<{ dataUrl: string; tabId: number }>("page.screenshot", { tabId: args.tabId });
      const visible = ctx.settings?.vision
        ? "You can see it: the image is attached to your next step with its token cost, so read the pixels, not just the text snapshot."
        : "You cannot see it (vision is off). Use page_snapshot or page_text to reason about the page yourself.";
      return {
        ok: true,
        summary: "screenshot captured",
        content: `Screenshot captured and shown to the user. ${visible}`,
        data: { dataUrl: shot.dataUrl }
      };
    }
  },

  {
    name: "page_frames",
    description: "List the frames inside a tab so you can target content inside an iframe.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: { tabId: tabIdParam }
    },
    handler: async (args, ctx) => {
      const { frames } = await ctx.rpc<{ frames: Array<{ frameId: number; url: string; parentFrameId: number }> }>(
        "page.frames",
        { tabId: args.tabId }
      );
      const lines = frames.map((frame) => `frameId ${frame.frameId} (parent ${frame.parentFrameId}) ${displayUrl(frame.url)}`);
      return {
        ok: true,
        summary: `${frames.length} frames`,
        content: lines.join("\n") || "No frames.",
        data: { frames }
      };
    }
  },
];

