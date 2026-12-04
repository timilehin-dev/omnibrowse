import type {
  ContentRequest,
  ContentResponse,
  InteractiveElement,
  PageAction,
  PageActionResult,
  PageSnapshot
} from "../shared/messages";

const INTERACTIVE_SELECTOR = [
  "a[href]", "area[href]", "button", "input", "textarea", "select",
  "summary", "[tabindex]", "[role]",
  "[contenteditable='true']"
].join(",");

const elementRefs = new WeakMap<Element, string>();
const refElements = new Map<string, Element>();
let nextElementRef = 1;

function getElementRef(element: Element): string {
  let ref = elementRefs.get(element);
  if (!ref) {
    ref = `ob-${nextElementRef++}`;
    elementRefs.set(element, ref);
    refElements.set(ref, element);
    if (refElements.size > 1000) {
      const oldestRef = refElements.keys().next().value;
      if (oldestRef) refElements.delete(oldestRef);
    }
  }
  return ref;
}

function getImplicitRole(element: Element): string {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit.trim().split(/\s+/)[0] ?? "generic";
  const tag = element.tagName.toLowerCase();
  if (tag === "a" || tag === "area") return element.hasAttribute("href") ? "link" : "generic";
  if (tag === "button") return "button";
  if (tag === "textarea") return "textbox";
  if (tag === "select") return (element as HTMLSelectElement).multiple ? "listbox" : "combobox";
  if (tag === "summary") return "button";
  if (tag === "input") {
    const type = ((element as HTMLInputElement).type || "text").toLowerCase();
    if (["button", "submit", "reset", "image"].includes(type)) return "button";
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "search") return "searchbox";
    if (type === "range") return "slider";
    if (type === "number") return "spinbutton";
    if (["hidden", "file"].includes(type)) return "generic";
    return "textbox";
  }
  if (element instanceof HTMLElement && element.isContentEditable) return "textbox";
  if (element.getAttribute("tabindex") !== null) return "generic";
  return "generic";
}

function getAccessibleLabel(element: Element): string {
  const aria = element.getAttribute("aria-label")?.trim();
  if (aria) return aria;

  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean).join(" ");
    if (text) return text;
  }

  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    if (element.labels?.length) {
      const labels = Array.from(element.labels).map((label) => label.textContent?.trim() ?? "").filter(Boolean);
      if (labels.length) return labels.join(" ");
    }
    if (element instanceof HTMLInputElement && element.type === "image" && element.alt) return element.alt;
  }

  return element.getAttribute("alt")?.trim()
    || element.getAttribute("title")?.trim()
    || element.getAttribute("placeholder")?.trim()
    || (element instanceof HTMLElement ? (element.innerText || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 160) : "");
}

function isVisible(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  const style = window.getComputedStyle(element);
  return style.display !== "none"
    && style.visibility !== "hidden"
    && style.visibility !== "collapse"
    && element.getClientRects().length > 0;
}

function isEnabled(element: Element): boolean {
  return !(
    ("disabled" in element && Boolean((element as HTMLButtonElement).disabled))
    || element.getAttribute("aria-disabled") === "true"
    || element.closest("[inert]") !== null
  );
}

function getInteractiveElements(): Element[] {
  return Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR))
    .filter((element) => isVisible(element))
    .slice(0, 500);
}

function describeElement(element: Element, index: number): InteractiveElement {
  const item: InteractiveElement = {
    ref: getElementRef(element),
    index,
    tag: element.tagName.toLowerCase(),
    role: getImplicitRole(element),
    label: getAccessibleLabel(element),
    text: (element instanceof HTMLElement ? element.innerText : element.textContent ?? "")
      .trim().replace(/\s+/g, " ").slice(0, 240),
    visible: true,
    enabled: isEnabled(element)
  };
  if (element instanceof HTMLInputElement) {
    item.type = element.type;
    if (element.name) item.name = element.name;
    if (element.placeholder) item.placeholder = element.placeholder;
    if (["checkbox", "radio"].includes(element.type)) item.checked = element.checked;
    item.required = element.required;
  } else if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    if (element.name) item.name = element.name;
    if (element instanceof HTMLTextAreaElement && element.placeholder) item.placeholder = element.placeholder;
    item.required = element.required;
  } else {
    const name = element.getAttribute("name");
    const placeholder = element.getAttribute("placeholder");
    if (name) item.name = name;
    if (placeholder) item.placeholder = placeholder;
  }
  if (element instanceof HTMLAnchorElement) item.href = element.href;
  return item;
}

