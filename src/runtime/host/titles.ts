// Model-written chat titles.

import type { Settings } from "../../shared/types";
import { chatStore } from "../../lib/db";
import { streamCompletion } from "../../providers/openai";
import { completeText } from "../complete";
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

    const complete = (turns: Parameters<typeof streamCompletion>[0]["messages"]): Promise<string> =>
      completeText(settings, turns, settings.routing?.extraction || settings.model, 32, TITLE_TIMEOUT_MS);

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
