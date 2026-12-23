/**
 * Host-side sandbox driver.
 *
 * Lives in the offscreen document alongside the agent loop. Owns the
 * `sandbox.html` iframe lifecycle and the postMessage bridge that lets the
 * sandboxed code call extension tools through `executeTool`.
 *
 * Trust boundary: the sandbox page runs in a unique origin (manifest `sandbox`
 * page) with no chrome.* access. It reaches the browser only through
 * `call(tool, args)` postMessages that the host is free to refuse. The host
 * routes every call through the same ToolContext the agent loop uses, so the
 * same approval, site-policy, and repeat-detection guards apply.
 *
 * One sandbox iframe is reused across runs. Each `runCode` call allocates a
 * fresh run id; the runner signals completion with a `result` or `error`
 * message that resolves the pending Promise.
 */

import { executeTool, groupOf, resolveToolTarget, TOOL_BY_NAME } from "../../tools/registry";
import { capabilityRefusal } from "../../tools/capabilities";
import type { ToolContext } from "../../tools/defs";
import type { ToolOutcome } from "../../shared/types";
import { requiresApproval } from "../policy";
import { getPolicyForHost, resolveTargetHost } from "../sitePolicy";
import { hostOf } from "../../lib/url";
import { checkExfiltration, PAGE_READ_TOOLS, tagPageText } from "../provenance";

/**
 * Host-side cap. The runner imposes its own 20s cap internally; this is the
 * outer bound so a wedged runner (postMessage lost, frame dead) cannot hang
 * the agent loop indefinitely. 60s comfortably covers several sequential
 * tool calls.
 */
const SANDBOX_TIMEOUT_MS = 60_000;

export type SandboxRunResult = { ok: boolean; data?: unknown; error?: string; logs?: string[] };

/** A message the runner can post to the host. */
type InboundMessage =
  | { source: "omnibrowse-sandbox"; type: "call"; id: string; tool: string; args: unknown }
  | { source: "omnibrowse-sandbox"; type: "result"; runId: string | null; data?: unknown; logs?: string[] }
  | { source: "omnibrowse-sandbox"; type: "error"; runId: string | null; error: string; logs?: string[] };

export class SandboxDriver {
  private iframe: HTMLIFrameElement | null = null;
  private activeRunId: string | null = null;
  private toolContext: ToolContext | null = null;
  private timeoutId: number | undefined;
  private settleCallback: ((r: SandboxRunResult) => void) | null = null;

  private readonly onMessage = (event: MessageEvent) => {
    void this.handleMessage(event);
  };

  /**
   * Bind a ToolContext to this driver. Called once at the start of each
   * agent run (or task) so the sandbox's `call` requests flow through the
   * same approval and policy gates as the loop itself.
   */
  bindContext(ctx: ToolContext): void {
    this.toolContext = ctx;
  }

  /**
   * Execute JavaScript in the sandbox. The code receives:
   *   - `params`  — the values object passed in
   *   - `call(tool, args)` — a proxied tool-call helper. It resolves with the
   *     tool's full outcome ({ ok, summary, content, data, error }), so read
   *     page text via `call("page_text")` -> `.content`, not the page DOM.
   *     The sandbox has no access to the viewed page: it is an isolated blank
   *     origin with no chrome.* and no shared DOM.
   *   - `console`  — captured console
   *   - `sleep(ms)` — capped timer
   *
   * Returns when the runner signals completion, or after SANDBOX_TIMEOUT_MS.
   */
  async runCode(
    code: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = SANDBOX_TIMEOUT_MS
  ): Promise<SandboxRunResult> {
    if (this.activeRunId !== null) {
      return {
        ok: false,
        error: "A sandbox run is already in progress. Wait for it to finish before starting another."
      };
    }

    // Reserve the slot before awaiting so two callers cannot both get through.
    const runId = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.activeRunId = runId;

    const loaded = await this.ensureIframe();
    if (!loaded || !this.iframe?.contentWindow) {
      this.activeRunId = null;
      return {
        ok: false,
        error: "The sandbox page did not load. It may be blocked by the extension's sandbox configuration — check that sandbox.html is in the manifest's sandbox.pages."
      };
    }

    window.addEventListener("message", this.onMessage);

    this.iframe.contentWindow.postMessage(
      {
        source: "omnibrowse-host",
        type: "run",
        id: runId,
        code,
        params,
        timeoutMs
      },
      "*"
    );

    return new Promise<SandboxRunResult>((resolve) => {
      this.settleCallback = (result) => {
        this.settleCallback = null;
        if (typeof this.timeoutId === "number") {
          window.clearTimeout(this.timeoutId);
          this.timeoutId = undefined;
        }
        this.activeRunId = null;
        window.removeEventListener("message", this.onMessage);
        resolve(result);
      };

      this.timeoutId = window.setTimeout(() => {
        if (this.settleCallback) this.settleCallback({
          ok: false,
          error: `Sandbox timed out after ${Math.round(timeoutMs / 100) / 10}s.`
        });
      }, timeoutMs);
    });
  }

