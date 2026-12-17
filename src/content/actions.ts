import {
  accessibleName,
  describeElement,
  implicitRole,
  rectOf,
  refOf,
  resolveRef,
  type RefRegistry
} from "./snapshot";
import {
  composedContains,
  deepElementFromPoint,
  documentScrollContainer,
  focusableWithin,
  isDisabled,
  isVisible,
  nextFrame,
  pointerEventsBlocked,
  scrollableAncestor,
  settle,
  sleep,
  visibleRect,
  type ViewportRect
} from "./dom";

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

export type WaitCondition = "text" | "no-text" | "selector" | "ref" | "ref-gone" | "url" | "idle" | "timeout";

const WAIT_HINTS: Record<string, string> = {
  text: "The text may be inside an iframe, behind a shadow root, or not loaded yet.",
  "no-text": "The text is still present; the page may not have reacted.",
  selector: "The selector may be wrong, or the element may exist but stay invisible.",
  ref: "The element may have been removed, or it exists but is not visible.",
  "ref-gone": "The element is still present.",
  url: "The URL did not change."
};

export async function waitFor(
  registry: RefRegistry,
  condition: WaitCondition,
  value: string | undefined,
  timeoutMs: number,
  quietMs = 400
): Promise<Record<string, unknown>> {
  const started = Date.now();
  const budget = Math.min(Math.max(timeoutMs, 250), 30_000);

  if (condition === "selector" && value) {
    try {
      document.querySelector(value);
    } catch {
      throw new Error(`"${value}" is not a valid CSS selector.`);
    }
  }

  if (condition === "idle") return waitForIdle(budget, quietMs);
  if (condition === "timeout") {
    await sleep(budget);
    return { satisfied: true, condition, elapsedMs: Date.now() - started };
  }

  const deadline = started + budget;

  const check = (): boolean => {
    switch (condition) {
      case "text":
        return value ? (document.body?.innerText ?? "").toLowerCase().includes(value.toLowerCase()) : false;
      case "no-text":
        return value ? !(document.body?.innerText ?? "").toLowerCase().includes(value.toLowerCase()) : false;
      case "selector": {
        if (!value) return false;
        const el = document.querySelector(value);
        return Boolean(el && isVisible(el));
      }
      case "ref": {
        if (!value) return false;
        const el = registry.byRef.get(value);
        return Boolean(el && el.isConnected && isVisible(el));
      }
      case "ref-gone": {
        if (!value) return false;
        const el = registry.byRef.get(value);
        return !el || !el.isConnected;
      }
      case "url":
        return value ? location.href.toLowerCase().includes(value.toLowerCase()) : false;
      default:
        return false;
    }
  };

  while (Date.now() < deadline) {
    if (check()) return { satisfied: true, condition, value, elapsedMs: Date.now() - started };
    await sleep(80);
  }

  return {
    satisfied: false,
    condition,
    value,
    elapsedMs: Date.now() - started,
    hint: WAIT_HINTS[condition] ?? "The condition was not met before the timeout."
  };
}

function waitForIdle(budget: number, quietMs = 400): Promise<Record<string, unknown>> {
  const quiet = Math.max(50, quietMs);
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let timer = 0;
    let hardStop = 0;

    const finish = (satisfied: boolean): void => {
      if (done) return;
      done = true;
      observer.disconnect();
      window.clearTimeout(timer);
      window.clearTimeout(hardStop);
      resolve({ satisfied, condition: "idle", elapsedMs: Date.now() - started });
    };

    const observer = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => finish(true), quiet);
    });

    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });

    timer = window.setTimeout(() => finish(true), quiet);
    hardStop = window.setTimeout(() => finish(false), budget);
  });
}

export function attributesOf(registry: RefRegistry, ref: string): Record<string, unknown> {
  const { el, recovered } = resolveRef(registry, ref);
  const attributes: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) attributes[attr.name] = attr.value.slice(0, 200);

  const style = getComputedStyle(el);
  const rect = rectOf(el);
  const root = el.getRootNode();

  let covered: string | null = null;
  const viewport = visibleRect(el);
  if (viewport) {
    const hit = deepElementFromPoint(viewport.left + viewport.width / 2, viewport.top + viewport.height / 2);
    if (hit && hit !== el && !composedContains(el, hit)) covered = describeElement(hit);
  }

  return {
    role: implicitRole(el),
    name: accessibleName(el),
    tag: el.tagName.toLowerCase(),
    recovered,
    connected: el.isConnected,
    disabled: isDisabled(el),
    shadowHost: root instanceof ShadowRoot ? describeElement(root.host) : null,
    coveredBy: covered,
    pointerEvents: style.pointerEvents,
    attributes,
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    },
    style: {
      display: style.display,
      visibility: style.visibility,
      position: style.position,
      color: style.color,
      backgroundColor: style.backgroundColor,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      overflowY: style.overflowY
    },
    text: (el.textContent ?? "").trim().slice(0, 2000)
  };
}
