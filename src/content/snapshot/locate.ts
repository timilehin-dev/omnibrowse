// Resolve a semantic locator (role/name/text) to one stable element reference.

import type { ElementLocator, LocateResult } from "../../shared/protocol";
import type { SnapshotNode } from "../../shared/types";
import { collapseWhitespace } from "../../lib/text";
import { isVisible, walkDeep } from "../dom";
import {
  accessibleName,
  flagsOf,
  implicitRole,
  isInteractive,
  refFor,
  SKIP_TAGS,
  tagOf,
  type RefRegistry
} from "./core";

function norm(value: string): string {
  return collapseWhitespace(value).toLowerCase();
}

/**
 * Match all provided criteria. A locator must identify exactly one element;
 * when several match, the caller gets the candidates and can pick a ref or add
 * a role/name. Interactive matches win when they are the only interactive hit,
 * which keeps "text" locators from selecting the surrounding card.
 */
export function locateElement(registry: RefRegistry, locator: ElementLocator): LocateResult {
  const role = locator.role ? norm(locator.role) : "";
  const name = locator.name ? norm(locator.name) : "";
  const text = locator.text ? norm(locator.text) : "";
  const matches: SnapshotNode[] = [];

  walkDeep(document.body ?? document.documentElement, (el) => {
    if (matches.length >= 12) return false;
    if (SKIP_TAGS.has(tagOf(el))) return false;
    if (!isVisible(el)) return;
    const elementRole = implicitRole(el);
    if (role && elementRole !== role) return;
    const accessible = accessibleName(el);
    if (name && norm(accessible) !== name) return;
    if (text && !norm(el.textContent ?? "").includes(text)) return;
    matches.push({
      ref: refFor(registry, el, { role: elementRole, name: accessible, tag: el.tagName.toLowerCase() }),
      role: elementRole,
      name: accessible,
      depth: 0,
      flags: flagsOf(el),
      interactive: isInteractive(el)
    });
  });

  const interactive = matches.filter((node) => node.interactive);
  const candidates = interactive.length === 1 ? interactive : matches;
  if (candidates.length !== 1) return { found: false, matches: matches.slice(0, 8) };
  const only = candidates[0] as SnapshotNode;
  const element = registry.byRef.get(only.ref);
  return {
    found: true,
    ref: only.ref,
    role: only.role,
    name: only.name,
    tag: element ? tagOf(element) : "",
    matches: matches.length
  };
}
