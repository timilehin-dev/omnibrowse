// Text entry into inputs, textareas and contenteditable regions.

import { describeElement, implicitRole, resolveRef, type RefRegistry } from "../snapshot";
import { isDisabled, isVisible, settle, sleep } from "../dom";

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

async function typeCharByChar(
  el: HTMLInputElement | HTMLTextAreaElement,
  text: string,
  clear: boolean,
  delayMs = 6
): Promise<void> {
  el.focus({ preventScroll: true });
  if (clear) setNativeValue(el, "");
  for (const char of text) {
    const position = el.value.length;
    try {
      el.setSelectionRange(position, position);
    } catch {
      /* type=email/number reject selection APIs */
    }
    el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: char }));
    setNativeValue(el, el.value + char);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: char }));
    await sleep(delayMs);
  }
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

export type TypeResult = {
  typed: string;
  into: string;
  value: string | null;
  truncated: boolean;
  recovered: boolean;
};

export async function typeInto(
  registry: RefRegistry,
  ref: string,
  text: string,
  options: { clear?: boolean; submit?: boolean; delayMs?: number } = {}
): Promise<TypeResult> {
  const { el, recovered } = resolveRef(registry, ref);

  if (isDisabled(el)) {
    throw new Error(`${ref} (${describeElement(el)}) is disabled. Enable it before typing.`);
  }
  if (!isVisible(el)) {
    throw new Error(`${ref} (${describeElement(el)}) is not visible. Call page_snapshot to find the field that is on screen.`);
  }

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  await settle(el, 400);

  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio" || el.type === "file")) {
    throw new Error(`${ref} is a ${el.type} input — use page_click for it.`);
  }

  let truncated = false;
  let target = text;
  let masked: string | null = null;

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.readOnly) throw new Error(`${ref} is read-only.`);
    const clear = options.clear !== false;
    const base = clear ? "" : el.value;
    const max = el.maxLength;
    if (max > 0 && base.length + target.length > max) {
      target = target.slice(0, Math.max(0, max - base.length));
      truncated = true;
    }
    const next = base + target;

    el.focus({ preventScroll: true });
    if (options.delayMs && options.delayMs > 0) {
      await typeCharByChar(el, target, clear, options.delayMs);
    } else {
      setNativeValue(el, next);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: target, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (el.value !== next) await typeCharByChar(el, target, clear);
    }

    if (el.value !== next) {
      throw new Error(
        `Could not set the value of ${describeElement(el)} — the field reports "${el.value.slice(0, 40)}" instead. It may be a custom widget that only accepts real keyboard input. Try page_click on it first, then page_press for individual keys.`
      );
    }
    masked = el.type === "password" ? "•".repeat(Math.min(el.value.length, 12)) : null;
  } else if (el instanceof HTMLElement && el.isContentEditable) {
    el.focus({ preventScroll: true });
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const applied = document.execCommand("insertText", false, text);
    if (!applied || !(el.textContent ?? "").includes(text.slice(0, Math.min(text.length, 8)))) {
      el.textContent = options.clear === false ? `${el.textContent ?? ""}${text}` : text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }
  } else {
    throw new Error(
      `${ref} is a ${implicitRole(el)} and does not accept text. Use page_snapshot to find a textbox, or page_click if this is a button.`
    );
  }

  if (options.submit) {
    const init = { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true } as KeyboardEventInit;
    el.dispatchEvent(new KeyboardEvent("keydown", init));
    el.dispatchEvent(new KeyboardEvent("keypress", init));
    el.dispatchEvent(new KeyboardEvent("keyup", init));
    if (el instanceof HTMLInputElement && el.form) {
      try {
        el.form.requestSubmit();
      } catch {
        /* the form rejected a programmatic submit */
      }
    }
  }

  return {
    typed: text.length > 60 ? `${text.slice(0, 60)}…` : text,
    into: describeElement(el),
    value: masked,
    truncated,
    recovered
  };
}
