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
 * guard. A page with no applicable watch installs no observer; a light sync
 * notices a watch created after the page loaded so it starts observing
 * without a reload.
 */

declare global {
  interface Window {
    __OMNIBROWSE_WATCHER__?: boolean;
  }
}

/** How often an open page re-checks for newly created or removed watches. */
const SYNC_EVERY_MS = 5_000;
/** Mutation bursts settle for this long before the text is read and reported. */
const DEBOUNCE_MS = 400;

/** A minimal RPC client: ask the service worker for a route and await its reply. */
async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T | undefined> {
  const response = (await chrome.runtime.sendMessage({ [RPC_MARK]: true, method, params })) as {
    ok?: boolean;
    data?: T;
  };
  return response?.ok ? response.data : undefined;
}

type ActiveWatch = { id: string; target: string; lastSeen?: string };

function textOf(element: Element): string {
  return (element as HTMLElement).innerText ?? element.textContent ?? "";
}

/**
 * Read the text a watch is watching, or null when the target is not present.
 * `target` is a CSS selector when it parses as one; otherwise it is treated as
 * a visible-text pattern and the smallest element containing that text is
 * watched.
 */
function readTarget(target: string): string | null {
  const raw = String(target ?? "").trim();
  if (!raw) return null;

  let selectorValid = true;
  let element: Element | null = null;
  try {
    element = document.querySelector(raw);
  } catch {
    selectorValid = false;
  }
  if (element) return textOf(element);
  if (selectorValid) return null; // a real selector whose element is not on the page

  const root = document.body ?? document.documentElement;
  if (!root) return null;
  let best: Element | null = null;
  let bestLength = Number.MAX_SAFE_INTEGER;
  for (const candidate of Array.from(root.querySelectorAll("*"))) {
    const text = textOf(candidate);
    if (!text.includes(raw)) continue;
    if (text.length < bestLength) {
      best = candidate;
      bestLength = text.length;
    }
  }
  return best ? textOf(best) : null;
}

function install(): void {
  void (async () => {
    let watches: ActiveWatch[] = [];
    let observer: MutationObserver | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const report = () => {
      if (watches.length === 0) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        for (const watch of watches) {
          const observed = readTarget(watch.target);
          if (observed === null) continue; // target not in this frame (yet)
          void rpc("watch.observe", { watchId: watch.id, url: location.href, observed }).catch(() => undefined);
        }
      }, DEBOUNCE_MS);
    };

    const ensureObserver = () => {
      if (observer || watches.length === 0) return;
      observer = new MutationObserver(() => report());
      observer.observe(document.body ?? document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true
      });
    };

    /**
     * Re-pull the watches that apply to this URL. Returns true when a watch id
     * that was not active before appeared, so the caller can immediately seed
     * its baseline instead of waiting for the next mutation.
     */
    const sync = async (): Promise<boolean> => {
      const fresh = (await rpc<ActiveWatch[]>("watch.sync", { url: location.href })) ?? [];
      const known = new Set(watches.map((watch) => watch.id));
      const appeared = fresh.some((watch) => !known.has(watch.id));
      watches = fresh;
      if (watches.length === 0) {
        observer?.disconnect();
        observer = null;
      } else {
        ensureObserver();
      }
      return appeared;
    };

    try {
      await sync();
    } catch {
      return; // no service worker / no RPC path: nothing to observe.
    }

    // Seed every matching watch's baseline from the current text right away.
    // Without this the first mutation would only seed a baseline and the first
    // real change on a freshly loaded page would be swallowed.
    if (watches.length > 0) report();

    // A watch created (or paused/resumed) after this page loaded must start
    // observing without a reload. A light poll notices it, seeds its baseline,
    // and disconnects the observer when no watches remain.
    setInterval(() => {
      if (document.hidden) return;
      void sync()
        .then((appeared) => {
          if (appeared) report();
        })
        .catch(() => undefined);
    }, SYNC_EVERY_MS);

    // A new page (or a bfcache restore) can start a watch matching this URL:
    // re-pull, seed if needed, and let the observer keep going.
    window.addEventListener("pageshow", () => {
      void sync()
        .then(() => {
          if (watches.length > 0) report();
        })
        .catch(() => undefined);
    });
  })();

  window.__OMNIBROWSE_WATCHER__ = true;
}

if (!window.__OMNIBROWSE_WATCHER__ && typeof MutationObserver !== "undefined") {
  install();
}
