import type { ModelTurn, ToolCallRequest } from "../shared/types";
import { readSse } from "./sse";
import type { OpenAITool } from "../tools/registry";

export type OpenAIMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

// `user` content may be a string or an array of parts so a vision endpoint can
// read an image (e.g. a screenshot the agent just took). Tool/system/assistant
// content stays a string everywhere the provider requires it.
export type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | OpenAIMessageContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type ProviderConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  headers?: Record<string, string>;
};

export class ProviderError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(message: string, status: number, detail = "") {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.detail = detail;
  }

  get looksLikeToolRejection(): boolean {
    if (this.status !== 400 && this.status !== 404 && this.status !== 422 && this.status !== 500) return false;
    return /tool|function|unsupported|not supported|unknown field|invalid schema/i.test(this.detail);
  }
}

export function chatCompletionsUrl(baseUrl: string): string {
  const raw = baseUrl.trim();
  if (!raw) throw new Error("No API base URL configured. Open Settings and add one.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The base URL must be http or https.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/chat/completions")) {
    url.pathname = `${url.pathname}/chat/completions`;
  }
  return url.toString();
}

type StreamOptions = {
  config: ProviderConfig;
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  signal: AbortSignal;
  onText?: (chunk: string) => void;
};

export async function streamCompletion(options: StreamOptions): Promise<ModelTurn> {
  const { config, messages, tools, signal, onText } = options;
  const endpoint = chatCompletionsUrl(config.baseUrl);

  if (!config.apiKey.trim()) {
    throw new Error("No API key configured. Open Settings and add one.");
  }
  if (!config.model.trim()) {
    throw new Error("No model configured. Open Settings and choose a model.");
  }

  const body: Record<string, unknown> = {
    model: config.model.trim(),
    messages,
    stream: true,
    temperature: config.temperature,
    max_tokens: config.maxTokens
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", forwardAbort, { once: true });
  const hardTimeout = setTimeout(() => controller.abort(new Error("The model did not respond within 180s.")), 180_000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey.trim()}`,
        ...(config.headers ?? {})
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!response.ok) {
      throw await toProviderError(response);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const streamBody = response.body;
    if (!contentType.includes("text/event-stream") || !streamBody) {
      const payload = (await response.json()) as Record<string, unknown>;
      return fromJsonCompletion(payload, onText);
    }

    let text = "";
    let finishReason: string | null = null;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let usage: { prompt: number; completion: number } | undefined;

    for await (const frame of readSse(streamBody)) {
      if (frame.data === "[DONE]") break;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (payload.usage && typeof payload.usage === "object") {
        const u = payload.usage as { prompt_tokens?: number; completion_tokens?: number };
        usage = { prompt: u.prompt_tokens ?? 0, completion: u.completion_tokens ?? 0 };
      }

      const choices = payload.choices;
      if (!Array.isArray(choices) || choices.length === 0) continue;
      const choice = choices[0] as Record<string, unknown>;
      if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;

      const delta = choice.delta as Record<string, unknown> | undefined;
      if (!delta) continue;

      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        onText?.(delta.content);
      }

      const toolDeltas = delta.tool_calls;
      if (Array.isArray(toolDeltas)) {
        for (const raw of toolDeltas) {
          const entry = raw as { index?: number; id?: string; function?: { name?: string; arguments?: string } };
          const index = typeof entry.index === "number" ? entry.index : 0;
          const current = calls.get(index) ?? { id: "", name: "", args: "" };
          if (entry.id) current.id = entry.id;
          if (entry.function?.name) current.name = entry.function.name;
          if (entry.function?.arguments) current.args += entry.function.arguments;
          calls.set(index, current);
        }
      }
    }

    const toolCalls: ToolCallRequest[] = [];
    for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!call.name) continue;
      toolCalls.push({
        id: call.id || `call_${index}_${Date.now().toString(36)}`,
        name: call.name,
        args: parseArguments(call.args)
      });
    }

    return { text, toolCalls, finishReason, usage };
  } catch (error) {
    if (controller.signal.aborted) {
      if (signal.aborted) throw new Error("Cancelled.");
      throw new Error("The model request timed out after 180s.");
    }
    if (error instanceof ProviderError) throw error;
    if (error instanceof TypeError) {
      throw new Error(
        `Could not reach ${endpoint}. Check the base URL, your network, and whether the provider allows this origin. (${error.message})`
      );
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(hardTimeout);
    signal.removeEventListener("abort", forwardAbort);
  }
}

function parseArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    return { __raw: raw };
  }
}

async function toProviderError(response: Response): Promise<ProviderError> {
  let detail = "";
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === "string") detail = parsed.error;
      else if (parsed.error?.message) detail = parsed.error.message;
      else if (parsed.message) detail = parsed.message;
      else detail = text;
    } catch {
      detail = text;
    }
  } catch {
    detail = "";
  }

  const trimmed = detail.slice(0, 400);
  const hint =
    response.status === 401
      ? "Authentication failed — check the API key."
      : response.status === 404
        ? "Endpoint not found — the base URL may need /v1."
        : response.status === 429
          ? "Rate limited by the provider."
          : `The provider returned HTTP ${response.status}.`;

  return new ProviderError(trimmed ? `${hint} ${trimmed}` : hint, response.status, trimmed);
}

function fromJsonCompletion(payload: Record<string, unknown>, onText?: (chunk: string) => void): ModelTurn {
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("The provider returned no completion choices.");
  }
  const choice = choices[0] as Record<string, unknown>;
  const message = (choice.message ?? {}) as Record<string, unknown>;
  const text = typeof message.content === "string" ? message.content : "";
  if (text) onText?.(text);

  const toolCalls: ToolCallRequest[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      const call = raw as { id?: string; function?: { name?: string; arguments?: string } };
      if (!call.function?.name) continue;
      toolCalls.push({
        id: call.id ?? `call_${toolCalls.length}_${Date.now().toString(36)}`,
        name: call.function.name,
        args: parseArguments(call.function.arguments ?? "")
      });
    }
  }

  const usageRaw = payload.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
  return {
    text,
    toolCalls,
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    usage: usageRaw ? { prompt: usageRaw.prompt_tokens ?? 0, completion: usageRaw.completion_tokens ?? 0 } : undefined
  };
}

export async function listModels(baseUrl: string, apiKey: string): Promise<string[]> {
  const url = new URL(chatCompletionsUrl(baseUrl));
  url.pathname = url.pathname.replace(/\/chat\/completions$/, "/models");
  const response = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${apiKey.trim()}` }
  });
  if (!response.ok) throw new Error(`Model list failed with HTTP ${response.status}.`);
  const payload = (await response.json()) as { data?: Array<{ id?: string }> };
  return (payload.data ?? []).map((model) => model.id ?? "").filter(Boolean).slice(0, 200);
}
