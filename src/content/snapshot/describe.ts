// Human-readable element descriptions used in tool results.

import { accessibleName, implicitRole } from "./core";
import { isVisible } from "../dom";

export function describeElement(el: Element): string {
  const role = implicitRole(el);
  const name = accessibleName(el);
  return name ? `${role} "${name}"` : role;
}

export function isVisibleNow(el: Element): boolean {
  return isVisible(el);
}

export function rectOf(el: Element): { x: number; y: number; width: number; height: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
