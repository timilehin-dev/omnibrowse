import type { FallbackProvider } from "../providers/fallback";

/**
 * Fallback providers and MCP servers are entered in Settings as compact lines:
 *
 *   https://api.deepseek.com/v1 | deepseek-chat | sk-...
 *   https://api.openai.com/v1 | gpt-4o |            (blank key = reuse the primary key)
 *   my-mcp | https://mcp.example.com/mcp | Authorization:Bearer xyz
 *
 * Kept in one place (and tested) because both Settings and the runtime share
 * the same text format.
 */

export function parseFallbacks(text: string, primaryApiKey: string): FallbackProvider[] {
  const out: FallbackProvider[] = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((part) => part.trim());
    const baseUrl = parts[0] ?? "";
    const model = parts[1] ?? "";
    if (!baseUrl || !model) continue;
    const apiKey = (parts[2] ?? "").trim() || primaryApiKey;
    out.push({ baseUrl, apiKey, model });
  }
  return out;
}

export function formatFallbacks(list: FallbackProvider[] | undefined): string {
  return (list ?? []).map((entry) => [entry.baseUrl, entry.model, entry.apiKey].join(" | ")).join("\n");
}

export type McpServerConfig = {
  name: string;
  url: string;
  headers: Record<string, string>;
};

export function parseMcpServers(text: string): McpServerConfig[] {
  const out: McpServerConfig[] = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|").map((part) => part.trim());
    const name = sanitizeServerName(parts[0] ?? "");
    const url = parts[1] ?? "";
    if (!name || !url) continue;
    const headers: Record<string, string> = {};
    for (const headerPart of (parts[2] ?? "").split(";")) {
      const pair = headerPart.split(":");
      if (pair.length < 2) continue;
      const key = (pair[0] ?? "").trim();
      const value = pair.slice(1).join(":").trim();
      if (key && value) headers[key] = value;
    }
    out.push({ name, url, headers });
  }
  return out;
}

export function formatMcpServers(list: McpServerConfig[] | undefined): string {
  return (list ?? [])
    .map((entry) => {
      const headers = Object.entries(entry.headers ?? {})
        .map(([key, value]) => `${key}:${value}`)
        .join(";");
      return [entry.name, entry.url, headers].filter((part) => part !== "").join(" | ");
    })
    .join("\n");
}

export function sanitizeServerName(value: string): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}
