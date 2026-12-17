import { RPC_MARK } from "../shared/protocol";

/**
 * The content-script half of a page watch. It does perception only: pull the
 * watches that apply to this URL from the service worker, observe the target
 * for text changes, debounce the mutation burst, read the settled text and
 * report it back. The service worker (runtime/watches.observe) makes the whole
 * "fire exactly one run per real change" decision, so all of that stays
 * headless-testable; this file is the thin DOM glue that cannot run in tests.
 *
 * Installed from content.js (imported by bridge.ts) with the same one-shot
 * guard. Frames that have no applicable watch simply do nothing.
 */

declare global {
  interface Window {
    __OMNIBROWSE_WATCHER__?: boolean;
  }
}

/** A minimal RPC client: ask the service worker for a route and await its reply. */
async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T | undefined> {
  const response = (await chrome.runtime.sendMessage({ [RPC_MARK]: true, method, params })) as {
    ok?: boolean;
    data?: T;
  };
  return response?.ok ? response.data : undefined;
}

type ActiveWatch = { id: string; target: string; lastSeen?: string };

/** Read the text a watch is watching, or null when the target is not present. */
function readTarget(target: string): string | null {
  let element: Element | null;
  try {
    element = document.querySelector(target);
  } catch {
    return null; // not a valid selector
  }
  if (!element) return null;
  return (element as HTMLElement).innerText ?? element.textContent ?? "";
}

function install(): void {
  void (async () => {
    let watches: ActiveWatch[] = [];
    try {
      watches = (await rpc<{ id: string; target: string; lastSeen?: string }[]>("watch.sync", { url: location.href })) ?? [];
    } catch {
      return; // no service worker / no RPC path: nothing to observe.
    }
    if (watches.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        for (const watch of watches) {
          const observed = readTarget(watch.target);
          if (observed === null) continue; // target not in this frame
          void rpc("watch.observe", { watchId: watch.id, url: location.href, observed }).catch(() => undefined);
        }
      }, 400);
    };

    const observer = new MutationObserver(() => report());
    observer.observe(document.body ?? document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true
    });

    // A new page (or a bfcache restore) can start a watch matching this URL:
    // re-pull and let the observer keep going.
    window.addEventListener("pageshow", () => {
      void rpc<ActiveWatch[]>("watch.sync", { url: location.href })
        .then((fresh) => {
          watches = fresh ?? watches;
        })
        .catch(() => undefined);
    });
  })();

  window.__OMNIBROWSE_WATCHER__ = true;
}

if (!window.__OMNIBROWSE_WATCHER__ && typeof MutationObserver !== "undefined") {
  install();
}
