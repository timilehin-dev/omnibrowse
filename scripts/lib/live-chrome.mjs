/**
 * Shared helpers for the live Chromium harnesses (`live-eval.mjs` and
 * `live-task-eval.mjs`).
 *
 * Everything here is Node built-ins only: a minimal DevTools (CDP) client, the
 * Chromium launcher that loads `dist/` as an unpacked extension, and the small
 * polling/HTTP utilities both scripts need. Kept free of script-specific
 * options so the two harnesses stay readable.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  process.env.CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable"
].filter(Boolean);

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Resolve the browser binary, or throw a message naming the env vars to set. */
export function findChromium(explicit) {
  const candidates = [explicit, ...DEFAULT_CHROMIUM_CANDIDATES].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  const error = new Error(
    `Chromium not found. Install it or set CHROMIUM_PATH/--chromium. Looked at: ${candidates.join(", ")}`
  );
  error.prerequisite = true;
  throw error;
}

export function chromiumVersion(binary) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) return "unknown";
  return (result.stdout || result.stderr).trim().split("\n")[0] || "unknown";
}

/**
 * Build `dist/`. Returns `{ rebuilt }`. Throws with the build output when
 * esbuild fails, so the caller reports a real error instead of a timeout.
 */
export function buildExtension({ root, dist, build = true }) {
  const manifestPath = join(dist, "manifest.json");
  if (!build) {
    if (!existsSync(manifestPath)) {
      const error = new Error("dist/manifest.json is missing; run without --no-build or run npm run build");
      error.prerequisite = true;
      throw error;
    }
    return { rebuilt: false };
  }
  const result = spawnSync(process.execPath, [join(root, "scripts/build.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000
  });
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(`build failed\n${detail}`);
  }
  if (!existsSync(manifestPath)) throw new Error("build finished but dist/manifest.json is missing");
  return { rebuilt: true };
}

export class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.waiters = [];
    socket.onmessage = (event) => this.onMessage(event.data);
    socket.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error("CDP socket closed"));
      this.pending.clear();
    };
  }

  static connect(url, timeout = 10_000) {
    return new Promise((resolveConnect, rejectConnect) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        rejectConnect(new Error(`timed out opening ${url}`));
      }, timeout);
      socket.onopen = () => {
        clearTimeout(timer);
        resolveConnect(new CdpClient(socket));
      };
      socket.onerror = () => {
        clearTimeout(timer);
        rejectConnect(new Error(`could not open ${url}`));
      };
    });
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const { resolve: resolveCall, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message ?? "CDP error"} (${message.error.code})`));
      else resolveCall(message.result);
      return;
    }
    if (message.method) {
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (waiter.method !== message.method || !waiter.predicate(message)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolveCall, reject) => {
      this.pending.set(id, { resolve: resolveCall, reject });
      this.socket.send(JSON.stringify(payload));
    });
  }

  waitForEvent(method, predicate = () => true, timeout = 15_000) {
    const existing = this.messages.find((message) => message.method === method && predicate(message));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolveEvent, reject) => {
      const waiter = { method, predicate, resolve: resolveEvent };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
  }
}

/** Poll `probe` until it returns a truthy value, then return it. */
export async function waitFor(label, probe, timeout = 15_000, interval = 100) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : "";
  throw new Error(`${label} timed out after ${timeout}ms${suffix}`);
}

/** `Runtime.evaluate` in one session, returning the value or throwing. */
export async function evaluate(client, sessionId, expression, { awaitPromise = false, contextId } = {}) {
  const params = { expression, awaitPromise, returnByValue: true, userGesture: true };
  if (contextId) params.contextId = contextId;
  const result = await client.send("Runtime.evaluate", params, sessionId);
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(description ?? "evaluation failed");
  }
  return result.result?.value;
}

/** Evaluate an expression that returns JSON text and parse it. */
export async function evaluateJson(client, sessionId, expression, options) {
  const raw = await evaluate(client, sessionId, expression, options);
  return JSON.parse(raw);
}

export async function attach(client, targetId) {
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Runtime.enable", {}, sessionId);
  return sessionId;
}

export async function openTarget(client, url) {
  const { targetId } = await client.send("Target.createTarget", { url });
  return { targetId, sessionId: await attach(client, targetId) };
}

/** Bring a tab to the front so `chrome.tabs.query({active:true})` finds it. */
export async function activateTarget(client, targetId) {
  await client.send("Target.activateTarget", { targetId });
}

export function readDevToolsActivePort(profileDir, timeout = 15_000) {
  const file = join(profileDir, "DevToolsActivePort");
  return waitFor(
    "DevToolsActivePort",
    () => {
      if (!existsSync(file)) return null;
      const lines = readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return lines[0] ? { port: Number(lines[0]), path: lines[1] } : null;
    },
    timeout
  );
}

/**
 * Launch Chromium with the unpacked extension from `dist/`. Returns the child
 * process and log path; the caller owns shutdown via `stopChromium`.
 */
export function startChromium({ binary, profileDir, dist, headed = false, cwd, extraArgs = [], onLog = () => {} }) {
  const args = [
    ...(headed ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    `--user-data-dir=${profileDir}`,
    `--load-extension=${dist}`,
    `--disable-extensions-except=${dist}`,
    "--remote-debugging-port=0",
    ...extraArgs,
    "about:blank"
  ];
  const logPath = join(profileDir, "chromium.log");
  const logFd = openSync(logPath, "a");
  const child = spawn(binary, args, { cwd, stdio: ["ignore", logFd, logFd] });
  closeSync(logFd);
  child.on("error", (error) => onLog(`chromium process error: ${error.message}`));
  return { child, logPath };
}

export async function stopChromium(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  const stopped = await Promise.race([exited.then(() => true), sleep(3_000).then(() => false)]);
  if (!stopped) {
    child.kill("SIGKILL");
    await Promise.race([exited, sleep(2_000)]);
  }
}

/** Last useful lines of the browser log, with GPU/dbus noise filtered out. */
export function tailLog(logPath, lines = 20) {
  if (!logPath || !existsSync(logPath)) return "";
  const text = readFileSync(logPath, "utf8").trimEnd().split("\n");
  const useful = text.filter((line) => !/dbus|ERROR:ui\/gl|ERROR:components\/viz|ERROR:gpu/.test(line));
  return useful.slice(-lines).join("\n");
}

/**
 * Wait for the extension's MV3 service worker target. The worker can be asleep
 * on a fresh profile, so this re-queries instead of failing on an empty list.
 */
export function waitForServiceWorker(client, timeout = 15_000) {
  return waitFor(
    "extension service worker target",
    async () => {
      const { targetInfos } = await client.send("Target.getTargets");
      const target = targetInfos.find(
        (info) => info.type === "service_worker" && info.url.startsWith("chrome-extension://")
      );
      if (!target) return null;
      return { targetId: target.targetId, url: target.url, extensionId: new URL(target.url).hostname };
    },
    timeout
  );
}
