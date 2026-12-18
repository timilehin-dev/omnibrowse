// Shared helpers for the agent session and its loop.

import type { Message, Part, Settings, ToolPart } from "../../shared/types";
import { requiresApproval } from "../policy";
import { toolEffects } from "../../tools/registry";

/** Concurrency cap for a wave of independent read-only calls. */
export const PARALLEL_WAVE = 4;

/**
 * A real URL for an evidence record: the active tab's URL when the tool ran on
 * that tab, else a URL-shaped origin for the resolved host.
 */
export function evidenceUrlFor(host: string, activeHost: string, activeUrl: string | undefined): string {
  if (host && host === activeHost && activeUrl) return activeUrl;
  if (host) return `https://${host}/`;
  return "page";
}

export function newId(): string {
  return crypto.randomUUID();
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Cancelled by the user."));
      return;
    }
    const onAbort = () => reject(new Error("Cancelled by the user."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

export function toolParts(parts: Part[]): ToolPart[] {
  return parts.filter((part): part is ToolPart => part.type === "tool");
}

/**
 * Split a step's tool parts into execution segments, preserving the model's
 * call order at segment granularity.
 *
 * Consecutive parts that are independent read-only calls (read effect, no
 * approval needed, allow-policy site) group into a parallel wave. Any other
 * part runs alone and in order, because its result can change the world the
 * next call observes, so it must not race. A pending read wave always runs
 * *before* the ordered part that follows it in the model's sequence — never
 * after, which would reorder the model's intentions.
 */
export type CallSegment =
  | { kind: "wave"; parts: ToolPart[] }
  | { kind: "ordered"; part: ToolPart };

export function splitCalls(
  parts: ToolPart[],
  settings: Settings,
  unattended: boolean,
  sitePolicies: Map<string, "allow" | "ask" | "block">
): CallSegment[] {
  const segments: CallSegment[] = [];
  let wave: ToolPart[] = [];

  const flushWave = () => {
    if (wave.length === 0) return;
    if (wave.length > 1) segments.push({ kind: "wave", parts: wave });
    else for (const pending of wave) segments.push({ kind: "ordered", part: pending });
    wave = [];
  };

  for (const part of parts) {
    const { effects } = toolEffects(part.name, part.args);
    const gate = requiresApproval(part.name, settings, { unattended }, part.args);
    const policy = sitePolicies.get(part.callId) ?? "allow";
    const parallelizable =
      settings.parallelToolCalls !== false &&
      effects === "read" &&
      gate.required === false &&
      policy === "allow" &&
      // `finish` commits the run, so it must not race sibling calls.
      part.name !== "finish";

    if (parallelizable) {
      wave.push(part);
      if (wave.length >= PARALLEL_WAVE) flushWave();
      continue;
    }

    // The pending reads run first — as a parallel wave — then this ordered call.
    flushWave();
    segments.push({ kind: "ordered", part });
  }
  flushWave();
  return segments;
}

/** Endpoints that rejected native tool calls, keyed by baseUrl::model. */
export const TOOL_SUPPORT_CACHE = new Map<string, boolean>();
