import type { SnapshotNode } from "./types";

export const BRIDGE_MARK = "__omnibrowse_bridge_v1";
export const RPC_MARK = "__omnibrowse_rpc_v1";

export type BridgeOp =
  | "ping"
  | "snapshot"
  | "text"
  | "find"
  | "locate"
  | "click"
  | "type"
  | "press"
  | "scroll"
  | "select"
  | "hover"
  | "wait"
  | "attrs";

export type BridgeRequest = {
  [BRIDGE_MARK]: true;
  op: BridgeOp;
  payload: Record<string, unknown>;
};

export type ElementLocator = {
  /** ARIA role, matched exactly after lowercasing. */
  role?: string;
  /** Accessible name, matched exactly after whitespace/case folding. */
  name?: string;
  /** Visible text, matched as a case-insensitive substring. */
  text?: string;
};

export type LocateResult =
  | {
      found: true;
      ref: string;
      role: string;
      name: string;
      tag: string;
      matches: number;
    }
  | {
      found: false;
      matches: SnapshotNode[];
    };

export type BridgeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  return typeof value === "object" && value !== null && (value as Record<string, unknown>)[BRIDGE_MARK] === true;
}

export function renderSnapshotLine(node: SnapshotNode): string {
  const indent = "  ".repeat(Math.min(node.depth, 6));
  const value = node.value ? ` value=${JSON.stringify(node.value)}` : "";
  const options = node.options?.length ? ` options=${JSON.stringify(node.options.slice(0, 12).join("|"))}` : "";
  const flags = node.flags.length ? ` ${node.flags.join(" ")}` : "";
  const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
  return `${indent}[${node.ref}] ${node.role}${name}${value}${options}${flags}`;
}

export function renderSnapshot(nodes: SnapshotNode[], limit = 40_000): string {
  const lines: string[] = [];
  let size = 0;
  for (const node of nodes) {
    const line = renderSnapshotLine(node);
    size += line.length + 1;
    if (size > limit) break;
    lines.push(line);
  }
  return lines.join("\n");
}

export type Subtree = {
  /** The root node of the subtree, or null when the ref is unknown. */
  root: SnapshotNode | null;
  /** The root plus its descendants, in document order. */
  nodes: SnapshotNode[];
  /** True when the subtree was cut short at `max`. */
  truncated: boolean;
};

/**
 * Expand the subtree rooted at a snapshot reference.
 *
 * A snapshot is a flat list with a `depth` per node: the children of a node
 * are the following nodes with a deeper depth, and the run ends at the first
 * node whose depth is back at or above the parent's. This walks that run so a
 * cheap on-demand deep-dive can show only the interior of one element — the
 * part an `interactive` snapshot hides — without re-rendering the whole page.
 *
 * Pure over the node list, so it is testable headlessly. A ref that does not
 * exist in this document returns an empty subtree with `root` null.
 */
export function subtreeOf(nodes: SnapshotNode[], ref: string, max = 200): Subtree {
  const start = nodes.findIndex((node) => node.ref === ref);
  if (start === -1) return { root: null, nodes: [], truncated: false };

  const root = nodes[start];
  const out: SnapshotNode[] = [root];
  for (let i = start + 1; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.depth <= root.depth) break; // sibling or ancestor: subtree is done
    out.push(node);
    if (out.length === max) return { root, nodes: out, truncated: true };
  }
  return { root, nodes: out, truncated: false };
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}
