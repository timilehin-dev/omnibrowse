/**
 * Thin wrapper around chrome.debugger.
 *
 * The debugger is a scarce, user-visible resource: attaching shows Chrome's
 * "started debugging this browser" infobar and only one client (us, DevTools, or
 * another extension) may hold a tab at a time. Every entry point therefore
 * attaches, does its work, and detaches in a finally block. Nothing is left
 * attached when a call returns.
 */

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export type CdpEvent = { method: string; params: Record<string, unknown> };

const PROTOCOL_VERSION = "1.3";

function textOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}

function attachError(tabId: number, error: unknown): Error {
  const raw = textOf(error);
  if (/another debugger is already attached|already attached to the tab/i.test(raw)) {
    return new Error(
      `DevTools is open on tab ${tabId} — close it and retry. Only one debugger client can attach to a tab, so close the DevTools window (or stop the other extension that is debugging it). If nothing is open, another OmniBrowse CDP call may still be finishing; wait a second and try again.`
    );
  }
  if (/no tab with id|no tab with given id|tab was closed|target closed/i.test(raw)) {
    return new Error(
      `The tab ${tabId} is gone — it was closed or crashed. Call tab_list to see which tabs are still open.`
    );
  }
  if (/cannot access|cannot attach|chrome:\/\/|extensions gallery|webstore|not allowed|permission/i.test(raw)) {
    return new Error(
      `Chrome refused the debugger on tab ${tabId} (${raw}). chrome:// pages, the Web Store, PDF viewers and other extensions' pages cannot be debugged — navigate to a normal http(s) page first.`
    );
  }
  return new Error(
    `Chrome refused the debugger on tab ${tabId} (${raw}). Retry once; if it keeps failing, reload the tab.`
  );
}

function commandError(method: string, error: unknown): Error {
  const raw = textOf(error);
  if (/not attached|detached|session closed/i.test(raw)) {
    return new Error(
      `The debugger detached before ${method} finished — DevTools (or another extension) probably attached to the tab. Close it and retry.`
    );
  }
  if (/no tab with id|target closed/i.test(raw)) {
    return new Error(`The tab closed while ${method} was running. Call tab_list to see what is still open.`);
  }
  if (/cannot find context|execution context|target navigated|inspected target navigated|frame was removed/i.test(raw)) {
    return new Error(
      `The page navigated or reloaded while ${method} was running. Wait for it to finish loading, take a fresh snapshot, then retry.`
    );
  }
  if (/no node with given id|node with given id|document with given id|could not find node/i.test(raw)) {
    return new Error(
      `${method} failed: that element is no longer in the page (${raw}). Take a fresh snapshot and retry with a current ref.`
    );
  }
  return new Error(`${method} failed: ${raw}`);
}

/** One CDP operation at a time per tab, so concurrent calls never fight over attach. */
const queue = new Map<number, Promise<unknown>>();

export type Override = { method: string; params: Record<string, unknown> };

/**
 * Emulation overrides die with the session, and we detach after every call. To
 * make emulate/emulate_reset mean something, the requested overrides are kept
 * here and re-applied on the next attach, so later CDP work (eval, screenshots,
 * network capture) sees the emulated tab.
 */
const overrides = new Map<number, Override[]>();

export function rememberOverrides(tabId: number, list: Override[]): void {
  if (list.length === 0) overrides.delete(tabId);
  else overrides.set(tabId, list);
}

export function currentOverrides(tabId: number): Override[] {
  return overrides.get(tabId) ?? [];
}

export function forgetOverrides(tabId: number): void {
  overrides.delete(tabId);
}

export function rememberedOverrides(tabId: number): number {
  return overrides.get(tabId)?.length ?? 0;
}

async function runCdp<T>(tabId: number, fn: (send: CdpSend) => Promise<T>): Promise<T> {
  const target: chrome.debugger.Debuggee = { tabId };

  // The store build profile drops the `debugger` permission, so chrome.debugger
  // is undefined there. Fail with an actionable message instead of a TypeError
  // so the CDP tools degrade rather than crash.
  if (typeof chrome === "undefined" || !chrome.debugger) {
    throw new Error(
      "The trusted-input tier needs the `debugger` permission, which this build does not request. Use the standard build, or fall back to the synthetic page tools."
    );
  }

  try {
    await chrome.debugger.attach(target, PROTOCOL_VERSION);
  } catch (error) {
    throw attachError(tabId, error);
  }

  const send: CdpSend = async (method, params) => {
    try {
      const result = await chrome.debugger.sendCommand(target, method, (params ?? {}) as object);
      return result as unknown;
    } catch (error) {
      throw commandError(method, error);
    }
  };

  try {
    for (const override of overrides.get(tabId) ?? []) {
      try {
        await send(override.method, override.params);
      } catch {
        // The target rejected a remembered override (it may have navigated).
        // The caller's own command will report anything it actually needs.
      }
    }
    return await fn(send);
  } finally {
    // Detach even when fn threw, even when the tab is gone (detach then rejects
    // harmlessly). Leaving the session attached would keep the infobar up and
    // lock DevTools out of the tab.
    await chrome.debugger.detach(target).catch(() => undefined);
  }
}

/**
 * Attach to `tabId`, run `fn` with a `send` bound to that session, then detach.
 * Domains are NOT enabled for you — call `Network.enable` / `Page.enable` etc.
 * from inside `fn` when the commands you use require it.
 */
export async function withCdp<T>(tabId: number, fn: (send: CdpSend) => Promise<T>): Promise<T> {
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new Error(`A numeric tabId is required to use the debugger (received ${String(tabId)}). Call tab_list for ids.`);
  }

  const previous = queue.get(tabId) ?? Promise.resolve();
  const next = previous.then(
    () => runCdp(tabId, fn),
    () => runCdp(tabId, fn)
  );
  // Keep the chain alive for the next caller without leaking rejections.
  queue.set(
    tabId,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}

export async function isAttached(tabId: number): Promise<boolean> {
  try {
    const targets = await chrome.debugger.getTargets();
    return targets.some((target) => target.tabId === tabId && target.attached);
  } catch {
    return false;
  }
}

/**
 * Listen for protocol events from one tab. Returns an unsubscribe function; call
 * it in a finally so a finished capture stops buffering. Events only arrive
 * while a session is attached.
 */
export function onCdpEvent(tabId: number, listener: (event: CdpEvent) => void): () => void {
  const handler = (source: chrome.debugger.Debuggee, method: string, params?: object): void => {
    if (source.tabId !== tabId) return;
    listener({ method, params: (params ?? {}) as Record<string, unknown> });
  };
  chrome.debugger.onEvent.addListener(handler);
  return () => {
    try {
      chrome.debugger.onEvent.removeListener(handler);
    } catch {
      /* already removed */
    }
  };
}
