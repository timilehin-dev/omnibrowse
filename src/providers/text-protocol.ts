import type { ToolCallRequest } from "../shared/types";

const FENCE = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;

type ParsedBlock = { tool?: string; name?: string; args?: unknown; arguments?: unknown; final?: string };

function toCall(raw: ParsedBlock, index: number): ToolCallRequest | null {
  const name = raw.tool ?? raw.name;
  if (typeof name !== "string" || !name.trim()) return null;
  const args = raw.args ?? raw.arguments ?? {};
  return {
    id: `text_${index}_${Date.now().toString(36)}`,
    name: name.trim(),
    args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  };
}

export function parseTextProtocol(text: string): { text: string; calls: ToolCallRequest[] } {
  const calls: ToolCallRequest[] = [];
  let visible = text;

  for (const match of text.matchAll(FENCE)) {
    const body = match[1]?.trim();
    if (!body) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }

    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    let matched = false;
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const call = toCall(candidate as ParsedBlock, calls.length);
      if (call) {
        calls.push(call);
        matched = true;
      }
    }
    if (matched) visible = visible.replace(match[0], "").trim();
  }

  if (calls.length === 0) {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as ParsedBlock;
        const call = toCall(parsed, 0);
        if (call) {
          calls.push(call);
          visible = "";
        }
      } catch {
        /* not a protocol message */
      }
    }
  }

  return { text: visible.replace(/\n{3,}/g, "\n\n").trim(), calls };
}

export function textProtocolInstructions(toolIndex: string): string {
  return [
    "## Tool protocol",
    "You cannot call tools natively. To use a tool, reply with a single fenced JSON block and nothing else:",
    "```json",
    '{"tool": "page_snapshot", "args": {"mode": "interactive"}}',
    "```",
    "You may emit several calls as a JSON array in one block when they are independent.",
    "After each block you will receive a TOOL RESULT message. Then continue.",
    "When the intended result is verified, finish the same way:",
    "```json",
    '{"tool": "finish", "args": {"summary": "what the user now has", "evidence": ["what you observed that proves it"], "confidence": "high"}}',
    "```",
    "Prose without a finish call still ends the run, but is recorded as low confidence.",
    "",
    "## Available tools",
    toolIndex
  ].join("\n");
}
