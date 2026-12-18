/**
 * Lazy door to the text-protocol adapter.
 *
 * The native tool-calling path must not import `text-protocol.ts`: it is only
 * needed when the user selected text mode, or when a provider rejects native
 * tool calls and the fallback is enabled. Keeping the import here means the
 * native path never evaluates that module.
 */

import type { Settings, ToolCallRequest } from "../shared/types";

type TextProtocolModule = typeof import("./text-protocol");

let modulePromise: Promise<TextProtocolModule> | null = null;

export function loadTextProtocol(): Promise<TextProtocolModule> {
  modulePromise ??= import("./text-protocol");
  return modulePromise;
}

export async function parseTextTurn(text: string): Promise<{ text: string; calls: ToolCallRequest[] }> {
  const { parseTextProtocol } = await loadTextProtocol();
  return parseTextProtocol(text);
}

export async function loadTextProtocolInstructions(): Promise<(toolIndex: string) => string> {
  const { textProtocolInstructions } = await loadTextProtocol();
  return textProtocolInstructions;
}

export const TEXT_FALLBACK_DISABLED =
  "This endpoint rejected native tool calls, and the text-protocol fallback is turned off. " +
  "Turn on “Allow text-protocol fallback” in Settings, or choose the text tool mode.";

export type TextFallbackDecision =
  | { action: "fallback" }
  | { action: "reject"; error: unknown }
  | { action: "disabled"; error: Error };

export function decideTextFallback(input: {
  attempt: number;
  mode: "native" | "text";
  toolMode: Settings["toolMode"];
  textProtocolFallback: boolean;
  rejectedNative: boolean;
  error: unknown;
}): TextFallbackDecision {
  const eligible =
    input.attempt === 0 &&
    input.mode === "native" &&
    input.toolMode === "auto" &&
    input.rejectedNative;
  if (!eligible) return { action: "reject", error: input.error };
  if (input.textProtocolFallback === false) return { action: "disabled", error: new Error(TEXT_FALLBACK_DISABLED) };
  return { action: "fallback" };
}
