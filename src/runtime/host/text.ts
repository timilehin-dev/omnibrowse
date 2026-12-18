// Last assistant reply for a chat, trimmed for use as a task result or title input.

import { chatStore } from "../../lib/db";

export async function lastAssistantText(chatId: string): Promise<string | undefined> {
  const messages = await chatStore.messages(chatId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "assistant") continue;
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
    if (text) return text.slice(0, 4000);
  }
  return undefined;
}
