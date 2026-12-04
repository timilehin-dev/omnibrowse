import type {
  ContentRequest,
  ContentResponse,
  InteractiveElement,
  PageAction,
  PageSnapshot
} from "../shared/messages";

const INTERACTIVE_SELECTOR = [
  "a[href]", "button", "input", "textarea", "select",
  "[role='button']", "[role='link']", "[role='menuitem']",
  "[role='checkbox']", "[role='radio']", "[contenteditable='true']"
].join(",");

function getAccessibleLabel(element: Element): string {
  const aria = element.getAttribute("aria-label");
  if (aria) return aria.trim();

  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean).join(" ");
    if (text) return text;
  }

  if (element instanceof HTMLInputElement && element.labels?.length) {
    return Array.from(element.labels)
      .map((label) => label.textContent?.trim() ?? "").join(" ");
  }

  if (element instanceof HTMLInputElement && element.placeholder) return element.placeholder;
  return element.getAttribute("title")
    ?? element.textContent?.trim().replace(/\s+/g, " ").slice(0, 160)
    ?? "";
}

function getInteractiveElements(): Element[] {
  return Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR))
    .filter((element) => {
      const style = window.getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden";
    })
    .slice(0, 500);
}

function describeElement(element: Element, index: number): InteractiveElement {
  return {
    index,
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute("role"),
    label: getAccessibleLabel(element),
    disabled: ("disabled" in element && Boolean((element as HTMLButtonElement).disabled))
      || element.getAttribute("aria-disabled") === "true"
  };
}

function createSnapshot(): PageSnapshot {
  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText ?? "").slice(0, 30000),
    interactiveElements: getInteractiveElements().map(describeElement)
  };
}

function getTarget(index: number): Element {
  if (!Number.isInteger(index) || index < 0) throw new Error("The element index is invalid.");
  const element = getInteractiveElements()[index];
  if (!element) throw new Error("That element is no longer available. Take a fresh page snapshot.");
  if (element.getAttribute("aria-disabled") === "true"
    || ("disabled" in element && Boolean((element as HTMLButtonElement).disabled))) {
    throw new Error("The selected element is disabled.");
  }
  return element;
}

function executeAction(action: PageAction): void {
  switch (action.kind) {
    case "click": {
      const target = getTarget(action.elementIndex);
      if (!(target instanceof HTMLElement)) throw new Error("The selected element cannot be clicked.");
      target.click();
      return;
    }
    case "type": {
      const target = getTarget(action.elementIndex);
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (target instanceof HTMLInputElement && ["button", "submit", "reset", "checkbox", "radio", "file"].includes(target.type)) {
          throw new Error("Text entry is not supported for this input type.");
        }
        target.focus();
        if (action.clearFirst !== false) target.value = "";
        target.value += action.value;
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      if (target instanceof HTMLElement && target.isContentEditable) {
        target.focus();
        if (action.clearFirst !== false) target.textContent = "";
        target.textContent = (target.textContent ?? "") + action.value;
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: action.value }));
        return;
      }
      throw new Error("The selected element does not accept text.");
    }
    case "select": {
      const target = getTarget(action.elementIndex);
      if (!(target instanceof HTMLSelectElement)) throw new Error("The selected element is not a dropdown.");
      const option = Array.from(target.options).find((item) => item.value === action.value || item.label === action.value);
      if (!option) throw new Error("No dropdown option matches the supplied value.");
      target.value = option.value;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    case "scroll": {
      const amount = Math.max(100, Math.min(action.amount ?? 600, 2000));
      if (action.elementIndex !== undefined) {
        const target = getTarget(action.elementIndex);
        target.scrollBy({ top: action.direction === "down" ? amount : -amount, behavior: "instant" });
      } else {
        window.scrollBy({ top: action.direction === "down" ? amount : -amount, behavior: "instant" });
      }
      return;
    }
  }
}

chrome.runtime.onMessage.addListener(
  (message: ContentRequest, _sender, sendResponse: (response: ContentResponse) => void) => {
    try {
      if (message.type === "CONTENT_GET_SNAPSHOT") {
        sendResponse({ ok: true, snapshot: createSnapshot() });
      } else if (message.type === "CONTENT_EXECUTE_ACTION") {
        executeAction(message.action);
        sendResponse({ ok: true, executed: true });
      }
    } catch (error) {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "The page operation failed."
      });
    }
    return false;
  }
);