function createSnapshot(): PageSnapshot {
  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText ?? "").slice(0, 30000),
    capturedAt: new Date().toISOString(),
    interactiveElements: getInteractiveElements().map(describeElement)
  };
}

function getTarget(action: { elementRef?: string; elementIndex?: number }): Element {
  let target: Element | undefined;
  if (action.elementRef) {
    target = getInteractiveElements().find((element) => getElementRef(element) === action.elementRef);
  } else if (Number.isInteger(action.elementIndex) && (action.elementIndex ?? -1) >= 0) {
    target = getInteractiveElements()[action.elementIndex as number];
  } else {
    throw new Error("A valid elementRef is required. Take a fresh page snapshot and use its ref.");
  }
  if (!target || !target.isConnected) {
    throw new Error("The referenced element is no longer available. Take a fresh page snapshot.");
  }
  if (!isVisible(target)) throw new Error("The referenced element is no longer visible.");
  if (!isEnabled(target)) throw new Error("The referenced element is disabled.");
  return target;
}

function setNativeValue(target: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (!setter) throw new Error("This field does not support text entry.");
  setter.call(target, value);
  target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
  target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

function waitForCondition(action: Extract<PageAction, { kind: "wait" }>): Promise<void> {
  const timeoutMs = Math.max(100, Math.min(action.timeoutMs ?? 3000, 10000));
  if (action.condition === "element-visible" || action.condition === "element-hidden") {
    if (!action.elementRef) return Promise.reject(new Error("An elementRef is required for this wait condition."));
    if (!refElements.has(action.elementRef)) return Promise.reject(new Error("Unknown elementRef. Take a fresh page snapshot before waiting on an element."));
  } else if (!action.value?.trim()) {
    return Promise.reject(new Error("A non-empty value is required for this wait condition."));
  }

  const matches = (): boolean => {
    switch (action.condition) {
      case "element-visible": {
        const element = refElements.get(action.elementRef!);
        return Boolean(element?.isConnected && isVisible(element));
      }
      case "element-hidden": {
        const element = refElements.get(action.elementRef!);
        return !element || !element.isConnected || !isVisible(element);
      }
      case "text-present":
        return (document.body?.innerText ?? "").includes(action.value!);
      case "url-contains":
        return location.href.includes(action.value!);
    }
  };

  if (matches()) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const observer = new MutationObserver(check);
    const timeout = window.setTimeout(() => finish(new Error(`Timed out after ${timeoutMs}ms waiting for ${action.condition}.`)), timeoutMs);
    const poll = window.setInterval(check, 100);

    function cleanup(): void {
      observer.disconnect();
      window.clearTimeout(timeout);
      window.clearInterval(poll);
      window.removeEventListener("hashchange", check);
      window.removeEventListener("popstate", check);
    }
    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    }
    function check(): void {
      if (matches()) finish();
    }

    if (document.documentElement) {
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    window.addEventListener("hashchange", check);
    window.addEventListener("popstate", check);
    check();
  });
}

