import type { Settings } from "../shared/types";
import { streamCompletion, type OpenAIMessage } from "../providers/openai";
import { parseHeaders } from "../lib/providers-text";

/** One model completion with the shared abort/timeout envelope. */
export async function completeText(
  settings: Settings,
  messages: OpenAIMessage[],
  model: string,
  maxTokens: number,
  timeoutMs: number
): Promise<string> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const turn = await streamCompletion({
      config: {
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model,
        temperature: 0,
        maxTokens,
        headers: parseHeaders(settings.extraHeaders)
      },
      messages,
      signal: controller.signal
    });
    return turn.text;
  } finally {
    window.clearTimeout(timer);
  }
}
