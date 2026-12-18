// Snapshot traversal and text/selector/role search over the registry.

import type { SnapshotNode } from "../../shared/types";
import { collapseWhitespace } from "../../lib/text";
import { currentDomVersion } from "../dom-version";
import { isVisible, walkDeep } from "../dom";
import {
  LEAF_CONTROLS,
  SEMANTIC_ROLES,
  SKIP_TAGS,
  accessibleName,
  implicitRole,
  isInteractive,
  refFor,
  valueOf,
  optionsOf,
  flagsOf,
  hasElementChildren,
  tagOf,
  type RefRegistry
} from "./core";

type WalkContext = {
  registry: RefRegistry;
  out: SnapshotNode[];
  max: number;
  interactiveOnly: boolean;
  truncated: boolean;
  chars: number;
};

function visit(el: Element, depth: number, ctx: WalkContext): void {
  if (ctx.out.length >= ctx.max || ctx.chars > 180_000) {
    ctx.truncated = true;
    return;
  }
  if (SKIP_TAGS.has(tagOf(el))) return;
  if (!isVisible(el)) return;

  const interactive = isInteractive(el);
  if (ctx.interactiveOnly && !interactive) {
    for (const child of el.children) visit(child, depth, ctx);
    if (el.shadowRoot) for (const child of el.shadowRoot.children) visit(child, depth, ctx);
    return;
  }

  const role = implicitRole(el);
  const name = accessibleName(el);
  const semantic = SEMANTIC_ROLES.has(role);
  const textContent = collapseWhitespace(el.textContent ?? "");
  const emitAsText = !interactive && !semantic && textContent.length > 0 && !hasElementChildren(el);
  const emit = interactive || semantic || emitAsText;

  let childDepth = depth;
  if (emit) {
    const node: SnapshotNode = {
      ref: refFor(ctx.registry, el, { role, name: name || textContent.slice(0, 160), tag: el.tagName.toLowerCase() }),
      role,
      name: name || (emitAsText ? textContent.slice(0, 160) : ""),
      depth,
      flags: flagsOf(el),
      interactive
    };
    const value = valueOf(el);
    if (value !== undefined) node.value = value;
    const options = optionsOf(el);
    if (options) node.options = options;
    ctx.out.push(node);
    ctx.chars += node.name.length + (node.value?.length ?? 0) + 24;
    childDepth = depth + 1;
  }

  if (LEAF_CONTROLS.has(role) || role === "img" || role === "iframe") return;
  if (emitAsText) return;

  for (const child of el.children) visit(child, childDepth, ctx);
  if (el.shadowRoot) {
    for (const child of el.shadowRoot.children) visit(child, childDepth, ctx);
  }
}

export type SnapshotVersionState = { version: number; generation: number };

export type SnapshotResponse = {
  nodes: SnapshotNode[];
  total: number;
  truncated: boolean;
  generation: number;
  version: number;
  unchanged?: boolean;
};

export type SnapshotOptions = {
  mode?: "interactive" | "full";
  max?: number;
  /** The DOM version the caller last saw; omit to force a walk. */
  sinceVersion?: number;
  /** Ignore any matching version and walk the tree. */
  force?: boolean;
};

const snapshotVersions = new Map<string, SnapshotVersionState>();

function versionKey(mode: "interactive" | "full", max: number): string {
  return `${mode}:${max}`;
}

/** Forget what was walked at which version (tests, navigation). */
export function resetSnapshotVersions(): void {
  snapshotVersions.clear();
}

/**
 * The pure short-circuit decision. Returns the generation to keep when the
 * caller has already seen this exact view at this exact DOM version, otherwise
 * `null` and the caller must walk.
 */
export function decideSnapshotShortCircuit(input: {
  sinceVersion?: number;
  force?: boolean;
  version: number;
  mode: "interactive" | "full";
  max: number;
  last?: SnapshotVersionState;
}): { generation: number } | null {
  if (input.force) return null;
  if (typeof input.sinceVersion !== "number") return null;
  if (input.sinceVersion !== input.version) return null;
  if (!input.last || input.last.version !== input.version) return null;
  return { generation: input.last.generation };
}

/** The wire shape for an unchanged response (url/title are added by the bridge). */
export function unchangedSnapshot(version: number, generation: number): SnapshotResponse {
  return { unchanged: true, version, generation, nodes: [], total: 0, truncated: false };
}