async function executeAction(action: PageAction): Promise<PageActionResult> {
  let target: Element | undefined;
  if (action.kind === "wait") {
    await waitForCondition(action);
    return {
      kind: action.kind,
      ...(action.elementRef ? { targetRef: action.elementRef } : {}),
      dispatched: true,
      verified: true,
      verification: `Wait condition ${action.condition} was satisfied.`,
      urlAfter: location.href
    };
  }
  if (action.kind === "press") {
    if (action.elementRef !== undefined || action.elementIndex !== undefined) target = getTarget(action);
    else target = document.activeElement ?? undefined;
  } else if (action.kind === "extract") {
    // Page-level extraction does not require an element reference.
    if (action.field === "text" || action.field === "value" || action.field === "href" || action.field === "attribute") {
      target = getTarget({
        ...("elementRef" in action && action.elementRef !== undefined ? { elementRef: action.elementRef } : {}),
        ...("elementIndex" in action && action.elementIndex !== undefined ? { elementIndex: action.elementIndex } : {})
      });
    }
  } else if (action.kind !== "scroll" || action.elementRef !== undefined || action.elementIndex !== undefined) {
    target = getTarget(action);
  }

  switch (action.kind) {
    case "click": {
      if (!(target instanceof HTMLElement)) throw new Error("The selected element cannot be clicked.");
      target.click();
      return {
        kind: action.kind, targetRef: getElementRef(target), dispatched: true, verified: false,
        verification: "The click event was dispatched to the referenced visible, enabled element. Site-level completion is not implied.",
        urlAfter: location.href
      };
    }
    case "type": {
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (target instanceof HTMLInputElement && ["button", "submit", "reset", "checkbox", "radio", "file", "hidden"].includes(target.type)) {
          throw new Error("Text entry is not supported for this input type.");
        }
        target.focus();
        const nextValue = action.clearFirst === false ? target.value + action.value : action.value;
        setNativeValue(target, nextValue);
        const verified = target.value === nextValue;
        return {
          kind: action.kind, targetRef: getElementRef(target), dispatched: true, verified,
          verification: verified ? "The field value matches the requested text after input events." : "Input events were dispatched, but the field value did not match.",
          urlAfter: location.href
        };
      }
      if (target instanceof HTMLElement && target.isContentEditable) {
        target.focus();
        const nextText = (action.clearFirst === false ? target.textContent ?? "" : "") + action.value;
        target.textContent = nextText;
        target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: action.value }));
        const verified = target.textContent === nextText;
        return {
          kind: action.kind, targetRef: getElementRef(target), dispatched: true, verified,
          verification: "Text was written and an input event was dispatched to the contenteditable element.",
          urlAfter: location.href
        };
      }
      throw new Error("The referenced element does not accept text.");
    }
    case "select": {
      if (!(target instanceof HTMLSelectElement)) throw new Error("The referenced element is not a dropdown.");
      const option = Array.from(target.options).find((item) => item.value === action.value || item.label === action.value);
      if (!option) throw new Error("No dropdown option matches the supplied value or label.");
      target.value = option.value;
      target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      const verified = target.value === option.value;
      return {
        kind: action.kind, targetRef: getElementRef(target), dispatched: true, verified,
        verification: verified ? "The dropdown value matches the requested option." : "The change event was dispatched, but the selected value could not be verified.",
        urlAfter: location.href
      };
    }
    case "press": {
      if (typeof action.key !== "string" || !action.key.trim() || action.key.length > 64) {
        throw new Error("Provide a valid keyboard key.");
      }
      const keyboardTarget = target instanceof HTMLElement ? target : document.body;
      if (target instanceof HTMLElement) target.focus();
      const init: KeyboardEventInit = {
        key: action.key,
        bubbles: true,
        cancelable: true,
        composed: true,
        ctrlKey: action.ctrlKey ?? false,
        altKey: action.altKey ?? false,
        shiftKey: action.shiftKey ?? false,
        metaKey: action.metaKey ?? false
      };
      keyboardTarget.dispatchEvent(new KeyboardEvent("keydown", init));
      keyboardTarget.dispatchEvent(new KeyboardEvent("keyup", init));
      return {
        kind: action.kind,
        ...(target instanceof Element ? { targetRef: getElementRef(target) } : {}),
        dispatched: true,
        verified: false,
        verification: `Synthetic ${action.key} keydown and keyup events were dispatched. Browser-reserved shortcuts and trusted-user-gesture actions are not guaranteed.`,
        urlAfter: location.href
      };
    }
    case "extract": {
      let extractedValue: string | null;
      if (action.field === "page-text") extractedValue = (document.body?.innerText ?? "").slice(0, 10000);
      else if (action.field === "page-title") extractedValue = document.title;
      else if (action.field === "url") extractedValue = location.href;
      else {
        if (!target) throw new Error("An element target is required for extraction.");
        switch (action.field) {
        case "text":
          extractedValue = (target instanceof HTMLElement ? target.innerText : target.textContent ?? "").trim();
          break;
        case "value":
          if (target instanceof HTMLInputElement) {
            if (["password", "file", "hidden"].includes(target.type)) throw new Error("Sensitive or non-readable input values cannot be extracted.");
            extractedValue = target.value;
          } else if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
            extractedValue = target.value;
          } else if (target instanceof HTMLElement && target.isContentEditable) {
            extractedValue = target.innerText;
          } else {
            throw new Error("The referenced element does not expose a readable form value.");
          }
          break;
        case "href":
          if (!(target instanceof HTMLAnchorElement) && !(target instanceof HTMLAreaElement)) throw new Error("The referenced element is not a link.");
          extractedValue = target.href;
          break;
        case "attribute":
          if (!action.attributeName || !/^(?:aria-[a-z0-9-]+|data-[a-z0-9-]+|title|alt|name|placeholder|role|value)$/.test(action.attributeName)) {
            throw new Error("Provide an allowed attribute name (aria-*, data-*, title, alt, name, placeholder, role or value).");
          }
          if (action.attributeName === "value" && target instanceof HTMLInputElement && ["password", "file", "hidden"].includes(target.type)) {
            throw new Error("Sensitive or non-readable input values cannot be extracted.");
          }
          extractedValue = target.getAttribute(action.attributeName);
          break;
        }
      }
      return {
        kind: action.kind, ...(target ? { targetRef: getElementRef(target) } : {}), dispatched: true, verified: true,
        verification: `The requested ${action.field} value was extracted successfully.`,
        extractedValue, urlAfter: location.href
      };
    }
    case "scroll": {
      const amount = Math.max(100, Math.min(action.amount ?? 600, 2000));
      if (target) {
        target.scrollBy({ top: action.direction === "down" ? amount : -amount, behavior: "instant" });
      } else {
        window.scrollBy({ top: action.direction === "down" ? amount : -amount, behavior: "instant" });
      }
      return {
        kind: action.kind, ...(target ? { targetRef: getElementRef(target) } : {}),
        dispatched: true, verified: false,
        verification: "The scroll command was issued to the page or referenced element.",
        urlAfter: location.href
      };
    }
  }
}

