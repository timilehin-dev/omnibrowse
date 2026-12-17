/**
 * Sandboxed skill-code runner. Runs in a unique origin with no chrome.* access.
 * It talks to its parent frame over postMessage and may only call tools the
 * parent explicitly proxies.
 *
 * Trust boundary: this page is the only place in OmniBrowse where dynamic code
 * execution is allowed (the extension pages forbid eval/new Function). It can
 * reach the browser only through the `call()` helper, which is a postMessage
 * round trip that the host is free to refuse.
 */
type CallMessage = { source: "omnibrowse-sandbox"; type: "call"; id: string; tool: string; args: unknown };
type ReplyMessage = { source: "omnibrowse-host"; type: "reply"; id: string; ok: boolean; data?: unknown; error?: string };
type RunMessage = {
  source: "omnibrowse-host";
  type: "run";
  id?: string;
  code: string;
  params?: Record<string, unknown>;
  /** The driver's budget; falls back to RUN_TIMEOUT_MS when absent. */
  timeoutMs?: number;
};

const RUN_TIMEOUT_MS = 20_000;
const MAX_LOG_LINES = 100;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const pending = new Map<string, Pending>();
let callSeq = 0;
let busy = false;
let finished = false;
let deadline: number | undefined;
let currentRunId: string | undefined;

function post(message: unknown): void {
  window.parent.postMessage(message, "*");
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Serialise a result, degrading gracefully when it is not structured-cloneable. */
function serialise(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    structuredClone(value);
    return value;
  } catch {
    return clip(safeString(value), 20_000);
  }
}

function finish(message: Record<string, unknown>): void {
  if (finished) return;
  finished = true;
  if (deadline !== undefined) {
    window.clearTimeout(deadline);
    deadline = undefined;
  }
  for (const [, entry] of pending) entry.reject(new Error("Sandbox run ended."));
  pending.clear();
  busy = false;
  try {
    post({ source: "omnibrowse-sandbox", runId: currentRunId ?? null, ...message });
  } catch {
    post({
      source: "omnibrowse-sandbox",
      runId: currentRunId ?? null,
      type: "error",
      error: "The result could not be sent back to the host (it was not serialisable)."
    });
  }
}

function makeConsole(logs: string[]): Record<string, (...args: unknown[]) => void> {
  const record = (level: string) => (...args: unknown[]) => {
    if (logs.length >= MAX_LOG_LINES) return;
    logs.push(`${level}: ${args.map((arg) => clip(safeString(arg), 500)).join(" ")}`);
  };
  return { log: record("log"), info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug") };
}

function makeCall(): (tool: string, args?: unknown) => Promise<unknown> {
  return (tool: string, args?: unknown) => {
    if (finished) return Promise.reject(new Error("The sandbox run has already ended."));
    if (typeof tool !== "string" || !tool.trim()) {
      return Promise.reject(new Error("call(tool, args) needs a tool name."));
    }
    callSeq += 1;
    const id = `c${callSeq}_${Math.random().toString(36).slice(2, 8)}`;
    const message: CallMessage = {
      source: "omnibrowse-sandbox",
      type: "call",
      id,
      tool: tool.trim(),
      args: args ?? {}
    };
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        post(message);
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };
}

function sleep(ms: number): Promise<void> {
  const capped = Math.max(0, Math.min(Number(ms) || 0, 5_000));
  return new Promise((resolve) => window.setTimeout(resolve, capped));
}

async function run(message: RunMessage): Promise<void> {
  const logs: string[] = [];
  const call = makeCall();

  try {
    const factory = new Function(
      "params",
      "call",
      "console",
      "sleep",
      `"use strict";\nreturn (async () => {\n${message.code}\n})();`
    );
    const result = await factory(message.params ?? {}, call, makeConsole(logs), sleep);
    finish({ type: "result", data: serialise(result), logs });
  } catch (error) {
    const message_ = error instanceof Error ? error.message : safeString(error);
    const stack = error instanceof Error && error.stack ? `\n${clip(error.stack, 1200)}` : "";
    finish({ type: "error", error: `${message_}${stack}`, logs });
  }
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  const data = event.data as RunMessage | ReplyMessage | undefined;
  if (!data || typeof data !== "object") return;

  if (data.source === "omnibrowse-host" && data.type === "reply") {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.data);
    else entry.reject(new Error(data.error || "The host refused this tool call."));
    return;
  }

  if (data.source === "omnibrowse-host" && data.type === "run") {
    if (busy) {
      post({
        source: "omnibrowse-sandbox",
        runId: data.id ?? null,
        type: "error",
        error: "A sandbox run is already in progress; wait for it to finish."
      });
      return;
    }
    if (typeof data.code !== "string" || !data.code.trim()) {
      post({ source: "omnibrowse-sandbox", runId: data.id ?? null, type: "error", error: "No code was provided." });
      return;
    }

    busy = true;
    finished = false;
    currentRunId = data.id;
    const budget = Math.min(Math.max(Number(data.timeoutMs) || RUN_TIMEOUT_MS, 1_000), 120_000);
    deadline = window.setTimeout(() => {
      finish({ type: "error", error: `Sandbox timed out after ${budget / 1000}s.` });
    }, budget);

    void run(data);
  }
});

export {};
