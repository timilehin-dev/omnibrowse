#!/usr/bin/env node
/**
 * Live Chrome smoke/eval: builds the extension, loads it into a throwaway
 * Chromium profile and drives it over the DevTools (CDP) WebSocket. It checks
 * the MV3 service worker, the content-script bridge on a local page and the
 * side-panel DOM, then exits non-zero if any check fails.
 *
 * Uses only Node built-ins (WebSocket, fetch, child_process, fs). Opt-in: it is
 * not part of `verify` because it needs a Chromium binary.
 *
 * Usage:
 *   node scripts/live-eval.mjs [--headed] [--keep] [--json] [--no-build]
 *                              [--chromium <path>] [--timeout <ms>]
 *
 * Exit codes: 0 all checks passed; 1 a check failed or the run errored;
 * 2 usage error or a missing prerequisite (no Chromium, no dist/ without
 * --no-build). See docs/LIVE-EVAL.md.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  process.env.CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable"
].filter(Boolean);

const options = {
  headed: false,
  keep: false,
  json: false,
  build: true,
  chromium: null,
  timeout: 15_000
};

function usage(stream = process.stdout) {
  stream.write(
    [
      "usage: node scripts/live-eval.mjs [--headed] [--keep] [--json] [--no-build]",
      "                                   [--chromium <path>] [--timeout <ms>]",
      "",
      "  --headed          run a visible browser (needs a display; default headless)",
      "  --keep            keep the Chromium profile and log for inspection",
      "  --json            print only the machine-readable report on stdout",
      "  --no-build        use the existing dist/ instead of rebuilding it",
      "  --chromium <path> Chromium/Chrome binary (or CHROMIUM_PATH)",
      "  --timeout <ms>    per-check wait budget (default 15000)"
    ].join("\n") + "\n"
  );
}

const checks = [];
let child = null;
let profileDir = null;
let chromiumLogPath = null;
let server = null;
let client = null;
let cleanedUp = false;

function log(message = "") {
  (options.json ? process.stderr : process.stdout).write(`${message}\n`);
}

function fail(message, code = 2) {
  log(`live-eval: ${message}`);
  process.exit(code);
}

function parseOptions(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    }
    if (arg === "--headed") {
      options.headed = true;
      continue;
    }
    if (arg === "--keep") {
      options.keep = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--no-build") {
      options.build = false;
      continue;
    }
    if (arg === "--chromium" || arg.startsWith("--chromium=")) {
      const value = arg === "--chromium" ? argv[++index] : arg.slice("--chromium=".length);
      if (!value || value.startsWith("--")) fail("--chromium needs a path");
      options.chromium = value;
      continue;
    }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const value = arg === "--timeout" ? argv[++index] : arg.slice("--timeout=".length);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) fail("--timeout needs a positive number of milliseconds");
      options.timeout = parsed;
      continue;
    }
    fail(`unknown argument ${arg}`);
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function findChromium() {
  const explicit = options.chromium ?? CHROMIUM_CANDIDATES[0];
  if (explicit) {
    if (!existsSync(explicit)) fail(`Chromium binary not found at ${explicit}`);
    return resolve(explicit);
  }
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  fail(
    "Chromium not found. Install it or set CHROMIUM_PATH/--chromium. " +
      "Live checks were skipped; nothing else was run."
  );
}

function chromiumVersion(binary) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) return "unknown";
  return (result.stdout || result.stderr).trim().split("\n")[0] || "unknown";
}

function buildExtension() {
  const manifestPath = join(DIST, "manifest.json");
  if (!options.build) {
    if (!existsSync(manifestPath)) fail("dist/manifest.json is missing; run without --no-build or run npm run build");
    return { rebuilt: false };
  }
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/build.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000
  });
  if (result.status !== 0) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(`build failed\n${detail}`);
  }
  if (!existsSync(manifestPath)) throw new Error("build finished but dist/manifest.json is missing");
  return { rebuilt: true };
}

class CdpClient {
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

  static connect(url) {
    return new Promise((resolveConnect, rejectConnect) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        socket.close();
        rejectConnect(new Error(`timed out opening ${url}`));
      }, 10_000);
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

  waitForEvent(method, predicate = () => true, timeout = options.timeout) {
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

async function waitFor(label, probe, timeout = options.timeout, interval = 100) {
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

async function evaluate(sessionId, expression, { awaitPromise = false, contextId } = {}) {
  const params = { expression, awaitPromise, returnByValue: true, userGesture: true };
  if (contextId) params.contextId = contextId;
  const result = await client.send("Runtime.evaluate", params, sessionId);
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(description ?? "evaluation failed");
  }
  return result.result?.value;
}

async function attach(targetId) {
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
  await client.send("Runtime.enable", {}, sessionId);
  return sessionId;
}

async function openTarget(url) {
  const { targetId } = await client.send("Target.createTarget", { url });
  return { targetId, sessionId: await attach(targetId) };
}

function readDevToolsActivePort(directory) {
  const file = join(directory, "DevToolsActivePort");
  return waitFor("DevToolsActivePort", () => {
    if (!existsSync(file)) return null;
    const lines = readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
    return lines[0] ? { port: Number(lines[0]), path: lines[1] } : null;
  });
}

function startChromium(binary) {
  const args = [
    ...(options.headed ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    `--user-data-dir=${profileDir}`,
    `--load-extension=${DIST}`,
    `--disable-extensions-except=${DIST}`,
    "--remote-debugging-port=0",
    "about:blank"
  ];
  const logPath = join(profileDir, "chromium.log");
  chromiumLogPath = logPath;
  const logFd = openSync(logPath, "a");
  child = spawn(binary, args, { cwd: ROOT, stdio: ["ignore", logFd, logFd] });
  closeSync(logFd);
  child.on("error", (error) => log(`live-eval: chromium process error: ${error.message}`));
  return logPath;
}

async function stopChromium() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  child.kill("SIGTERM");
  const stopped = await Promise.race([exited.then(() => true), sleep(3_000).then(() => false)]);
  if (!stopped) {
    child.kill("SIGKILL");
    await Promise.race([exited, sleep(2_000)]);
  }
}

function tailLog(logPath, lines = 20) {
  if (!logPath || !existsSync(logPath)) return "";
  const text = readFileSync(logPath, "utf8").trimEnd().split("\n");
  const useful = text.filter((line) => !/dbus|ERROR:ui\/gl|ERROR:components\/viz|ERROR:gpu/.test(line));
  return useful.slice(-lines).join("\n");
}

function record(name, status, ms, detail, error) {
  const entry = { name, status, ms };
  if (detail !== undefined) entry.detail = detail;
  if (error !== undefined) entry.error = error;
  checks.push(entry);
  const mark = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "SKIP";
  const extra = status === "fail" ? ` — ${error}` : detail ? ` — ${detail}` : "";
  log(`${mark}  ${name} (${ms}ms)${extra}`);
}

async function check(name, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    record(name, "pass", Date.now() - startedAt, typeof detail === "string" ? detail : undefined);
    return { ok: true, value: detail };
  } catch (error) {
    record(name, "fail", Date.now() - startedAt, undefined, error instanceof Error ? error.message : String(error));
    return { ok: false, error };
  }
}

function skip(name, reason) {
  record(name, "skip", 0, reason);
}

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  client?.close();
  if (server) {
    server.closeAllConnections?.();
    server.close();
  }
  if (profileDir && !options.keep) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

async function main() {
  const startedAt = Date.now();
  parseOptions(process.argv.slice(2));

  const binary = findChromium();
  const version = chromiumVersion(binary);
  log(`live-eval: ${version} (${binary})`);

  const build = buildExtension();
  const manifest = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8"));
  const panelPath = manifest.side_panel?.default_path ?? "panel.html";
  log(`live-eval: ${manifest.name} ${manifest.version}, panel ${panelPath}`);

  profileDir = mkdtempSync(join(tmpdir(), "omnibrowse-live-"));
  const logPath = startChromium(binary);
  let browserVersion = null;
  let extensionId = null;
  let pagePort = null;

  try {
    const devtools = await Promise.race([
      readDevToolsActivePort(profileDir),
      new Promise((_, reject) => {
        child.once("exit", (code, signal) =>
          reject(new Error(`Chromium exited before DevTools was ready (code ${code}${signal ? `, ${signal}` : ""})`))
        );
      })
    ]);
    const versionInfo = await waitFor("DevTools /json/version", async () => {
      const response = await fetch(`http://127.0.0.1:${devtools.port}/json/version`);
      if (!response.ok) return null;
      return response.json();
    });
    browserVersion = versionInfo.Browser ?? "unknown";
    const webSocketUrl = versionInfo.webSocketDebuggerUrl ?? `ws://127.0.0.1:${devtools.port}${devtools.path}`;
    client = await CdpClient.connect(webSocketUrl);
    log(`live-eval: CDP ${browserVersion} on port ${devtools.port}`);

    await check("devtools endpoint", () => `${browserVersion} on port ${devtools.port}`);

    const manifestCheck = await check("extension manifest", () => {
      if (manifest.manifest_version !== 3) throw new Error(`expected manifest v3, got ${manifest.manifest_version}`);
      if (!manifest.background?.service_worker) throw new Error("manifest has no background service worker");
      if (!manifest.side_panel?.default_path) throw new Error("manifest has no side_panel.default_path");
      return `${manifest.name} ${manifest.version}, ${manifest.background.service_worker}`;
    });
    if (!manifestCheck.ok) throw new Error("cannot continue without a valid manifest");

    const worker = await check("extension service worker target", async () => {
      const target = await waitFor("extension service worker target", async () => {
        const { targetInfos } = await client.send("Target.getTargets");
        return targetInfos.find((info) => info.type === "service_worker" && info.url.startsWith("chrome-extension://")) ?? null;
      });
      extensionId = new URL(target.url).hostname;
      if (!/^[a-p]{32}$/.test(extensionId)) throw new Error(`unexpected extension id ${extensionId}`);
      return `${extensionId} (${target.url.split("/").pop()})`;
    });

    if (!worker.ok || !extensionId) {
      skip("service worker runtime", "no service worker target");
      skip("content bridge (isolated world)", "no extension id");
      skip("content bridge ping", "no extension id");
      skip("content bridge snapshot", "no extension id");
      skip("side panel DOM", "no extension id");
      throw new Error("the extension service worker was not reachable");
    }

    await check("service worker runtime", async () => {
      const target = (await client.send("Target.getTargets")).targetInfos.find(
        (info) => info.type === "service_worker" && info.url.startsWith(`chrome-extension://${extensionId}/`)
      );
      if (!target) throw new Error("service worker target disappeared");
      const sessionId = await attach(target.targetId);
      const context = await client
        .waitForEvent("Runtime.executionContextCreated", (message) => message.sessionId === sessionId)
        .catch(() => null);
      const raw = await waitFor("service worker runtime", () =>
        evaluate(
          sessionId,
          `JSON.stringify({
            id: chrome.runtime.id,
            name: chrome.runtime.getManifest().name,
            version: chrome.runtime.getManifest().version,
            scope: self.location.href
          })`,
          { contextId: context?.params.context.id }
        )
      );
      const info = JSON.parse(raw);
      if (info.id !== extensionId) throw new Error(`runtime id ${info.id} does not match target id ${extensionId}`);
      if (info.version !== manifest.version) throw new Error(`runtime version ${info.version} != manifest ${manifest.version}`);
      return `${info.name} ${info.version}`;
    });

    const page = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(
        "<!doctype html><html><head><title>OmniBrowse Live Eval</title></head>" +
          "<body><main><h1>Live Eval</h1><p>Content-script bridge smoke page.</p></main></body></html>"
      );
    });
    await new Promise((resolveListen, rejectListen) => {
      page.once("error", rejectListen);
      page.listen(0, "127.0.0.1", resolveListen);
    });
    server = page;
    pagePort = page.address().port;
    const pageUrl = `http://127.0.0.1:${pagePort}/`;
    log(`live-eval: local page ${pageUrl}`);

    let pageTargetId = null;
    let pageSkipReason = "local page target failed";
    const opened = await check("local page target", async () => {
      const target = await openTarget(pageUrl);
      const title = await waitFor("document load", async () => {
        const state = JSON.parse(
          await evaluate(
            target.sessionId,
            "JSON.stringify({ ready: document.readyState, title: document.title, url: location.href })"
          )
        );
        return state.ready === "complete" ? state : null;
      });
      if (title.title !== "OmniBrowse Live Eval") throw new Error(`unexpected page title ${title.title}`);
      pageTargetId = target.targetId;
      return `${title.title} at ${title.url}`;
    });
    if (!opened.ok) pageSkipReason = "local page did not open";

    let panelSession = null;
    const panelCheck = await check("side panel DOM", async () => {
      panelSession = (await openTarget(`chrome-extension://${extensionId}/${panelPath}`)).sessionId;
      const state = await waitFor("panel DOM", async () => {
        const raw = await evaluate(
          panelSession,
          `JSON.stringify({
            url: location.href,
            title: document.title,
            app: !!document.querySelector(".app"),
            nameplate: !!document.querySelector(".nameplate"),
            viewSelect: !!document.querySelector(".view-select"),
            views: document.querySelectorAll(".view-select option").length,
            fatal: document.getElementById("omnibrowse-fatal")?.textContent ?? null,
            text: (document.body.innerText || "").slice(0, 120)
          })`
        );
        const value = JSON.parse(raw);
        if (value.fatal) throw new Error(`panel fatal error: ${value.fatal.slice(0, 400)}`);
        return value.app ? value : null;
      });
      if (!state.nameplate) throw new Error("panel nameplate did not render");
      if (!state.viewSelect) throw new Error("panel view selector did not render");
      if (state.views < 7) throw new Error(`panel rendered ${state.views} views, expected at least 7`);
      if (!state.text.includes("OmniBrowse")) throw new Error("panel body does not mention OmniBrowse");
      return `${state.views} views, ${state.url}`;
    });
    if (!panelCheck.ok) panelSession = null;

    if (pageTargetId) {
      await check("content bridge (isolated world)", async () => {
        const sessionId = await attach(pageTargetId);
        const context = await client.waitForEvent(
          "Runtime.executionContextCreated",
          (message) => {
            const contextInfo = message.params.context;
            return (
              message.sessionId === sessionId &&
              contextInfo.origin === `chrome-extension://${extensionId}` &&
              contextInfo.auxData?.type === "isolated"
            );
          }
        );
        const raw = await evaluate(
          sessionId,
          "JSON.stringify({ bridge: window.__OMNIBROWSE_BRIDGE__ === true, watcher: window.__OMNIBROWSE_WATCHER__ === true })",
          { contextId: context.params.context.id }
        );
        const flags = JSON.parse(raw);
        if (!flags.bridge) throw new Error("window.__OMNIBROWSE_BRIDGE__ is not set in the extension world");
        if (!flags.watcher) throw new Error("window.__OMNIBROWSE_WATCHER__ is not set in the extension world");
        return `bridge + watcher flags set (context ${context.params.context.id})`;
      });
    } else {
      skip("content bridge (isolated world)", pageSkipReason);
    }

    // The panel talks to the content script through chrome.tabs.sendMessage,
    // which is the same path the product uses and also proves the bridge
    // responds (the flags above only prove the script evaluated).
    if (pageTargetId && panelSession) {
      const ping = `(async () => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((item) => item.url && item.url.startsWith("http://127.0.0.1:${pagePort}/"));
        if (!tab) return JSON.stringify({ error: "test tab not found", tabs: tabs.map((item) => item.url) });
        try {
          const response = await chrome.tabs.sendMessage(tab.id, {
            __omnibrowse_bridge_v1: true,
            op: "ping",
            payload: {}
          });
          return JSON.stringify({ tabId: tab.id, response });
        } catch (error) {
          return JSON.stringify({ tabId: tab.id, error: String(error) });
        }
      })()`;

      await check("content bridge ping", async () => {
        const raw = await evaluate(panelSession, ping, { awaitPromise: true });
        const result = JSON.parse(raw);
        if (result.error) throw new Error(result.error);
        if (!result.response?.ok) throw new Error(result.response?.error ?? "bridge did not answer");
        if (result.response.data?.alive !== true) throw new Error("bridge ping did not report alive");
        if (!String(result.response.data?.url ?? "").startsWith(pageUrl.replace(/\/$/, ""))) {
          throw new Error(`bridge answered for ${result.response.data?.url}`);
        }
        return `alive on tab ${result.tabId}: ${result.response.data.title}`;
      });

      await check("content bridge snapshot", async () => {
        const raw = await evaluate(
          panelSession,
          `(async () => {
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find((item) => item.url && item.url.startsWith("http://127.0.0.1:${pagePort}/"));
            if (!tab) return JSON.stringify({ error: "test tab not found" });
            try {
              const response = await chrome.tabs.sendMessage(tab.id, {
                __omnibrowse_bridge_v1: true,
                op: "snapshot",
                payload: { mode: "full" }
              });
              return JSON.stringify({ response });
            } catch (error) {
              return JSON.stringify({ error: String(error) });
            }
          })()`,
          { awaitPromise: true }
        );
        const result = JSON.parse(raw);
        if (result.error) throw new Error(result.error);
        if (!result.response?.ok) throw new Error(result.response?.error ?? "bridge did not answer");
        const nodes = result.response.data?.nodes;
        if (!Array.isArray(nodes) || nodes.length === 0) throw new Error("snapshot returned no nodes");
        const text = nodes.map((node) => node.name ?? "").join(" ");
        if (!text.includes("Live Eval")) throw new Error("snapshot does not include the page heading");
        return `${nodes.length} nodes, includes "Live Eval"`;
      });
    } else {
      const reason = pageTargetId ? "side panel did not open" : pageSkipReason;
      skip("content bridge ping", reason);
      skip("content bridge snapshot", reason);
    }

    const failures = checks.filter((entry) => entry.status === "fail").length;
    const passed = checks.filter((entry) => entry.status === "pass").length;
    const skipped = checks.filter((entry) => entry.status === "skip").length;
    log(`\nlive-eval: ${passed} passed, ${failures} failed, ${skipped} skipped`);
    if (options.keep) {
      log(`live-eval: kept profile ${profileDir}`);
      log(`live-eval: chromium log ${logPath}`);
    } else {
      log("live-eval: artifacts removed (use --keep to inspect the profile)");
    }

    const report = {
      ok: failures === 0,
      chromium: { path: binary, version },
      extension: { id: extensionId, name: manifest.name, version: manifest.version },
      panel: panelPath,
      build,
      checks,
      durationMs: Date.now() - startedAt,
      artifacts: options.keep ? { profileDir, log: logPath } : null
    };
    if (options.keep) {
      mkdirSync(join(ROOT, ".tmp"), { recursive: true });
      const reportPath = join(ROOT, ".tmp", `live-eval-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      report.artifacts.report = reportPath;
      log(`live-eval: report ${reportPath}`);
    }
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

    if (failures > 0) {
      const tail = tailLog(logPath);
      if (tail) log(`\nchromium log (tail):\n${tail}`);
      process.exitCode = 1;
    }
  } finally {
    await stopChromium();
    cleanup();
    if (options.keep && profileDir) log(`live-eval: profile retained at ${profileDir}`);
  }
}

process.once("SIGINT", () => {
  process.stderr.write("\nlive-eval: interrupted\n");
  void stopChromium().finally(() => {
    cleanup();
    process.exit(130);
  });
});
process.once("SIGTERM", () => {
  void stopChromium().finally(() => {
    cleanup();
    process.exit(143);
  });
});

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  log(`live-eval: ${message}`);
  const tail = tailLog(chromiumLogPath);
  if (tail) log(`\nchromium log (tail):\n${tail}`);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message, checks }, null, 2)}\n`);
  }
  process.exitCode = 1;
}
