// Wait conditions and attribute inspection.

import { accessibleName, describeElement, implicitRole, rectOf, resolveRef, type RefRegistry } from "../snapshot";
import { composedContains, deepElementFromPoint, isDisabled, isVisible, sleep, visibleRect } from "../dom";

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