export function buildSnapshot(
  registry: RefRegistry,
  options: SnapshotOptions = {}
): SnapshotResponse {
  const mode = options.mode === "interactive" ? "interactive" : "full";
  const max = Math.max(20, Math.min(options.max ?? 900, 2500));
  const version = currentDomVersion();
  const key = versionKey(mode, max);
  const last = snapshotVersions.get(key);
  const shortCircuit = decideSnapshotShortCircuit({
    sinceVersion: options.sinceVersion,
    force: options.force,
    version,
    mode,
    max,
    last
  });
  if (shortCircuit) return unchangedSnapshot(version, shortCircuit.generation);

  const root = document.body ?? document.documentElement;
  if (!root) {
    const generation = registry.generation;
    snapshotVersions.set(key, { version, generation });
    return { nodes: [], total: 0, truncated: false, generation, version };
  }

  const ctx: WalkContext = {
    registry,
    out: [],
    max,
    interactiveOnly: mode === "interactive",
    truncated: false,
    chars: 0
  };

  registry.generation += 1;
  for (const child of root.children) visit(child, 0, ctx);
  snapshotVersions.set(key, { version, generation: registry.generation });
  return { nodes: ctx.out, total: ctx.out.length, truncated: ctx.truncated, generation: registry.generation, version };
}

type Scored = { score: number; node: SnapshotNode };

function scoreMatch(el: Element, needle: string): number | null {
  const role = implicitRole(el);
  const interactive = isInteractive(el);
  const name = accessibleName(el).toLowerCase();
  const text = collapseWhitespace(el.textContent ?? "").toLowerCase();

  if (!name.includes(needle) && !text.includes(needle)) return null;

  let score = 0;
  if (name === needle) score += 8;
  else if (name.startsWith(needle)) score += 5;
  else if (name.includes(needle)) score += 3;
  else score += 1;

  if (interactive) score += 3;
  if (SEMANTIC_ROLES.has(role)) score += 1;
  if (!interactive && text.length > 400) score -= 4;
  return score;
}

export function findNodes(registry: RefRegistry, query: string, by: "text" | "selector" | "role"): SnapshotNode[] {
  const results: Scored[] = [];
  const needle = query.toLowerCase();

  if (by === "selector") {
    const push = (el: Element): void => {
      if (!isVisible(el)) return;
      const role = implicitRole(el);
      const name = accessibleName(el);
      const interactive = isInteractive(el);
      results.push({
        score: interactive ? 2 : 1,
        node: {
          ref: refFor(registry, el, { role, name, tag: el.tagName.toLowerCase() }),
          role,
          name,
          depth: 0,
          flags: flagsOf(el),
          interactive
        }
      });
    };

    try {
      Array.from(document.querySelectorAll(query)).slice(0, 40).forEach(push);
    } catch {
      throw new Error(`Invalid CSS selector: ${query}`);
    }

    if (results.length === 0) {
      walkDeep(document.body ?? document.documentElement, (el) => {
        if (results.length >= 40) return false;
        try {
          if (el.matches(query)) push(el);
        } catch {
          /* keep walking */
        }
      });
    }

    return results.slice(0, 25).map((entry) => entry.node);
  }

  walkDeep(document.body ?? document.documentElement, (el) => {
    if (results.length >= 300) return false;
    if (SKIP_TAGS.has(tagOf(el))) return false;
    if (!isVisible(el)) return;

    if (by === "role") {
      if (implicitRole(el) !== query) return;
      const name = accessibleName(el);
      const interactive = isInteractive(el);
      results.push({
        score: interactive ? 2 : 1,
        node: {
          ref: refFor(registry, el, { role: query, name, tag: el.tagName.toLowerCase() }),
          role: query,
          name,
          depth: 0,
          flags: flagsOf(el),
          interactive
        }
      });
      return;
    }

    const score = scoreMatch(el, needle);
    if (score === null) return;
    const role = implicitRole(el);
    const name = accessibleName(el);
    const interactive = isInteractive(el);
    results.push({
      score,
      node: {
        ref: refFor(registry, el, { role, name, tag: el.tagName.toLowerCase() }),
        role,
        name,
        depth: 0,
        flags: flagsOf(el),
        interactive
      }
    });
  });

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, 25).map((entry) => entry.node);
}
