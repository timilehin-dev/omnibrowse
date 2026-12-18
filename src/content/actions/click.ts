// Click targeting: hit-test a point that is actually reachable, dispatch the
// full pointer/mouse sequence, then describe what the page did.

import { accessibleName, describeElement, implicitRole, refOf, resolveRef, type RefRegistry } from "../snapshot";
import {
  composedContains,
  deepElementFromPoint,
  isDisabled,
  isVisible,
  nextFrame,
  pointerEventsBlocked,
  scrollableAncestor,
  settle,
  sleep,
  visibleRect
} from "../dom";
import { applySelect } from "./scroll";

const DISMISS_PATTERN = /\b(close|dismiss|accept|agree|allow|got it|ok|continue|consent|reject|deny|no thanks|not now)\b/i;

type Point = { x: number; y: number };

function pointerInit(point: Point, buttons: number, button: number, detail: number): PointerEventInit & MouseEventInit {
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: point.x,
    clientY: point.y,
    screenX: point.x + window.screenX,
    screenY: point.y + window.screenY,
    button,
    buttons,
    detail,
    view: window,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true
  };
}

/** Points spread across the visible box, ordered outward from the centre. */
function candidatePoints(el: Element): Point[] {
  const rect = visibleRect(el);
  if (!rect) return [];
  const fractions = [0.5, 0.28, 0.72, 0.12, 0.88];
  const points: Point[] = [];
  for (const fy of fractions) {
    for (const fx of fractions) {
      points.push({ x: rect.left + rect.width * fx, y: rect.top + rect.height * fy });
    }
  }
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  points.sort(
    (a, b) => Math.abs(a.x - cx) + Math.abs(a.y - cy) - (Math.abs(b.x - cx) + Math.abs(b.y - cy))
  );
  return points;
}

function elementRef(registry: RefRegistry, el: Element): string {
  const ref = refOf(registry, el);
  return ref ? `[${ref}]` : "";
}

function looksDismissive(el: Element): boolean {
  const role = implicitRole(el);
  if (role !== "button" && role !== "link") return false;
  return DISMISS_PATTERN.test(accessibleName(el));
}

function occlusionError(registry: RefRegistry, ref: string, el: Element, blocker: Element | null, settled: boolean): Error {
  const subject = `${ref} (${describeElement(el)})`;
  const moving = settled ? "" : " The element was still moving when the click was attempted.";

  if (!blocker) {
    return new Error(
      `${subject} has no point inside the viewport, so it cannot be clicked. Scroll it into view with page_scroll, or call page_snapshot to check whether it is actually rendered.${moving}`
    );
  }

  const blockerLabel = `${elementRef(registry, blocker)} ${describeElement(blocker)}`.trim();

  if (composedContains(blocker, el)) {
    const scroller = scrollableAncestor(el);
    const hint = scroller
      ? ` It appears to be clipped by ${describeElement(scroller)}; scroll that container first.`
      : " It appears to be clipped or collapsed by an ancestor.";
    return new Error(`${subject} cannot be clicked because it is inside ${blockerLabel}.${hint}${moving}`);
  }

  if (looksDismissive(blocker)) {
    return new Error(
      `${subject} is covered by ${blockerLabel}. That element looks like a dismiss control — click it first, then retry.${moving}`
    );
  }

  return new Error(
    `${subject} is covered by ${blockerLabel}. Nothing was clicked. Close or move that overlay, or target the covering element directly.${moving}`
  );
}

type ElementState = {
  url: string;
  active: Element | null;
  attrs: Record<string, string | null>;
  checked: boolean | null;
  value: string | null;
};

const TRACKED_ATTRS = ["aria-expanded", "aria-pressed", "aria-selected", "aria-checked", "hidden", "open", "disabled"];

function captureState(el: Element): ElementState {
  const attrs: Record<string, string | null> = {};
  for (const name of TRACKED_ATTRS) attrs[name] = el.getAttribute(name);
  return {
    url: location.href,
    active: document.activeElement,
    attrs,
    checked: el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el.checked : null,
    value: el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : null
  };
}

function describeEffect(before: ElementState, after: ElementState, clicked: Element): string | null {
  if (before.url !== after.url) return `navigated to ${after.url.slice(0, 120)}`;
  // Focus is moved onto the clicked element by design, so only report it when the
  // page sent focus somewhere else.
  if (before.active !== after.active && after.active !== clicked) {
    const active = after.active instanceof Element ? describeElement(after.active) : "nothing";
    return `focus moved to ${active}`;
  }
  for (const name of TRACKED_ATTRS) {
    if (before.attrs[name] !== after.attrs[name]) {
      return `${name} changed ${before.attrs[name] ?? "unset"} → ${after.attrs[name] ?? "unset"}`;
    }
  }
  if (before.checked !== after.checked) return `checked ${String(before.checked)} → ${String(after.checked)}`;
  if (before.value !== after.value) return "the field value changed";
  return null;
}

