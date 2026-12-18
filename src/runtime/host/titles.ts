// Model-written chat titles.

import type { Settings } from "../../shared/types";
import { chatStore } from "../../lib/db";
import { streamCompletion } from "../../providers/openai";
import { parseHeaders } from "../../lib/providers-text";
import { generateChatTitle } from "../title";
import { busEvent, publish } from "../../shared/bus";
import { lastAssistantText } from "./text";

const TITLE_TIMEOUT_MS = 8_000;

export async function maybeTitleChat(chatId: string, prompt: string, settings: Settings): Promise<void> {
  try {
    const chat = await chatStore.get(chatId);
    if (!chat || chat.titleLocked) return;

    const messages = await chatStore.messages(chatId);
    if (messages.filter((message) => message.role === "user").length !== 1) return;

    const reply = await lastAssistantText(chatId);
    if (!reply) return;

    const complete = async (turns: Parameters<typeof streamCompletion>[0]["messages"]): Promise<string> => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
      try {
        const turn = await streamCompletion({
          config: {
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            model: settings.routing?.extraction || settings.model,
            temperature: 0,
            maxTokens: 32,
            headers: parseHeaders(settings.extraHeaders)
          },
          messages: turns,
          signal: controller.signal
        });
        return turn.text;
      } finally {
        window.clearTimeout(timer);
      }
    };

    const title = await generateChatTitle({ text: prompt, reply, complete });
    const fresh = await chatStore.get(chatId);
    if (!fresh || fresh.titleLocked) return;
    if (!title || title === fresh.title) return;

    fresh.title = title;
    await chatStore.save(fresh);
    await publish(busEvent({ type: "chat", chatId }));
  } catch (error) {
    console.warn("[host] chat title failed", error);
  }
}

/* ------------------------------------------------------------------ */
/* Memory extraction                                                   */
/* ------------------------------------------------------------------ */
