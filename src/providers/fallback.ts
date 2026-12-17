/**
 * Provider fallback chains: when the primary endpoint errors or is unreachable,
 * the ordered fallback providers are tried in turn. This mirrors Hermes'
 * ordered fallback chains — the primary is always tried first, and a fallback
 * only takes over for failures that a different provider could plausibly fix.
 */
import { ProviderError, streamCompletion, type OpenAIMessage } from "./openai";
import type { ModelTurn } from "../shared/types";
import type { OpenAITool } from "../tools/registry";

export type FallbackProvider = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

export type ProviderConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  headers?: Record<string, string>;
};

/** True when a different provider could plausibly succeed on this error. */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    // Auth and malformed-request failures are provider-specific decisions.
    if (error.status === 401 || error.status === 403) return false;
    if (error.status === 400) return error.looksLikeToolRejection === false;
    // "model not found" on one provider is exactly what a fallback is for.
    if (error.status === 404 || error.status === 408 || error.status === 429) return true;
    if (error.status >= 500) return true;
    return false;
  }
  // fetch() network failures surface as TypeError with these messages.
  return error instanceof Error && /fetch|network|failed to fetch|socket|ECONNREFUSED|timed out/i.test(error.message);
}

export function describeProviderError(error: unknown): string {
  if (error instanceof ProviderError) return `HTTP ${error.status}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

export type FallbackOptions = {
  configs: ProviderConfig[];
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  signal: AbortSignal;
  onText?: (chunk: string) => void;
  /** Surfaced when the chain moves off the primary provider. */
  onNotice?: (text: string) => void;
};

/**
 * Try each provider config in order. Only failures before any text has streamed
 * can be retried — once tokens reach the panel, restarting would duplicate them.
 */
export type StreamFn = (options: {
  config: ProviderConfig;
  messages: OpenAIMessage[];
  tools?: OpenAITool[];
  signal: AbortSignal;
  onText?: (chunk: string) => void;
}) => Promise<ModelTurn>;

/** Injectable transport so tests can drive the chain with a fake provider. */
export function createFallbackStream(stream: StreamFn): (options: FallbackOptions) => Promise<ModelTurn> {
  return async (options: FallbackOptions) => runChain(stream, options);
}

export async function streamWithFallback(options: FallbackOptions): Promise<ModelTurn> {
  return runChain(streamCompletion, options);
}

async function runChain(stream: StreamFn, options: FallbackOptions): Promise<ModelTurn> {
  const { configs, signal, onNotice } = options;
  if (configs.length === 0) throw new Error("No model is configured. Open Settings and add one.");

  let lastError: unknown;
  let emitted = false;
  let notice: string | undefined;

  for (let index = 0; index < configs.length; index += 1) {
    const config = configs[index] as ProviderConfig;
    try {
      return await stream({
        config,
        messages: options.messages,
        tools: options.tools,
        signal,
        onText: (chunk) => {
          emitted = true;
          options.onText?.(chunk);
        }
      });
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw new Error("Cancelled.");
      if (emitted) throw error;
      const more = index + 1 < configs.length;
      if (!more || !isRetryableError(error)) throw error;
      const next = configs[index + 1] as ProviderConfig;
      notice = `${describeProviderError(error)} — falling back to ${next.model}.`;
      onNotice?.(notice);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Every configured model failed.");
}
