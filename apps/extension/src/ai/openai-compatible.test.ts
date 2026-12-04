import { describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleClient } from "./openai-compatible";

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("OpenAI-compatible client", () => {
  it("normalizes a base URL and sends a chat completion request", async () => {
    const fetchMock = vi.fn(async () => response({
      choices: [{ message: { content: '{"ok":true}' } }]
    }));
    const client = createOpenAICompatibleClient({
      endpoint: "https://api.example.com/v1/",
      apiKey: "test-secret",
      model: "test-model"
    }, fetchMock);

    await expect(client.complete([{ role: "user", content: "Hello" }])).resolves.toBe('{"ok":true}');
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-secret");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "test-model", temperature: 0.1 });
  });

  it("accepts an explicit chat completions endpoint", async () => {
    const fetchMock = vi.fn(async () => response({ choices: [{ message: { content: "done" } }] }));
    const client = createOpenAICompatibleClient({
      endpoint: "https://api.example.com/custom/chat/completions",
      apiKey: "key",
      model: "model"
    }, fetchMock);
    await client.complete([{ role: "user", content: "Hi" }]);
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/custom/chat/completions");
  });

  it("rejects insecure remote endpoints and URL-embedded credentials", () => {
    expect(() => createOpenAICompatibleClient({ endpoint: "http://example.com/v1", apiKey: "k", model: "m" })).toThrow("HTTPS");
    expect(() => createOpenAICompatibleClient({ endpoint: "https://user:pass@example.com/v1", apiKey: "k", model: "m" })).toThrow("credentials");
  });

  it("reports provider errors without exposing request credentials", async () => {
    const fetchMock = vi.fn(async () => response({ error: { message: "Invalid model" } }, 400));
    const client = createOpenAICompatibleClient({ endpoint: "https://api.example.com/v1", apiKey: "secret-value", model: "bad" }, fetchMock);
    await expect(client.complete([{ role: "user", content: "Hi" }])).rejects.toThrow("Invalid model");
  });

  it("rejects unsupported response shapes", async () => {
    const fetchMock = vi.fn(async () => response({ choices: [{ message: { content: [{ type: "text", text: "hi" }] } }] }));
    const client = createOpenAICompatibleClient({ endpoint: "https://api.example.com/v1", apiKey: "key", model: "model" }, fetchMock);
    await expect(client.complete([{ role: "user", content: "Hi" }])).rejects.toThrow("unsupported message format");
  });
});
