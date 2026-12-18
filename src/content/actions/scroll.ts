// Scrolling, select controls and hover.

import { describeElement, implicitRole, resolveRef, type RefRegistry } from "../snapshot";
import {
  composedContains,
  deepElementFromPoint,
  documentScrollContainer,
  isVisible,
  nextFrame,
  settle,
  sleep,
  visibleRect
} from "../dom";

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

export async function scrollPage(options: {
  direction?: "up" | "down" | "top" | "bottom";
  amount?: number;
}): Promise<Record<string, unknown>> {
  const direction = options.direction ?? "down";
  const amount = options.amount ?? Math.round(window.innerHeight * 0.8);
  const pageBefore = window.scrollY;
  const container = documentScrollContainer();
  const containerBefore = container ? container.scrollTop : 0;
  const used = container ? describeElement(container) : "window";

  if (container) {
    if (direction === "top") container.scrollTop = 0;
    else if (direction === "bottom") container.scrollTop = container.scrollHeight;
    else container.scrollTop += direction === "down" ? amount : -amount;
  } else if (direction === "top") {
    window.scrollTo({ top: 0, behavior: "instant" });
  } else if (direction === "bottom") {
    const height = document.scrollingElement?.scrollHeight ?? document.body.scrollHeight;
    window.scrollTo({ top: height, behavior: "instant" });
  } else {
    window.scrollBy({ top: direction === "down" ? amount : -amount, behavior: "instant" });
  }

  await nextFrame();
  const pageAfter = window.scrollY;
  const containerAfter = container ? container.scrollTop : 0;
  const moved = container ? containerAfter !== containerBefore : pageAfter !== pageBefore;

  return {
    direction,
    amount,
    moved,
    scrollY: Math.round(pageAfter),
    container: used,
    atEnd: !moved
  };
}

export function scrollElement(registry: RefRegistry, ref: string, amount: number): Record<string, unknown> {
  const { el } = resolveRef(registry, ref);
  if (!(el instanceof HTMLElement)) {
    throw new Error(`${ref} is not a scrollable element.`);
  }
  const before = el.scrollTop;
  el.scrollTop += amount;
  return {
    container: describeElement(el),
    moved: el.scrollTop !== before,
    scrollTop: Math.round(el.scrollTop),
    atEnd: el.scrollTop === before
  };
}

export function applySelect(select: HTMLSelectElement, value: string): Record<string, unknown> {
  if (select.disabled) throw new Error(`The select control is disabled.`);

  const options = Array.from(select.options);
  const normalised = value.trim().toLowerCase();
  const match =
    options.find((option) => option.value === value) ??
    options.find((option) => (option.textContent ?? "").trim().toLowerCase() === normalised) ??
    options.find((option) => (option.textContent ?? "").toLowerCase().includes(normalised)) ??
    options.find((option) => option.value.toLowerCase() === normalised);

  if (!match) {
    const available = options
      .slice(0, 12)
      .map((option) => (option.textContent ?? "").trim())
      .filter(Boolean)
      .join(" | ");
    throw new Error(`No option matches "${value}". Available options: ${available || "(none)"}.`);
  }

  if (select.multiple) {
    for (const option of options) option.selected = false;
    match.selected = true;
  } else {
    select.value = match.value;
  }

  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));

  const verified = select.multiple ? match.selected : select.value === match.value;
  if (!verified) {
    throw new Error(
      `The select did not accept "${value}" — it now reports "${select.value}". The page may rebuild the options after each change.`
    );
  }

  return {
    selected: (match.textContent ?? "").trim(),
    value: match.value,
    verified
  };
}

export async function selectOption(registry: RefRegistry, ref: string, value: string): Promise<Record<string, unknown>> {
  const { el, recovered } = resolveRef(registry, ref);
  if (!(el instanceof HTMLSelectElement)) {
    throw new Error(`${ref} is a ${implicitRole(el)}, not a select control. Use page_click for buttons, page_type for text fields.`);
  }
  return { ...applySelect(el, value), recovered };
}

export async function hoverElement(registry: RefRegistry, ref: string): Promise<Record<string, unknown>> {
  const { el, recovered } = resolveRef(registry, ref);
  if (!isVisible(el)) throw new Error(`${ref} (${describeElement(el)}) is not visible.`);

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  await settle(el, 400);

  const rect = visibleRect(el);
  if (!rect) throw new Error(`${ref} has no visible area to hover.`);
  const point: Point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const init = pointerInit(point, 0, 0, 0);

  el.dispatchEvent(new PointerEvent("pointerover", init));
  el.dispatchEvent(new MouseEvent("mouseover", init));
  el.dispatchEvent(new PointerEvent("pointermove", init));
  el.dispatchEvent(new MouseEvent("mousemove", init));

  await sleep(120);
  return { hovered: describeElement(el), recovered };
}
