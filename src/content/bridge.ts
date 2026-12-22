import { isBridgeRequest, type BridgeOp, type BridgeResponse } from "../shared/protocol";
import { truncateMiddle } from "../lib/text";
import {
  attributesOf,
  clickElement,
  hoverElement,
  pressKey,
  scrollElement,
  scrollPage,
  selectOption,
  typeInto,
  waitFor,
  type WaitCondition
} from "./actions";
import { buildSnapshot, createRegistry, findNodes, locateElement, type RefRegistry } from "./snapshot";
import { startDomVersionObserver } from "./dom-version";
// Pull in the page-watch observer so it is installed with the content bridge.
import "./observer";

declare global {
  interface Window {
    __OMNIBROWSE_BRIDGE__?: boolean;
  }
}

const registry: RefRegistry = createRegistry();

function pickRoot(selector?: string): Element {
  if (selector) {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`No element matches selector "${selector}".`);
    return el;
  }
  const candidates = ["main", "[role=main]", "article", "#content", "#main", ".content"];
  for (const candidate of candidates) {
    const el = document.querySelector(candidate);
    if (el && (el.textContent ?? "").trim().length > 400) return el;
  }
  return document.body ?? document.documentElement;
}

function extractText(selector?: string, maxChars = 14_000): Record<string, unknown> {
  const root = pickRoot(selector);
  const clone = root.cloneNode(true) as Element;
  for (const junk of Array.from(clone.querySelectorAll("script, style, noscript, svg, template, [aria-hidden='true']"))) {
    junk.remove();
  }
  const raw = (clone as HTMLElement).innerText ?? clone.textContent ?? "";
  const text = raw
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, index, all) => line.length > 0 || all[index - 1]?.length)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    title: document.title,
    url: location.href,
    text: truncateMiddle(text, maxChars),
    characters: text.length,
    truncated: text.length > maxChars
  };
}

async function handle(op: BridgeOp, payload: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case "ping":
      return { alive: true, url: location.href, title: document.title, readyState: document.readyState };
    case "snapshot": {
      const snapshot = buildSnapshot(registry, {
        mode: payload.mode === "interactive" ? "interactive" : "full",
        max: typeof payload.max === "number" ? payload.max : undefined,
        sinceVersion: typeof payload.sinceVersion === "number" ? payload.sinceVersion : undefined,
        force: payload.force === true
      });
      return { ...snapshot, url: location.href, title: document.title };
    }
    case "text":
      return extractText(typeof payload.selector === "string" ? payload.selector : undefined);
    case "find":
      return {
        results: findNodes(
          registry,
          String(payload.query ?? ""),
          payload.by === "selector" || payload.by === "role" ? payload.by : "text"
        )
      };
    case "locate": {
      const locator = payload.locator;
      if (!locator || typeof locator !== "object" || Array.isArray(locator)) {
        throw new Error("locate needs a locator object with role, name or text.");
      }
      return locateElement(registry, locator as { role?: string; name?: string; text?: string });
    }
    case "click":
      return await clickElement(registry, String(payload.ref ?? ""), {
        button: typeof payload.button === "number" ? payload.button : 0,
        clickCount: typeof payload.clickCount === "number" ? payload.clickCount : 1
      });
    case "type":
      return await typeInto(registry, String(payload.ref ?? ""), String(payload.text ?? ""), {
        clear: payload.clear !== false,
        submit: payload.submit === true,
        delayMs: typeof payload.delayMs === "number" ? payload.delayMs : 0
      });
    case "press":
      return await pressKey(
        registry,
        String(payload.key ?? ""),
        typeof payload.ref === "string" ? payload.ref : undefined,
        (payload.modifiers as Record<string, boolean>) ?? {}
      );
    case "scroll": {
      if (typeof payload.ref === "string" && payload.ref) {
        return scrollElement(registry, payload.ref, typeof payload.amount === "number" ? payload.amount : 400);
      }
      return await scrollPage({
        direction: payload.direction === "up" || payload.direction === "top" || payload.direction === "bottom" ? payload.direction : "down",
        amount: typeof payload.amount === "number" ? payload.amount : undefined
      });
    }
    case "select":
      return await selectOption(registry, String(payload.ref ?? ""), String(payload.value ?? ""));
    case "hover":
      return await hoverElement(registry, String(payload.ref ?? ""));
    case "wait":
      return await waitFor(
        registry,
        (payload.condition as WaitCondition) ?? "text",
        typeof payload.value === "string" ? payload.value : undefined,
        typeof payload.timeoutMs === "number" ? payload.timeoutMs : 5000,
        typeof payload.quietMs === "number" ? Math.min(Math.max(payload.quietMs, 50), 4000) : undefined
      );
    case "attrs":
      return attributesOf(registry, String(payload.ref ?? ""));
    default:
      throw new Error(`Unsupported operation: ${String(op)}`);
  }
}

function install(): void {
  startDomVersionObserver();

  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (response: BridgeResponse) => void) => {
    if (!isBridgeRequest(message)) return false;

    void (async () => {
      try {
        const data = await handle(message.op, message.payload ?? {});
        sendResponse({ ok: true, data });
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();

    return true;
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) registry.generation += 1;
  });

  window.__OMNIBROWSE_BRIDGE__ = true;
}

if (!window.__OMNIBROWSE_BRIDGE__) {
  install();
}
