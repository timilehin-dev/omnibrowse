import type { SnapshotNode } from "./types";

export const BRIDGE_MARK = "__omnibrowse_bridge_v1";
export const RPC_MARK = "__omnibrowse_rpc_v1";

export type BridgeOp =
  | "ping"
  | "snapshot"
  | "text"
  | "find"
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

export type BridgeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  return typeof value === "object" && value !== null && (value as Record<string, unknown>)[BRIDGE_MARK] === true;
}

export function renderSnapshot(nodes: SnapshotNode[], limit = 40_000): string {
  const lines: string[] = [];
  let size = 0;
  for (const node of nodes) {
    const indent = "  ".repeat(Math.min(node.depth, 6));
    const value = node.value ? ` value=${JSON.stringify(node.value)}` : "";
    const options = node.options?.length ? ` options=${JSON.stringify(node.options.slice(0, 12).join("|"))}` : "";
    const flags = node.flags.length ? ` ${node.flags.join(" ")}` : "";
    const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
    const line = `${indent}[${node.ref}] ${node.role}${name}${value}${options}${flags}`;
    size += line.length + 1;
    if (size > limit) break;
    lines.push(line);
  }
  return lines.join("\n");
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
