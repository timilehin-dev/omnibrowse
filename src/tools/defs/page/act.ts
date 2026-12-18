// Page interaction tools.

import { settlePage } from "../../settle";
import { displayUrl } from "../../../lib/url";
import { guardedRefOp } from "../../refop";
import type { ToolDefinition } from "../types";
import { frameIdParam, observeAfter, snapshotOf, tabIdParam } from "../helpers";

export const PAGE_ACT_TOOLS: ToolDefinition[] = [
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
];
