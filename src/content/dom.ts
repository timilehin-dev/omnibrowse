const MAX_ANCESTOR_WALK = 60;

export function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when `node` is `ancestor` or inside it, crossing shadow boundaries. */
export function composedContains(ancestor: Node, node: Node | null): boolean {
  let current: Node | null = node;
  let guard = 0;
  while (current && guard < 200) {
    if (current === ancestor) return true;
    if (current.parentNode) {
      current = current.parentNode;
    } else {
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host : null;
    }
    guard += 1;
  }
  return false;
}

/** elementFromPoint that descends into open shadow roots. */
export function deepElementFromPoint(x: number, y: number): Element | null {
  let hit = document.elementFromPoint(x, y);
  let guard = 0;
  while (hit?.shadowRoot && guard < 20) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
    guard += 1;
  }
  return hit;
}

const DISABLEABLE = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "OPTION", "OPTGROUP"]);

export function isDisabled(el: Element): boolean {
  if (DISABLEABLE.has(el.tagName) && (el as HTMLInputElement).disabled) return true;
  if (el.getAttribute("aria-disabled") === "true") return true;
  if (DISABLEABLE.has(el.tagName) && el.closest("fieldset[disabled]")) return true;
  return false;
}

/** The nearest element that suppresses pointer events, if any. */
export function pointerEventsBlocked(el: Element): Element | null {
  let current: Element | null = el;
  let guard = 0;
  while (current && guard < MAX_ANCESTOR_WALK) {
    if (getComputedStyle(current).pointerEvents === "none") return current;
    current = current.parentElement;
    guard += 1;
  }
  return null;
}

export type ViewportRect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

export function visibleRect(el: Element): ViewportRect | null {
  const rect = el.getBoundingClientRect();
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, window.innerWidth);
  const bottom = Math.min(rect.bottom, window.innerHeight);
  if (right - left < 1 || bottom - top < 1) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

export function isVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return false;
  if (el.hasAttribute("hidden")) return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if ((el as HTMLElement).inert) return false;

  const style = getComputedStyle(el);
  if (style.display === "none") return false;

  const native = (el as unknown as { checkVisibility?: (options?: Record<string, boolean>) => boolean }).checkVisibility;
  if (typeof native === "function") {
    // Handles ancestor opacity, visibility and display in one native pass.
    if (!native.call(el, { checkOpacity: true, checkVisibilityCSS: true })) return false;
  } else {
    if (style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (Number.parseFloat(style.opacity) === 0) return false;
    let ancestor = el.parentElement;
    let guard = 0;
    while (ancestor && guard < 8) {
      const parentStyle = getComputedStyle(ancestor);
      if (parentStyle.display === "none") return false;
      if (Number.parseFloat(parentStyle.opacity) === 0) return false;
      ancestor = ancestor.parentElement;
      guard += 1;
    }
  }

  if (style.display === "contents") return true;

  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  if (style.clip === "rect(0px, 0px, 0px, 0px)" && style.position === "absolute") return false;
  return true;
}

/** Waits until the element's box stops moving. Returns false if it never settled. */
export async function settle(el: Element, maxMs = 700): Promise<boolean> {
  let last = el.getBoundingClientRect();
  let stable = 0;
  const start = performance.now();
  while (performance.now() - start < maxMs) {
    await nextFrame();
    const rect = el.getBoundingClientRect();
    const still =
      Math.abs(rect.x - last.x) < 0.5 &&
      Math.abs(rect.y - last.y) < 0.5 &&
      Math.abs(rect.width - last.width) < 0.5 &&
      Math.abs(rect.height - last.height) < 0.5;
    if (still) {
      stable += 1;
      if (stable >= 2) return true;
    } else {
      stable = 0;
    }
    last = rect;
  }
  return false;
}

export function scrollableAncestor(el: Element): Element | null {
  let current = el.parentElement;
  let guard = 0;
  while (current && guard < MAX_ANCESTOR_WALK) {
    const style = getComputedStyle(current);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && current.scrollHeight > current.clientHeight + 2) return current;
    current = current.parentElement;
    guard += 1;
  }
  return null;
}

export function documentScrollContainer(): Element | null {
  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollHeight > root.clientHeight + 2) return null;
  let best: Element | null = null;
  let bestDelta = 0;
  for (const el of Array.from(document.body?.children ?? [])) {
    if (!(el instanceof HTMLElement)) continue;
    const style = getComputedStyle(el);
    if (!/(auto|scroll|overlay)/.test(style.overflowY)) continue;
    const delta = el.scrollHeight - el.clientHeight;
    if (delta > bestDelta) {
      best = el;
      bestDelta = delta;
    }
  }
  return best;
}

/** Depth-first walk in document order that also descends into open shadow roots. */
export function walkDeep(root: ParentNode, visit: (el: Element, depth: number) => boolean | void, limit = 15_000): void {
  let count = 0;
  const step = (parent: ParentNode, depth: number): void => {
    if (count >= limit || depth > 60) return;
    for (const child of Array.from(parent.children)) {
      count += 1;
      if (count > limit) return;
      const descend = visit(child, depth);
      if (descend === false) continue;
      step(child, depth + 1);
      if (child.shadowRoot) step(child.shadowRoot, depth + 1);
    }
  };
  step(root, 0);
}

export function focusableWithin(el: Element): HTMLElement[] {
  const selector = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const out: HTMLElement[] = [];
  walkDeep(document.body ?? document.documentElement, (candidate) => {
    if (!(candidate instanceof HTMLElement)) return;
    if (!candidate.matches(selector)) return;
    if (!isVisible(candidate)) return;
    out.push(candidate);
  });
  return out;
}
