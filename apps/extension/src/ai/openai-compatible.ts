export type ChatMessagePart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string | ChatMessagePart[];
};

export type OpenAICompatibleConfig = {
  endpoint: string;
  apiKey: string;
  model: string;
};

export type ChatCompletionClient = {
  complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string>;
};

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function normalizeChatCompletionsUrl(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint.trim());
  } catch {
    throw new Error("Enter a valid AI API endpoint URL.");
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The AI endpoint must not contain credentials, query parameters or a fragment.");
  }

  const localHttp = url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  if (url.protocol !== "https:" && !localHttp) {
    throw new Error("Use an HTTPS endpoint, or HTTP on localhost for a local model.");
  }

  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/chat/completions")) {
    url.pathname = `${url.pathname}/chat/completions`.replace(/^\/\/chat/, "/chat");
  }
  return url.toString();
}

function extractMessageContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") throw new Error("The AI provider returned an invalid response.");
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices.length) throw new Error("The AI provider returned no completion choices.");
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("The AI provider returned an empty or unsupported message format.");
  }
  return content.trim();
}

export function createOpenAICompatibleClient(
  config: OpenAICompatibleConfig,
  fetchImpl: FetchLike = fetch
): ChatCompletionClient {
  const endpoint = normalizeChatCompletionsUrl(config.endpoint);
  if (!config.apiKey.trim()) throw new Error("Enter an API key.");
  if (!config.model.trim()) throw new Error("Enter a model identifier.");

  return {
    async complete(messages, signal) {
      if (!messages.length) throw new Error("At least one chat message is required.");
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error("AI request timed out after 60 seconds.")), 60_000);
      const abortFromCaller = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", abortFromCaller, { once: true });
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`
          },
          body: JSON.stringify({
            model: config.model.trim(),
            messages,
            temperature: 0.1,
            max_tokens: 4000
          }),
          signal: controller.signal
        });

        if (!response.ok) {
          let detail = "";
          try {
            const body: unknown = await response.json();
            if (body && typeof body === "object" && "error" in body) {
              const error = (body as { error?: { message?: unknown } }).error;
              if (typeof error?.message === "string") detail = error.message.slice(0, 300);
            }
          } catch {
            // Keep the HTTP status when the provider does not return JSON.
          }
          throw new Error(detail
            ? `AI provider error (${response.status}): ${detail}`
            : `AI provider request failed with HTTP ${response.status}.`);
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new Error("The AI provider returned invalid JSON.");
        }
        return extractMessageContent(payload);
      } catch (error) {
        if (controller.signal.aborted) {
          if (signal?.aborted) throw new Error("AI request was cancelled.");
          throw new Error("AI request timed out after 60 seconds.");
        }
        if (error instanceof Error) throw error;
        throw new Error("Unable to reach the AI provider.");
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abortFromCaller);
      }
    }
  };
}
