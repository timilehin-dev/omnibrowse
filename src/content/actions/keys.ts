// Keyboard presses, including a synthetic Tab fallback.

import { describeElement, resolveRef, type RefRegistry } from "../snapshot";
import { focusableWithin } from "../dom";

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Esc: 27,
  Backspace: 8,
  Delete: 46,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Insert: 45,
  " ": 32
};

export type PressResult = {
  pressed: string;
  on: string;
  focusMoved: boolean | null;
  note: string;
};

export async function pressKey(
  registry: RefRegistry,
  key: string,
  ref?: string,
  modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}
): Promise<PressResult> {
  const target: EventTarget = ref ? resolveRef(registry, ref).el : document.activeElement ?? document.body;
  if (target instanceof HTMLElement) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* not focusable */
    }
  }

  const beforeFocus = document.activeElement;
  const code = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const init: KeyboardEventInit = {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    keyCode: code,
    which: code,
    bubbles: true,
    cancelable: true,
    composed: true,
    ctrlKey: Boolean(modifiers.ctrl),
    shiftKey: Boolean(modifiers.shift),
    altKey: Boolean(modifiers.alt),
    metaKey: Boolean(modifiers.meta)
  };

  target.dispatchEvent(new KeyboardEvent("keydown", init));
  if (key.length === 1 || key === "Enter") target.dispatchEvent(new KeyboardEvent("keypress", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));

  let focusMoved: boolean | null = null;
  let note = "";

  if (key === "Tab") {
    focusMoved = document.activeElement !== beforeFocus;
    if (!focusMoved) {
      const focusable = focusableWithin(document.body ?? document.documentElement);
      const index = beforeFocus instanceof Element ? focusable.indexOf(beforeFocus as HTMLElement) : -1;
      const next = focusable[index + 1] ?? focusable[0];
      if (next) {
        next.focus();
        focusMoved = true;
        note = "Synthetic Tab does not move focus by itself, so focus was moved to the next focusable element.";
      } else {
        note = "No focusable element was found to move to.";
      }
    }
  }

  return {
    pressed: key,
    on: target instanceof Element ? describeElement(target) : "document",
    focusMoved,
    note
  };
}
