/**
 * Monotonic DOM version for snapshot short-circuiting.
 *
 * Every mutation that can change what a snapshot would show bumps the version.
 * A snapshot request that carries the current version can then be answered
 * without walking the tree again. The version is only an optimisation: a
 * missed bump costs one full walk, never a stale result, because a caller only
 * short-circuits when the version it last saw still matches.
 */

let version = 1;
let scheduled = false;
let started = false;

export function currentDomVersion(): number {
  return version;
}

export function bumpDomVersion(): number {
  version += 1;
  return version;
}

/** Reset the counter (tests, and a cold document). */
export function resetDomVersion(next = 1): void {
  version = next;
  scheduled = false;
}

/** Coalesce a mutation burst into one bump per microtask checkpoint. */
function scheduleBump(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    bumpDomVersion();
  });
}

/**
 * Start observing the document. Safe to call more than once and safe in a
 * non-DOM environment (the test runner imports this module headlessly).
 */
export function startDomVersionObserver(): void {
  if (started) return;
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  started = true;

  const root = document.documentElement ?? document.body;
  if (root) {
    const observer = new MutationObserver(scheduleBump);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });
  }

  if (typeof window !== "undefined") {
    window.addEventListener("popstate", () => bumpDomVersion());
    window.addEventListener("hashchange", () => bumpDomVersion());
    window.addEventListener("pageshow", () => bumpDomVersion());
  }

  // A tab that was hidden may have been scrolled, resized or resumed; treat the
  // return as a possible change rather than trusting the old snapshot.
  document.addEventListener("visibilitychange", () => bumpDomVersion());
}
