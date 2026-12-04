import type { ExtensionMessage, ExtensionMessageResponse, PageSnapshot } from "../shared/messages";

function getAccessibleLabel(element: Element): string {
  const aria = element.getAttribute("aria-label");
  if (aria) return aria.trim();
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? "").filter(Boolean).join(" ");
    if (text) return text;
  }
  if (element instanceof HTMLInputElement && element.labels?.length) {
    return Array.from(element.labels).map((label) => label.textContent?.trim() ?? "").join(" ");
  }
  return element.getAttribute("title") ?? element.textContent?.trim().replace(/\s+/g, " ").slice(0, 160) ?? "";
}

function createSnapshot(): PageSnapshot {
  const selector = ["a[href]", "button", "input", "textarea", "select", "[role='button']", "[role='link']", "[role='menuitem']", "[role='checkbox']", "[role='radio']", "[contenteditable='true']"].join(",");
  const interactiveElements = Array.from(document.querySelectorAll(selector)).slice(0, 500).map((element, index) => ({
    index,
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute("role"),
    label: getAccessibleLabel(element),
    disabled: element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement
      ? element.disabled
      : element.getAttribute("aria-disabled") === "true"
  }));
  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText ?? "").slice(0, 30000),
    interactiveElements
  };
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse: (response: ExtensionMessageResponse) => void) => {
  if (message.type === "PAGE_GET_SNAPSHOT") {
    sendResponse({ ok: true, snapshot: createSnapshot() });
    return false;
  }
  if (message.type === "PAGE_GET_STATUS") {
    sendResponse({ ok: true, status: { ready: document.readyState === "complete" || document.readyState === "interactive" } });
    return false;
  }
  return false;
});
