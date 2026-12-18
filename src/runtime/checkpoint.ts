import { clipValue as clip } from "../lib/clip";
import { db } from "../lib/db";
import { redactClip } from "../lib/redact";
import { restoreRunState, serializeRunState, type RunStateSnapshot } from "./agent/run-state";

/**
 * A small, durable checkpoint for an in-flight run.
 *
 * The run's *transcript* (every committed step, tool call and outcome) is
 * already persisted in the `messages` store, so on a host restart the agent
 * can re-seed its context from that. What a browser restart loses is the
 * in-memory position: which step the loop was on, which tool just ran, and
 * whether the run is still `running` in the store. The checkpoint records
 * exactly that — enough to resume at the same step without re-sending the
 * goal or re-executing the last successful tool.
 *
 * It lives in the `kv` store under `checkpoint:<runId>`: one row, no schema
 * migration, the same trick the standing documents and per-chat plans use.
 * Every value is redacted and bounded before it is written, so a checkpoint
 * can never hold an API key, a bearer token or full page text.
 */

/** Bump when the persisted shape changes in a way a reader must know about. */
export const CHECKPOINT_VERSION = 2;

export type ToolOutcomeDigest = {
  tool: string;
  ok: boolean;
  /** Redacted, clipped tool summary — never the full result body. */
  summary: string;
  /** A key identifying the executed call, so a resume can detect "already done". */
  callKey: string;
};

export type RunCheckpoint = {
  /** 1 = pre-run-state checkpoints; 2 = includes the serialised run state. */
  version: number;
  runId: string;
  chatId: string;
  goal: string;
  /** The step index that was last fully committed. */
  step: number;
  /** The plan item being worked on, or null when the run has no plan. */
  planItemId: string | null;
  /** The most recent successfully-completed tool call in the last step. */
  lastOutcome: ToolOutcomeDigest | null;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  /** The message seq the wire context was seeded up to. */
  transcriptOffset: number;
  /** Serialised RunState, or null on legacy checkpoints. */
  state: RunStateSnapshot | null;
  updatedAt: number;
};

const KEY_PREFIX = "checkpoint:";
const keyFor = (runId: string) => `${KEY_PREFIX}${runId}`;

/** Bounds so a single checkpoint row stays tiny. */
const MAX_GOAL = 200;
const MAX_SUMMARY = 160;
const MAX_TOOL = 80;

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Redact secret-shaped strings anywhere in a serialised state snapshot. The
 * snapshot shape is nested and may grow, so walk it rather than enumerate.
 */
function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactClip(value, 4_000);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactDeep(inner)]));
  }
  return value;
}

/**
 * Return a redacted, bounded copy of a checkpoint. Secret-shaped strings are
 * scrubbed and every text field is clipped, so the row is safe to persist and
 * to include in an export.
 */
export function sanitizeCheckpoint(raw: RunCheckpoint): RunCheckpoint {
  return {
    version: isNumber(raw.version) ? raw.version : CHECKPOINT_VERSION,
    runId: clip(raw.runId, 64),
    chatId: clip(raw.chatId, 64),
    goal: redactClip(raw.goal, MAX_GOAL),
    step: isNumber(raw.step) ? Math.max(0, Math.floor(raw.step)) : 0,
    planItemId: raw.planItemId ? clip(raw.planItemId, 64) : null,
    lastOutcome: raw.lastOutcome
      ? {
          tool: clip(raw.lastOutcome.tool, MAX_TOOL),
          ok: raw.lastOutcome.ok === true,
          summary: redactClip(raw.lastOutcome.summary, MAX_SUMMARY),
          callKey: redactClip(raw.lastOutcome.callKey, 120)
        }
      : null,
    promptTokens: isNumber(raw.promptTokens) ? raw.promptTokens : 0,
    completionTokens: isNumber(raw.completionTokens) ? raw.completionTokens : 0,
    toolCalls: isNumber(raw.toolCalls) ? raw.toolCalls : 0,
    transcriptOffset: isNumber(raw.transcriptOffset) ? raw.transcriptOffset : 0,
    state: raw.state ? serializeRunState(restoreRunState(redactDeep(raw.state))) : null,
    updatedAt: isNumber(raw.updatedAt) ? raw.updatedAt : Date.now()
  };
}

/**
 * Persist the checkpoint. The caller passes a live checkpoint; it is
 * redacted and bounded before it is written.
 */
export async function saveCheckpoint(raw: RunCheckpoint): Promise<RunCheckpoint> {
  const clean = sanitizeCheckpoint({ ...raw, runId: raw.runId, chatId: raw.chatId });
  clean.updatedAt = Date.now();
  await db.put("kv", { key: keyFor(clean.runId), value: clean });
  return clean;
}

/**
 * Load and validate a checkpoint. Any malformed row (wrong shape, missing
 * fields, legacy data) is treated as absent, never fatal — a corrupt
 * checkpoint degrades to "resume from the transcript", not a crash.
 */
export async function loadCheckpoint(runId: string): Promise<RunCheckpoint | null> {
  try {
    const row = await db.get<{ key: string; value: unknown }>("kv", keyFor(runId));
    const value = row?.value;
    if (!value || typeof value !== "object") return null;
    const cp = value as Partial<RunCheckpoint>;
    if (typeof cp.runId !== "string" || cp.runId !== runId) return null;
    if (typeof cp.chatId !== "string" || !cp.chatId) return null;
    return {
      version: isNumber(cp.version) ? cp.version : 1,
      runId: cp.runId,
      chatId: cp.chatId,
      goal: typeof cp.goal === "string" ? cp.goal : "",
      step: isNumber(cp.step) ? cp.step : 0,
      planItemId: typeof cp.planItemId === "string" ? cp.planItemId : null,
      lastOutcome:
        cp.lastOutcome && typeof cp.lastOutcome === "object"
          ? {
              tool: String((cp.lastOutcome as ToolOutcomeDigest).tool ?? ""),
              ok: Boolean((cp.lastOutcome as ToolOutcomeDigest).ok),
              summary: String((cp.lastOutcome as ToolOutcomeDigest).summary ?? ""),
              callKey: String((cp.lastOutcome as ToolOutcomeDigest).callKey ?? "")
            }
          : null,
      promptTokens: isNumber(cp.promptTokens) ? cp.promptTokens : 0,
      completionTokens: isNumber(cp.completionTokens) ? cp.completionTokens : 0,
      toolCalls: isNumber(cp.toolCalls) ? cp.toolCalls : 0,
      transcriptOffset: isNumber(cp.transcriptOffset) ? cp.transcriptOffset : 0,
      state: cp.state && typeof cp.state === "object" ? serializeRunState(restoreRunState(cp.state)) : null,
      updatedAt: isNumber(cp.updatedAt) ? cp.updatedAt : 0
    };
  } catch {
    return null;
  }
}

/** Drop a run's checkpoint (on completion or when it is no longer needed). */
export async function clearCheckpoint(runId: string): Promise<void> {
  await db.delete("kv", keyFor(runId));
}

/**
 * A compact, redacted one-line digest of a checkpoint, for export and
 * diagnostics. Never contains an API key or full page text.
 */
export function digestOf(cp: RunCheckpoint): string {
  const last = cp.lastOutcome
    ? `${cp.lastOutcome.tool} ${cp.lastOutcome.ok ? "ok" : "failed"}`
    : "no tool yet";
  return `step ${cp.step} · ${cp.toolCalls} tool calls · ${cp.promptTokens + cp.completionTokens} tokens · last: ${last}`;
}