function observeMutations(): { stop: () => number } {
  let count = 0;
  const observer = new MutationObserver((records) => {
    count += records.length;
  });
  try {
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });
  } catch {
    /* document may be in a transitional state */
  }
  return {
    stop: () => {
      observer.disconnect();
      return count;
    }
  };
}

function dispatchClick(el: Element, point: Point, button: number, clickCount: number): void {
  const down = pointerInit(point, 1, button, 1);
  const up = pointerInit(point, 0, button, 1);
  const hover = pointerInit(point, 0, button, 0);

  el.dispatchEvent(new PointerEvent("pointerover", hover));
  el.dispatchEvent(new MouseEvent("mouseover", hover));
  el.dispatchEvent(new PointerEvent("pointermove", hover));
  el.dispatchEvent(new MouseEvent("mousemove", hover));
  el.dispatchEvent(new PointerEvent("pointerdown", down));
  el.dispatchEvent(new MouseEvent("mousedown", down));

  if (el instanceof HTMLElement) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* some elements reject focus */
    }
  }

  el.dispatchEvent(new PointerEvent("pointerup", up));
  el.dispatchEvent(new MouseEvent("mouseup", up));
  el.dispatchEvent(new MouseEvent("click", { ...up, detail: 1 }));

  if (clickCount > 1) {
    el.dispatchEvent(new MouseEvent("click", { ...up, detail: 2 }));
    el.dispatchEvent(new MouseEvent("dblclick", { ...up, detail: 2 }));
  }
}

export type ClickResult = {
  clicked: string;
  ref: string;
  recovered: boolean;
  point: Point;
  domChanged: boolean;
  effect: string | null;
  note: string;
};

export async function clickElement(
  registry: RefRegistry,
  ref: string,
  options: { button?: number; clickCount?: number } = {}
): Promise<ClickResult> {
  const { el, recovered } = resolveRef(registry, ref);
  const button = options.button ?? 0;
  const clickCount = options.clickCount ?? 1;

  if (isDisabled(el)) {
    throw new Error(
      `${ref} (${describeElement(el)}) is disabled, so clicking it would do nothing. Enable it first — for example tick a required checkbox, choose an option, or fill a required field.`
    );
  }

  if (el instanceof HTMLOptionElement) {
    const select = el.closest("select");
    if (select) {
      applySelect(select, el.value);
      return {
        clicked: describeElement(el),
        ref,
        recovered,
        point: { x: 0, y: 0 },
        domChanged: true,
        effect: `selected option "${(el.textContent ?? "").trim()}"`,
        note: "The target was an <option>, so the parent select was set instead of clicking the option."
      };
    }
  }

  if (!isVisible(el)) {
    throw new Error(
      `${ref} (${describeElement(el)}) is not visible. It may sit in a collapsed menu, a closed dialog, or an inactive tab panel. Call page_snapshot to see what is currently rendered.`
    );
  }

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const settled = await settle(el, 700);

  const suppressed = pointerEventsBlocked(el);
  let point: Point | null = null;
  let blocker: Element | null = null;

  if (suppressed) {
    // Hit-testing skips this subtree, but a dispatched event still reaches it and
    // bubbles to whatever handles the click. This is the icon-inside-a-button case.
    const rect = visibleRect(el);
    if (rect) point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  } else {
    for (const candidate of candidatePoints(el)) {
      const hit = deepElementFromPoint(candidate.x, candidate.y);
      if (!hit) continue;
      if (hit === el || composedContains(el, hit)) {
        point = candidate;
        break;
      }
      if (!blocker) blocker = hit;
    }
  }

  if (!point) throw occlusionError(registry, ref, el, blocker, settled);

  const before = captureState(el);
  const mutations = observeMutations();
  dispatchClick(el, point, button, clickCount);
  await sleep(180);
  await nextFrame();
  const domChanged = mutations.stop() > 0;
  const after = captureState(el);

  const effect = describeEffect(before, after, el);
  const notes: string[] = [];
  if (recovered) notes.push(`${ref} had been replaced by a re-render and was matched again by role and name.`);
  if (!settled) notes.push("The layout was still moving; the click may have landed slightly off.");
  if (!domChanged && !effect) {
    notes.push(
      "The page did not visibly react. That is often normal (a click that only stores state), but if you expected a change, call page_snapshot to check."
    );
  }

  return {
    clicked: describeElement(el),
    ref,
    recovered,
    point,
    domChanged,
    effect,
    note: notes.join(" ")
  };
}
