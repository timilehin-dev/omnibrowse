import type { ToolDefinition } from "../defs";
import { tool } from "../defs";
import { toolOk, toolFail } from "../defs";

/**
 * Programmatic tool calling: run a short JavaScript program in the sandboxed
 * runner, where it can call extension tools through `call(tool, args)`.
 *
 * The sandbox has no chrome.* access and no DOM of the viewed page. It reaches
 * the browser only through `call()`, which goes through the same approval and
 * site-policy gates as a direct tool call — and refuses anything that needs a
 * human to approve, because nobody is watching a sandbox run.
 */
export const TOOLS: ToolDefinition[] = [
  tool("skill", "execute_code", "Run JavaScript in the isolated sandbox to combine several tool calls in one step. Inside, use `call(tool, args)` to call any mounted tool (it resolves with the full outcome: { ok, content, data, error }), `params` for your inputs, `console.log` for output, and `sleep(ms)` to wait. Return a value to get it back. Use it for loops, filters and multi-page pipelines instead of many round trips.", "destructive", "never", {
        code: {
          type: "string",
          description:
            "JavaScript body. Top-level await is allowed. Example: const r = await call('page_text', {}); return r.content.slice(0, 500);"
        },
        params: {
          type: "object",
          description: "Values made available to the code as `params`. Optional."
        }
      }, ["code"], async (args, ctx) => {
      if (!ctx.host) {
        return toolFail("no sandbox host", "no host", "execute_code needs the background host, which is not available in this context.");
      }

      const code = String(args.code ?? "");
      if (!code.trim()) {
        return toolFail("empty code", "empty code", "execute_code needs a non-empty `code` body.");
      }

      const params = (args.params ?? {}) as Record<string, unknown>;
      const result = await ctx.host.runCode(code, params);

      if (!result.ok) {
        return {
          ok: false,
          summary: "sandbox error",
          content: `The sandbox failed: ${result.error ?? "unknown error"}${result.logs?.length ? `\nLogs:\n${result.logs.join("\n")}` : ""}`,
          error: result.error ?? "sandbox error",
          data: { logs: result.logs ?? [] }
        };
      }

      const data = result.data;
      let rendered: string;
      if (typeof data === "string") rendered = data;
      else {
        try {
          rendered = JSON.stringify(data, null, 2);
        } catch {
          rendered = String(data);
        }
      }
      if (rendered.length > 6000) rendered = `${rendered.slice(0, 6000)}\n…[truncated]`;

      const logs = result.logs?.length ? `\nLogs:\n${result.logs.join("\n")}` : "";
      return toolOk("code ran", `Result:\n${rendered}${logs}`, { result: data, logs: result.logs ?? [] });
    })
];