  /**
   * Route a sandbox tool call through the same executeTool the agent loop
   * uses. The sandbox code never sees approval cards — tools that require
   * approval will be refused here (no one is watching the sandbox), which is
   * the correct behaviour for untrusted skill code.
   */
  private async handleMessage(event: MessageEvent): Promise<void> {
    const data = event.data as InboundMessage | undefined;
    if (!data || typeof data !== "object") return;
    if (data.source !== "omnibrowse-sandbox") return;
    if (event.source !== this.iframe?.contentWindow) return;

    switch (data.type) {
      case "call": {
        if (!this.toolContext) {
          this.replyToSandbox(data.id, {
            ok: false,
            summary: "no context",
            error: "The agent has no active context. The sandbox was called outside a run."
          });
          break;
        }
        const refusal = await this.checkCall(data.tool, (data.args ?? {}) as Record<string, unknown>);
        if (refusal) {
          this.replyToSandbox(data.id, { ok: false, summary: "refused", error: refusal, content: refusal });
          break;
        }
        const args = (data.args ?? {}) as Record<string, unknown>;
        const outcome = await executeTool(data.tool, args, this.toolContext);
        if (outcome.ok && PAGE_READ_TOOLS.has(data.tool)) {
          try {
            const host = await resolveTargetHost(data.tool, args, this.toolContext, "");
            tagPageText(this.toolContext.run.id, outcome.content ?? "", host || hostOf(String((await this.toolContext.rpc<{ url?: string }>("page.info", {}))?.url ?? "")));
          } catch {
            /* provenance tagging is best-effort */
          }
        }
        this.replyToSandbox(data.id, outcome);
        break;
      }
      case "result": {
        if (data.runId !== this.activeRunId) break;
        if (this.settleCallback) this.settleCallback({ ok: true, data: data.data, logs: data.logs });
        break;
      }
      case "error": {
        if (data.runId !== this.activeRunId) break;
        if (this.settleCallback) this.settleCallback({ ok: false, error: data.error ?? "Sandbox run failed.", logs: data.logs });
        break;
      }
    }
  }

  /**
   * The sandbox is untrusted code, so a tool call from it gets the same gates
   * the agent loop applies — and the ones that need a human are refused,
   * because nobody is watching a sandbox run.
   */
  private async checkCall(tool: string, args: Record<string, unknown>): Promise<string | null> {
    const ctx = this.toolContext;
    if (!ctx) return "The agent has no active context.";

    const definition = TOOL_BY_NAME.get(tool);
    if (!definition) return `Unknown tool "${tool}".`;

    const capability = capabilityRefusal(resolveToolTarget(tool, args).target, ctx.settings);
    if (capability) return capability;

    const group = groupOf(definition);
    if (!ctx.toolbox.mounted().includes(group)) {
      return `"${tool}" belongs to the "${group}" group, which the sandbox cannot use. Ask the agent to run that step itself.`;
    }

    const gate = requiresApproval(tool, ctx.settings, { unattended: true }, args);
    if (gate.required) {
      return `"${tool}" needs approval (${gate.reason}) and the sandbox cannot ask for it. Ask the agent to run this step directly.`;
    }

    let host = "";
    try {
      host = await resolveTargetHost(tool, args, ctx, "");
      if (!host) {
        const info = await ctx.rpc<{ url?: string }>("page.info", {});
        host = hostOf(String(info?.url ?? ""));
      }
    } catch {
      host = "";
    }

    if (host) {
      const policy = await getPolicyForHost(host);
      if (policy === "block") return `Site policy blocks automation on ${host}.`;
      if (policy === "ask") return `Site policy requires approval for ${host}, and the sandbox cannot ask for it.`;
    }

    const provenance = checkExfiltration(ctx.run.id, tool, args, host);
    if (provenance) {
      return `Blocked by the provenance guard: page text from ${provenance.sourceHost} would be sent to ${provenance.targetHost}. The sandbox cannot move page-derived text off its origin.`;
    }

    return null;
  }

  private replyToSandbox(callId: string, outcome: ToolOutcome): void {
    if (!this.iframe?.contentWindow) return;
    this.iframe.contentWindow.postMessage(
      {
        source: "omnibrowse-host",
        type: "reply",
        id: callId,
        ok: outcome.ok,
        // Forward the whole outcome, not just its `data` field. Readable
        // payloads live in `content` (e.g. page_text's text, page_eval's
        // result, page_find's rendered matches); sending only `data` would
        // hand skill code back `{characters, truncated}` and throw the text
        // away, so a skill could never read the page. Skill code should
        // inspect `result.content` / `result.data`.
        data: outcome,
        error: outcome.ok ? undefined : outcome.error ?? outcome.summary
      },
      "*"
    );
  }

  /** Returns true when the runner page actually loaded. */
  private async ensureIframe(): Promise<boolean> {
    if (this.iframe?.contentWindow) return true;

    const frame = document.createElement("iframe");
    frame.src = "sandbox.html";
    frame.style.display = "none";
    document.body.appendChild(frame);
    this.iframe = frame;

    // Wait for the runner to load before sending a run message, otherwise the
    // first postMessage is dropped and the run hangs until the timeout.
    const loaded = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      frame.addEventListener("load", () => done(true), { once: true });
      // Safety: if the frame fails to load, do not block forever.
      window.setTimeout(() => done(false), 3_000);
    });

    if (!loaded) {
      frame.remove();
      this.iframe = null;
      return false;
    }
    return true;
  }

  /** Tear down the iframe. Call when the host is being destroyed. */
  destroy(): void {
    window.removeEventListener("message", this.onMessage);
    if (typeof this.timeoutId === "number") window.clearTimeout(this.timeoutId);
    this.timeoutId = undefined;
    this.settleCallback = null;
    this.activeRunId = null;
    if (this.iframe) {
      this.iframe.remove();
      this.iframe = null;
    }
    this.toolContext = null;
  }
}

export const sandboxDriver = new SandboxDriver();
