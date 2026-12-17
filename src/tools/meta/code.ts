import type { ToolDefinition } from "../defs";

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
  {
    name: "execute_code",
    group: "skill",
    description:
      "Run JavaScript in the isolated sandbox to combine several tool calls in one step. Inside, use `call(tool, args)` to call any mounted tool (it resolves with the full outcome: { ok, content, data, error }), `params` for your inputs, `console.log` for output, and `sleep(ms)` to wait. Return a value to get it back. Use it for loops, filters and multi-page pipelines instead of many round trips.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "JavaScript body. Top-level await is allowed. Example: const r = await call('page_text', {}); return r.content.slice(0, 500);"
        },
        params: {
          type: "object",
          description: "Values made available to the code as `params`. Optional."
        }
      },
      required: ["code"]
    },
    handler: async (args, ctx) => {
      if (!ctx.host) {
        return {
          ok: false,
          summary: "no sandbox host",
          content: "execute_code needs the background host, which is not available in this context.",
          error: "no host"
        };
      }

      const code = String(args.code ?? "");
      if (!code.trim()) {
        return { ok: false, summary: "empty code", content: "execute_code needs a non-empty `code` body.", error: "empty code" };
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
      return {
        ok: true,
        summary: "code ran",
        content: `Result:\n${rendered}${logs}`,
        data: { result: data, logs: result.logs ?? [] }
      };
    }
  }
];