function createNetworkSummary(durationMs = 10_000): Array<Record<string, unknown>> {
  const cutoff = performance.now() - Math.max(1000, Math.min(60_000, durationMs));
  return performance.getEntriesByType("resource")
    .filter((entry): entry is PerformanceResourceTiming => entry.startTime >= cutoff)
    .slice(-200)
    .map((entry) => {
      let url = "Unavailable";
      try { const parsed = new URL(entry.name, location.href); url = parsed.origin + parsed.pathname; } catch { /* Ignore malformed resource names. */ }
      return { url, initiatorType: entry.initiatorType, durationMs: Math.round(entry.duration), startTimeMs: Math.round(entry.startTime), transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize, decodedBodySize: entry.decodedBodySize, nextHopProtocol: entry.nextHopProtocol };
    });
}

chrome.runtime.onMessage.addListener(
  (message: ContentRequest, _sender, sendResponse: (response: ContentResponse) => void) => {
    try {
      if (message.type === "CONTENT_GET_SNAPSHOT") {
        sendResponse({ ok: true, snapshot: createSnapshot() });
      } else if (message.type === "CONTENT_GET_NETWORK_SUMMARY") {
        sendResponse({ ok: true, networkSummary: createNetworkSummary(message.durationMs) });
      } else if (message.type === "CONTENT_EXECUTE_ACTION") {
        void executeAction(message.action).then((result) => {
          sendResponse({ ok: true, executed: true, result });
        }).catch((error: unknown) => {
          sendResponse({ ok: false, error: error instanceof Error ? error.message : "The page operation failed." });
        });
      }
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "The page operation failed."
      });
    }
    return message.type === "CONTENT_EXECUTE_ACTION";
  }
);
