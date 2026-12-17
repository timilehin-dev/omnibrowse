/**
 * Connects to every configured MCP server, discovers its tools and registers
 * them as first-class tools in the registry. Sync is fire-and-forget from the
 * host: a slow or broken server must never block a run, and its absence simply
 * means its tools are not offered.
 */
import type { ToolDefinition } from "../../tools/defs";
import { registerDynamicTools, clearDynamicTools } from "../../tools/registry";
import type { PropertySchema, ObjectSchema } from "../../tools/schema";
import type { McpServerConfig } from "../../lib/providers-text";
import { sanitizeServerName } from "../../lib/providers-text";
import { McpClient, type McpToolInfo } from "./client";

export type McpSyncResult = {
  registered: number;
  servers: number;
  errors: string[];
};

/** Map an MCP JSON-Schema input to the permissive schema our validator accepts. */
export function mapInputSchema(inputSchema: unknown): ObjectSchema {
  const properties: Record<string, PropertySchema> = {};
  const required: string[] = [];

  if (inputSchema && typeof inputSchema === "object") {
    const schema = inputSchema as { properties?: unknown; required?: unknown };
    if (schema.properties && typeof schema.properties === "object") {
      for (const [name, raw] of Object.entries(schema.properties as Record<string, unknown>)) {
        const record = (raw ?? {}) as Record<string, unknown>;
        const type = String(record.type ?? "string");
        properties[name] = {
          type: (["string", "number", "integer", "boolean", "array", "object"].includes(type) ? type : "string") as PropertySchema["type"],
          description: String(record.description ?? "")
        };
      }
    }
    if (Array.isArray(schema.required)) {
      for (const entry of schema.required) {
        const name = String(entry);
        if (properties[name]) required.push(name);
      }
    }
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: true
  };
}

export function buildMcpTool(
  server: McpServerConfig,
  tool: McpToolInfo,
  client: McpClient
): ToolDefinition {
  const serverName = sanitizeServerName(server.name);
  const toolName = `mcp_${serverName}_${sanitizeServerName(tool.name)}`;
  const description = `[MCP server "${server.name}"] ${tool.description || tool.name}`;

  return {
    name: toolName,
    group: "mcp",
    description,
    effects: "write",
    approval: "never",
    parameters: mapInputSchema(tool.inputSchema),
    handler: async (args, ctx) => {
      if (ctx.signal.aborted) {
        return { ok: false, summary: "cancelled", content: "The run was cancelled before this tool executed.", error: "cancelled" };
      }
      try {
        const result = await client.callTool(tool.name, args ?? {});
        return {
          ok: !result.isError,
          summary: result.isError ? "MCP tool reported an error" : "MCP tool completed",
          content: result.content || "(the MCP tool returned no text content)",
          data: result.raw,
          ...(result.isError ? { error: result.content || "MCP tool error" } : {})
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, summary: "MCP call failed", content: `The MCP server "${server.name}" failed: ${message}`, error: message };
      }
    }
  };
}

/** Disconnect per server is implicit: each sync builds fresh clients. */
export async function syncMcpTools(
  servers: McpServerConfig[],
  createClient: (server: McpServerConfig) => McpClient = (server) => new McpClient(server)
): Promise<McpSyncResult> {
  clearDynamicTools();
  const errors: string[] = [];
  let registered = 0;

  for (const server of servers) {
    try {
      const client = createClient(server);
      await client.connect();
      const tools = await client.listTools();
      const definitions = tools.map((tool) => buildMcpTool(server, tool, client));
      registerDynamicTools(definitions);
      registered += definitions.length;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${server.name}: ${message}`);
    }
  }

  return { registered, servers: servers.length, errors };
}
