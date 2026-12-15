/**
 * Minimal MCP client over Streamable HTTP (JSON-RPC 2.0 POST).
 *
 * Handles: `initialize` + the `initialized` notification, `tools/list`,
 * `tools/call`, the `Mcp-Session-Id` handshake, and responses that arrive as
 * plain JSON or as an SSE stream.
 */
import type { McpServerConfig } from "../../lib/providers-text";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_CLIENT_INFO = { name: "omnibrowse", version: "0.3.0" };

export type McpToolInfo = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export type McpCallResult = {
  content: string;
  isError: boolean;
  raw: unknown;
};

export type McpFetch = (input: string, init?: RequestInit) => Promise<Response>;

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
};

export function extractSseData(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split(/\n\n+/)) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data && data !== "[DONE]") out.push(data);
    }
  }
  return out;
}

function jsonRpcError(response: JsonRpcResponse): Error | null {
  if (!response.error) return null;
  return new Error(response.error.message ?? `JSON-RPC error ${response.error.code ?? ""}`);
}

export class McpClient {
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    private readonly config: McpServerConfig,
    private readonly fetchImpl: McpFetch = (input, init) => fetch(input, init)
  ) {}

  private async post(body: Record<string, unknown>, expectReply: boolean): Promise<{ response: Response; text: string }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.config.headers
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const response = await this.fetchImpl(this.config.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });

    const session = response.headers.get("Mcp-Session-Id");
    if (session) this.sessionId = session;

    if (!response.ok && response.status !== 202) {
      throw new Error(`MCP server returned HTTP ${response.status}`);
    }

    return { response, text: await response.text() };
  }

  /** One JSON-RPC call; resolves with `result` or throws on a JSON-RPC error. */
  private async rpc(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const { response, text } = await this.post({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }, true);

    const contentType = response.headers.get("content-type") ?? "";
    let payloads: JsonRpcResponse[] = [];

    if (contentType.includes("text/event-stream")) {
      payloads = extractSseData(text)
        .map((data) => {
          try {
            return JSON.parse(data) as JsonRpcResponse;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is JsonRpcResponse => entry !== null);
    } else if (text.trim()) {
      try {
        payloads = [JSON.parse(text) as JsonRpcResponse];
      } catch {
        throw new Error("MCP server returned a non-JSON response.");
      }
    }

    for (const payload of payloads) {
      if (payload.error) throw jsonRpcError(payload);
      if (payload.id === id) return payload.result;
    }
    return undefined;
  }

  private async notify(method: string): Promise<void> {
    await this.post({ jsonrpc: "2.0", method }, false);
  }

  /** initialize + the initialized notification. Safe to call repeatedly. */
  async connect(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO
    });
    await this.notify("notifications/initialized");
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.rpc("tools/list", {})) as { tools?: unknown } | undefined;
    const tools = Array.isArray(result?.tools) ? (result?.tools as unknown[]) : [];
    const out: McpToolInfo[] = [];
    for (const entry of tools) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const name = String(record.name ?? "").trim();
      if (!name) continue;
      out.push({
        name,
        description: String(record.description ?? "").trim(),
        inputSchema: record.inputSchema ?? null
      });
    }
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const result = (await this.rpc("tools/call", { name, arguments: args })) as
      | { content?: unknown; isError?: boolean }
      | undefined;

    const blocks = Array.isArray(result?.content) ? (result?.content as unknown[]) : [];
    const text = blocks
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        const record = block as Record<string, unknown>;
        return record.type === "text" ? String(record.text ?? "") : JSON.stringify(block);
      })
      .filter(Boolean)
      .join("\n");

    return { content: text, isError: result?.isError === true, raw: result };
  }
}
