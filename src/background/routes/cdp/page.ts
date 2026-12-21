// Page JS, screenshot, PDF and accessibility routes.

import { withCdp } from "../../cdp";
import { num, reqNum, reqStr, requireTabId, short, str, textOf, type RouteHandler } from "../params";
import type { AxNode } from "./helpers";

export const cdpPageRoutes: Record<string, RouteHandler> = {
  "cdp.eval": async (params) => {
    const tabId = requireTabId(params);
    const expression = reqStr(params, "expression");

    return withCdp(tabId, async (send) => {
      const response = (await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        includeCommandLineAPI: true
      })) as {
        result?: { type?: string; value?: unknown; description?: string; unserializableValue?: string };
        exceptionDetails?: {
          text?: string;
          lineNumber?: number;
          columnNumber?: number;
          exception?: { description?: string; value?: unknown };
        };
      };

      const failure = response.exceptionDetails;
      if (failure) {
        const detail = failure.exception?.description ?? failure.exception?.value ?? failure.text ?? "the expression threw";
        const firstLine = String(detail).split("\n")[0];
        throw new Error(
          `The expression threw: ${firstLine} (line ${(failure.lineNumber ?? 0) + 1}, column ${(failure.columnNumber ?? 0) + 1}). Nothing was returned.`
        );
      }

      const result = response.result;
      return {
        tabId,
        type: result?.type ?? "undefined",
        value: result?.value ?? null,
        unserializable: result?.unserializableValue ?? null,
        description: result?.description ? short(result.description, 400) : null
      };
    });
  },

  "cdp.screenshot": async (params) => {
    const tabId = requireTabId(params);
    const full = params.full === true;
    const scale = num(params, "scale");
    const clampedScale = scale === undefined ? 1 : Math.min(4, Math.max(1, scale));

    const shot = await withCdp(tabId, async (send) => {
      await send("Page.enable", {});
      return (await send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: full,
        scale: clampedScale
      })) as { data?: string };
    });

    if (!shot.data) throw new Error("Chrome returned an empty screenshot. The tab may be blank, minimised or still loading.");

    return {
      tabId,
      full,
      scale: clampedScale,
      dataUrl: `data:image/png;base64,${shot.data}`,
      bytes: Math.round(shot.data.length * 0.75)
    };
  },

  "cdp.pdf": async (params) => {
    const tabId = requireTabId(params);
    let printed: { data?: string };
    try {
      printed = await withCdp(tabId, async (send) => {
        await send("Page.enable", {});
        return (await send("Page.printToPDF", {
          printBackground: true,
          preferCSSPageSize: false
        })) as { data?: string };
      });
    } catch (error) {
      const raw = textOf(error);
      if (/not implemented|not supported/i.test(raw)) {
        throw new Error(
          `This Chrome build cannot print to PDF through the debugger (${raw}). Use page_fullshot for an image, or ask the user to print the page manually.`
        );
      }
      throw error instanceof Error ? error : new Error(raw);
    }

    if (!printed.data) throw new Error("Chrome returned an empty PDF — the tab may still be loading.");
    return { tabId, data: printed.data, bytes: Math.round(printed.data.length * 0.75) };
  },

  "cdp.ax": async (params) => {
    const tabId = requireTabId(params);
    const limit = 2000;

    return withCdp(tabId, async (send) => {
      await send("Accessibility.enable", {});
      const tree = (await send("Accessibility.getFullAXTree", {})) as { nodes?: AxNode[] };
      const nodes = tree.nodes ?? [];

      const byId = new Map<string, AxNode>();
      for (const node of nodes) if (node.nodeId) byId.set(node.nodeId, node);

      const depthOf = (node: AxNode): number => {
        let depth = 0;
        let current: AxNode | undefined = node;
        const seen = new Set<string>();
        while (current?.parentId && byId.has(current.parentId) && depth < 64) {
          if (seen.has(current.parentId)) break;
          seen.add(current.parentId);
          current = byId.get(current.parentId);
          depth += 1;
        }
        return depth;
      };

      const pruned: Array<{ role: string; name: string; value: string; depth: number }> = [];
      for (const node of nodes) {
        if (node.ignored) continue;
        const role = node.role?.value ?? "";
        if (!role) continue;
        const name = typeof node.name?.value === "string" ? node.name.value : "";
        const rawValue = node.value?.value;
        const value = rawValue === undefined || rawValue === null || typeof rawValue === "object" ? "" : String(rawValue);
        const structural = role === "generic" || role === "none" || role === "InlineTextBox" || role === "LineBreak";
        if (structural && !name && !value) continue;
        pruned.push({ role, name: short(name, 200), value: short(value, 200), depth: depthOf(node) });
        if (pruned.length >= limit) break;
      }

      return { tabId, nodes: pruned, total: nodes.length, truncated: pruned.length >= limit };
    });
  },
};
