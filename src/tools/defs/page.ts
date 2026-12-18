// Page tools: snapshot, read, find, click, type, press, scroll and capture.

import type { SnapshotNode } from "../../shared/types";
import { renderSnapshot, subtreeOf } from "../../shared/protocol";
import { settlePage } from "../settle";
import { displayUrl, isScriptableUrl } from "../../lib/url";
import { guardedRefOp } from "../refop";
import type { ToolDefinition } from "./types";
import { frameIdParam, observeAfter, snapshotOf, tabIdParam } from "./helpers";

export const PAGE_TOOLS: ToolDefinition[] = [
  {
    name: "page_snapshot",
    description:
      "Read the current page as a numbered tree of interactive elements and text blocks. Returns lines like [e12] button \"Sign in\". Call this before acting on a page and again after anything changes it. Element references are only valid for the document they came from.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        mode: {
          type: "string",
          enum: ["interactive", "full"],
          description: "interactive lists only actionable elements; full also includes headings, lists and text blocks."
        },
        max: { type: "number", description: "Maximum nodes to return. Default 900.", minimum: 20, maximum: 2500 }
      }
    },
    handler: async (args, ctx) => {
      const tabId = args.tabId as number | undefined;
      const frameId = (args.frameId as number | undefined) ?? 0;
      const mode = args.mode === "interactive" ? "interactive" : "full";
      const snap = await snapshotOf(ctx, tabId, frameId, mode, (args.max as number | undefined) ?? 900);
      const tree = renderSnapshot(snap.nodes);
      const note = snap.truncated ? `\n\n…truncated at ${snap.nodes.length} of ${snap.total} nodes. Narrow the view with page_find.` : "";
      return {
        ok: true,
        summary: `${snap.nodes.length} nodes`,
        content: `${snap.title}\n${displayUrl(snap.url)}\n\n${tree || "(no visible content)"}${note}`,
        data: { nodes: snap.nodes.length, total: snap.total, truncated: snap.truncated, url: snap.url }
      };
    }
  },

  {
    name: "page_node",
    description:
      "Deep-dive into one element of the current page without re-listing the whole page. Give a reference from page_snapshot (e.g. e42) and it returns that element's interior — the child controls and text an interactive snapshot hides — cheaply. Use it when a snapshot line is too shallow to act on (a card, a table row, a collapsed region) and you only need that branch, not the full page.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        ref: { type: "string", description: "The element reference to expand, from a recent page_snapshot." },
        max: { type: "number", description: "Maximum nodes of the subtree to return. Default 120.", minimum: 1, maximum: 800 }
      },
      required: ["ref"]
    },
    handler: async (args, ctx) => {
      const ref = String(args.ref ?? "").trim();
      if (!ref) {
        return { ok: false, summary: "no ref", error: "ref required", content: "page_node needs a ref from a recent page_snapshot, e.g. e42." };
      }
      const tabId = args.tabId as number | undefined;
      const frameId = (args.frameId as number | undefined) ?? 0;
      const max = Math.max(1, Math.min(800, Number(args.max ?? 120) || 120));

      // A full snapshot so the element's non-interactive interior is present;
      // refs are per-element and stable within the document generation.
      const snap = await snapshotOf(ctx, tabId, frameId, "full", 2500);
      const sub = subtreeOf(snap.nodes, ref, max);

      if (!sub.root) {
        return {
          ok: true,
          summary: "ref not found",
          content: `${snap.title}\n${displayUrl(snap.url)}\n\nReference ${ref} is not in the current page. The page may have navigated or re-rendered — call page_snapshot again and use a fresh reference.`,
          data: { found: false }
        };
      }

      const lead = `Interior of [${ref}] ${sub.root.role}${sub.root.name ? ` \"${sub.root.name}\"` : ""}:`;
      const tree = renderSnapshot(sub.nodes, 12000);
      const note = sub.truncated ? `\n(subtree truncated at ${sub.nodes.length} nodes.)` : "";
      return {
        ok: true,
        summary: `${sub.nodes.length - 1} nodes under [${ref}]`,
        content: `${snap.title}\n${displayUrl(snap.url)}\n\n${lead}\n${tree || "(no children)"}${note}`,
        data: { found: true, nodes: sub.nodes.length, truncated: sub.truncated }
      };
    }
  },

  {
    name: "page_text",
    description:
      "Extract the readable text of the page or one container. Use this to read articles, documentation or long content — far cheaper than a snapshot.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        tabId: tabIdParam,
        frameId: frameIdParam,
        selector: { type: "string", description: "CSS selector for the container to read. Defaults to the main content region." }
      }
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: { title: string; url: string; text: string; characters: number; truncated: boolean } }>(
        "page.op",
        {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "text",
          payload: { selector: args.selector }
        }
      );
      return {
        ok: true,
        summary: `${result.characters} characters`,
        content: `${result.title}\n${displayUrl(result.url)}\n\n${result.text || "(no readable text)"}`,
        data: { characters: result.characters, truncated: result.truncated }
      };
    }
  },

  {
    name: "page_find",
    description:
      "Locate elements by visible text, CSS selector, or ARIA role. Returns references you can act on. Much cheaper than a full snapshot on large pages.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to match, a CSS selector, or a role name depending on `by`." },
        by: { type: "string", enum: ["text", "selector", "role"], description: "How to interpret the query. Default text." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["query"]
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: { results: SnapshotNode[] } }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "find",
        payload: { query: args.query, by: args.by ?? "text" }
      });
      const rows = result.results;
      const text = rows.length ? renderSnapshot(rows, 6000) : "No matching elements.";
      return {
        ok: true,
        summary: `${rows.length} match${rows.length === 1 ? "" : "es"}`,
        content: text,
        data: { count: rows.length }
      };
    }
  },

  {
    name: "page_click",
    description:
      "Click an element by reference. Scrolls it into view, waits for the layout to stop moving, then picks a point that is actually reachable — it tolerates sticky headers and partial overlaps. If the element was replaced by a re-render it is matched again by role and name. Returns what changed, so you can tell a real click from a dead one.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element reference from page_snapshot or page_find, e.g. e12." },
        tabId: tabIdParam,
        frameId: frameIdParam,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button. Default left." },
        clickCount: { type: "number", description: "1 for a click, 2 for a double click. Default 1.", minimum: 1, maximum: 3 }
      },
      required: ["ref"]
    },
    handler: async (args, ctx) => {
      const button = args.button === "right" ? 2 : args.button === "middle" ? 1 : 0;
      const guard = await guardedRefOp(ctx, "page_click", args, () =>
        ctx.rpc<{
          result: { clicked: string; recovered: boolean; domChanged: boolean; effect: string | null; note: string };
        }>("page.op", {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "click",
          payload: { ref: args.ref, button, clickCount: (args.clickCount as number | undefined) ?? 1 }
        }).then((r) => ({ ...r.result, note: r.result.note ?? undefined }))
      );

      if (guard.failure) {
        return {
          ok: false,
          summary: `click failed (${guard.failure.class})`,
          content: `${guard.failure.message}\nNext: ${guard.failure.nextStep}\n\n${guard.failure.observed}`,
          error: guard.failure.message,
          data: { errorClass: guard.failure.class, healed: false }
        };
      }

      const result = guard.result as { clicked: string; recovered: boolean; domChanged: boolean; effect: string | null; note?: string };
      const lines = [`Clicked ${result.clicked}.`];
      if (result.effect) lines.push(`Effect: ${result.effect}.`);
      else if (result.domChanged) lines.push("Effect: the page content changed.");
      else lines.push("Effect: no visible change.");
      if (result.note) lines.push(result.note);
      if (guard.healed) lines.push("Recovered after a brief re-observe.");

      const observed = await observeAfter(
        ctx,
        args.tabId as number | undefined,
        (args.frameId as number | undefined) ?? 0,
        lines.join(" ")
      );

      return {
        ok: true,
        summary: `clicked ${String(args.ref)}${result.effect ? ` · ${result.effect}` : ""}${guard.healed ? " · healed" : ""}`,
        content: observed.content,
        data: { ...observed.data, effect: result.effect, recovered: result.recovered, healed: guard.healed }
      };
    }
  },

  {
    name: "page_type",
    description:
      "Type text into a textbox or contenteditable element. Replaces the current value unless clear is false. Set submit to press Enter afterwards.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Reference of the field to type into." },
        text: { type: "string", description: "The text to enter." },
        clear: { type: "boolean", description: "Replace the existing value. Default true." },
        submit: { type: "boolean", description: "Press Enter after typing. Default false." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["ref", "text"]
    },
    handler: async (args, ctx) => {
      const guard = await guardedRefOp(ctx, "page_type", args, () =>
        ctx.rpc<{
          result: { typed: string; into: string; value: string | null; truncated: boolean; recovered?: boolean; note?: string };
        }>("page.op", {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "type",
          payload: {
            ref: args.ref,
            text: args.text,
            clear: args.clear !== false,
            submit: args.submit === true
          }
        }).then((r) => ({ ...r.result, note: r.result.note ?? undefined }))
      );

      if (guard.failure) {
        return {
          ok: false,
          summary: `type failed (${guard.failure.class})`,
          content: `${guard.failure.message}\nNext: ${guard.failure.nextStep}\n\n${guard.failure.observed}`,
          error: guard.failure.message,
          data: { errorClass: guard.failure.class, healed: false }
        };
      }

      const result = guard.result as { typed: string; into: string; value: string | null; truncated: boolean; note?: string };
      const lines = [`Typed "${result.typed}" into ${result.into}.`];
      if (result.truncated) lines.push("The field's maxlength cut the text short.");
      if (result.value !== null) lines.push(`Field now reads ${result.value}.`);
      if (result.note) lines.push(result.note);

      const observed = await observeAfter(
        ctx,
        args.tabId as number | undefined,
        (args.frameId as number | undefined) ?? 0,
        lines.join(" ")
      );

      return {
        ok: true,
        summary: `typed into ${String(args.ref)}${guard.healed ? " · healed" : ""}`,
        content: observed.content,
        data: { ...observed.data, healed: guard.healed }
      };
    }
  },

  {
    name: "page_press",
    description: "Press a keyboard key, optionally while a specific element has focus.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name, e.g. Enter, Escape, Tab, ArrowDown, or a single character." },
        ref: { type: "string", description: "Element to focus first. Defaults to whatever currently has focus." },
        ctrl: { type: "boolean", description: "Hold Control." },
        shift: { type: "boolean", description: "Hold Shift." },
        alt: { type: "boolean", description: "Hold Alt." },
        meta: { type: "boolean", description: "Hold Meta/Command." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["key"]
    },
    handler: async (args, ctx) => {
      const guard = await guardedRefOp(ctx, "page_press", args, () =>
        ctx.rpc<{
          result: { pressed: string; on: string; focusMoved: boolean | null; note: string };
        }>("page.op", {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "press",
          payload: {
            key: args.key,
            ref: args.ref,
            modifiers: { ctrl: args.ctrl, shift: args.shift, alt: args.alt, meta: args.meta }
          }
        }).then((r) => r.result)
      );

      if (guard.failure) {
        return {
          ok: false,
          summary: `press failed (${guard.failure.class})`,
          content: `${guard.failure.message}\nNext: ${guard.failure.nextStep}\n\n${guard.failure.observed}`,
          error: guard.failure.message,
          data: { errorClass: guard.failure.class, healed: false }
        };
      }

      const result = guard.result as { pressed: string; on: string; focusMoved: boolean | null; note?: string };
      const lines = [`Pressed ${result.pressed} on ${result.on}.`];
      if (result.focusMoved === true) lines.push("Focus moved.");
      if (result.note) lines.push(result.note);

      const observed = await observeAfter(
        ctx,
        args.tabId as number | undefined,
        (args.frameId as number | undefined) ?? 0,
        lines.join(" ")
      );
      return {
        ok: true,
        summary: `pressed ${String(args.key)}${guard.healed ? " · healed" : ""}`,
        content: observed.content,
        data: { ...observed.data, healed: guard.healed }
      };
    }
  },

  {
    name: "page_scroll",
    description:
      "Scroll the page or a scrollable element. Use before snapshotting a long page, or to trigger lazy loading.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "top", "bottom"], description: "Direction. Default down." },
        amount: { type: "number", description: "Pixels to scroll. Defaults to most of one viewport." },
        ref: { type: "string", description: "Scroll this element instead of the page." },
        tabId: tabIdParam,
        frameId: frameIdParam
      }
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{
        result: { direction: string; moved: boolean; scrollY: number; container: string; atEnd: boolean };
      }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "scroll",
        payload: { direction: args.direction ?? "down", amount: args.amount, ref: args.ref }
      });
      // Smart settle instead of a fixed 350ms: lazy-loaded content keeps
      // arriving for a moment after a scroll, so wait until it stops.
      await settlePage(ctx, args.tabId as number | undefined, (args.frameId as number | undefined) ?? 0, 600, 150);

      const where = result.container === "window" ? "the page" : result.container;
      const content = result.moved
        ? `Scrolled ${result.direction} in ${where}. Position is now ${result.scrollY}px.`
        : `Nothing moved — ${where} is already at the ${result.direction === "up" ? "top" : "end"}. Take a snapshot to see what is there.`;

      return {
        ok: true,
        summary: result.moved ? `scrolled ${result.direction}` : "already at the edge",
        content,
        data: result
      };
    }
  },

  {
    name: "page_select",
    description: "Choose an option in a select control by value or by its visible label.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Reference of the select element." },
        value: { type: "string", description: "Option value or visible label." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["ref", "value"]
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: { selected: string; value: string; verified: boolean } }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "select",
        payload: { ref: args.ref, value: args.value }
      });
      return {
        ok: true,
        summary: `selected ${result.selected}`,
        content: `Selected "${result.selected}" (value ${result.value}). The control confirmed the change.`,
        data: result
      };
    }
  },

  {
    name: "page_hover",
    description: "Hover an element to reveal menus, tooltips or hover-only controls.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element to hover." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["ref"]
    },
    handler: async (args, ctx) => {
      const guard = await guardedRefOp(ctx, "page_hover", args, () =>
        ctx.rpc<{ result: Record<string, unknown> }>("page.op", {
          tabId: args.tabId,
          frameId: (args.frameId as number | undefined) ?? 0,
          op: "hover",
          payload: { ref: args.ref }
        }).then((r) => r.result)
      );

      if (guard.failure) {
        return {
          ok: false,
          summary: `hover failed (${guard.failure.class})`,
          content: `${guard.failure.message}\nNext: ${guard.failure.nextStep}\n\n${guard.failure.observed}`,
          error: guard.failure.message,
          data: { errorClass: guard.failure.class, healed: false }
        };
      }

      const observed = await observeAfter(
        ctx,
        args.tabId as number | undefined,
        (args.frameId as number | undefined) ?? 0,
        `Hovered ${String((guard.result as { hovered?: unknown }).hovered ?? args.ref)}.`
      );
      return {
        ok: true,
        summary: `hovered ${String(args.ref)}${guard.healed ? " · healed" : ""}`,
        content: observed.content,
        data: { ...observed.data, healed: guard.healed }
      };
    }
  },

  {
    name: "page_wait",
    description:
      "Wait for a condition to become true: text appears, a selector appears, a reference stays visible, the URL contains a string, or the page goes idle. Use after actions that trigger async work.",
    effects: "read",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        condition: {
          type: "string",
          enum: ["text", "no-text", "selector", "ref", "ref-gone", "url", "idle"],
          description: "What to wait for. ref-gone waits for an element to disappear."
        },
        value: { type: "string", description: "Text, selector, reference or URL fragment. Not needed for idle." },
        timeoutMs: { type: "number", description: "Maximum wait in milliseconds. Default 5000, max 30000." },
        tabId: tabIdParam,
        frameId: frameIdParam
      },
      required: ["condition"]
    },
    handler: async (args, ctx) => {
      const { result } = await ctx.rpc<{ result: Record<string, unknown> }>("page.op", {
        tabId: args.tabId,
        frameId: (args.frameId as number | undefined) ?? 0,
        op: "wait",
        payload: { condition: args.condition, value: args.value, timeoutMs: args.timeoutMs ?? 5000 }
      });
      const satisfied = result.satisfied === true;
      const hint = typeof result.hint === "string" ? ` ${result.hint}` : "";
      return {
        ok: satisfied,
        summary: satisfied ? "condition met" : "timed out",
        content: satisfied
          ? `Condition met after ${String(result.elapsedMs ?? 0)}ms.`
          : `Timed out after ${String(result.elapsedMs ?? 0)}ms waiting for ${String(args.condition)}${args.value ? ` "${String(args.value)}"` : ""}.${hint}`,
        error: satisfied ? undefined : "wait timed out",
        data: result
      };
    }
  },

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
