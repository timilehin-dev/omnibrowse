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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as liveChrome from "./lib/live-chrome.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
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

const lib = liveChrome;

function findChromium() {
  try {
    return lib.findChromium(options.chromium);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

const chromiumVersion = lib.chromiumVersion;

function buildExtension() {
  return lib.buildExtension({ root: ROOT, dist: DIST, build: options.build });
}

const CdpClient = lib.CdpClient;
const waitFor = lib.waitFor;

function evaluate(sessionId, expression, opts) {
  return lib.evaluate(client, sessionId, expression, opts);
}

function attach(targetId) {
  return lib.attach(client, targetId);
}

function openTarget(url) {
  return lib.openTarget(client, url);
}

function readDevToolsActivePort(directory) {
  return lib.readDevToolsActivePort(directory, options.timeout);
}

function startChromium(binary) {
  const started = lib.startChromium({
    binary,
    profileDir,
    dist: DIST,
    headed: options.headed,
    cwd: ROOT,
    onLog: (message) => log(`live-eval: ${message}`)
  });
  child = started.child;
  chromiumLogPath = started.logPath;
  return started.logPath;
}

async function stopChromium() {
  await lib.stopChromium(child);
}

function tailLog(logPath, lines) {
  return lib.tailLog(logPath, lines);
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
