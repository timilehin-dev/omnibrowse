import type { Message, Part, ToolPart } from "../shared/types";
import type { OpenAIMessage, OpenAIToolCall } from "../providers/openai";
import { estimateTokens } from "../lib/text";

function textOf(parts: Part[]): string {
  return parts
    .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

function toolParts(parts: Part[]): ToolPart[] {
  return parts.filter((part): part is ToolPart => part.type === "tool");
}

function resultContent(part: ToolPart): string {
  if (part.outcome) return part.outcome.content ?? part.outcome.summary;
  if (part.status === "denied") return "The user denied this action. Do not retry it; ask what they would prefer.";
  if (part.status === "running") return "No result was recorded — the run stopped while this tool was executing. Re-observe the page before retrying.";
  return "No result recorded.";
}

export function buildTranscript(messages: Message[], mode: "native" | "text"): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];

  for (const message of messages) {
    const text = textOf(message.parts);

    if (message.role === "user") {
      if (text) out.push({ role: "user", content: text });
      continue;
    }

    const tools = toolParts(message.parts);

    if (mode === "text") {
      if (text) out.push({ role: "assistant", content: text });
      for (const part of tools) {
        out.push({
          role: "user",
          content: `TOOL RESULT ${part.name} (${part.status}):\n${resultContent(part)}`
        });
      }
      continue;
    }

    if (tools.length === 0) {
      if (text) out.push({ role: "assistant", content: text });
      continue;
    }

    const calls: OpenAIToolCall[] = tools.map((part) => ({
      id: part.callId,
      type: "function",
      function: { name: part.name, arguments: JSON.stringify(part.args) }
    }));

    out.push({ role: "assistant", content: text || null, tool_calls: calls });
    for (const part of tools) {
      out.push({ role: "tool", tool_call_id: part.callId, content: resultContent(part) });
    }
  }

  return out;
}

export function messageTokens(message: Message): number {
  let total = 0;
  for (const part of message.parts) {
    if (part.type === "text") total += estimateTokens(part.text);
    else total += estimateTokens(resultContent(part)) + estimateTokens(JSON.stringify(part.args)) + 20;
  }
  return total + 8;
}

export function trimHistory(
  messages: Message[],
  budgetTokens = 40_000
): { messages: Message[]; trimmed: boolean; dropped: Message[] } {
  if (messages.length === 0) return { messages, trimmed: false, dropped: [] };

  let total = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const cost = messageTokens(messages[i] as Message);
    if (total + cost > budgetTokens && start < messages.length) break;
    total += cost;
    start = i;
  }

  if (start === 0) return { messages, trimmed: false, dropped: [] };

  const kept = messages.slice(start);
  const dropped = messages.slice(0, start);
  if (kept[0]?.role === "assistant") {
    return { messages: kept.slice(1), trimmed: true, dropped: [...dropped, kept[0]] };
  }
  return { messages: kept, trimmed: true, dropped };
}

export function summarizeForTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > 64 ? `${clean.slice(0, 64)}…` : clean;
}
