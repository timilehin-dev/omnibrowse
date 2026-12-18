/**
 * Client for an optional external constrained-classifier ("decision") service.
 *
 * The wire shape is generic, not tied to one vendor:
 *
 *   POST {baseUrl}/decisions           (or a full endpoint override)
 *   { model, state, questions }
 *   -> { answers: { [id]: answer }, usage, model? }
 *
 * A `choice` question is `{ type: "choice", instructions, criteria: { label:
 * description } }` and answers with `{ type: "choice", choice, probabilities,
 * confidence }`. `score` (criteria is a list) and `noul` are accepted and
 * passed through with their types; callers build on `choice` first.
 *
 * No DOM and no chrome APIs: this module runs unchanged in the service worker,
 * the panel and Node, and only needs global `fetch`.
 */

import { redactSecrets } from "../lib/redact";

export type ChoiceQuestion = {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
};

export type ScoreQuestion = {
  type: "score";
  instructions: string;
  criteria: string[];
};

export type NoulQuestion = {
  type: "noul";
  instructions: string;
};

export type DecisionQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion;
export type DecisionQuestions = Record<string, DecisionQuestion>;

export type ChoiceAnswer = {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
};

export type ScoreAnswer = {
  type: "score";
  score: number;
  /** Free-form explanation when the provider supplies one. */
  rationale?: string;
  confidence?: number;
};

export type NoulAnswer = { type: "noul" };

/** A shape this client does not recognise; callers should treat it as advice-free. */
export type UnknownAnswer = { type: "unknown"; raw: unknown };

export type DecisionAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer | UnknownAnswer;

export type DecisionUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Provider-reported cost in its own currency, when present. */
  cost: number;
};

export function emptyUsage(): DecisionUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
}

export type DecisionConfig = {
  /** e.g. https://provider.example/api/v1 — `/decisions` is appended. */
  baseUrl: string;
  /** Full endpoint override; when set it is used verbatim. */
  endpoint?: string;
  model: string;
  apiKey: string;
  /** Default 2500 ms. */
  timeoutMs?: number;
  /** Extra request headers for a gateway; the API key always wins. */
  headers?: Record<string, string>;
};

export type DecisionRequest = {
  model: string;
  state: string;
  questions: DecisionQuestions;
};

export type DecisionResponse = {
  answers: Record<string, DecisionAnswer>;
  usage: DecisionUsage;
  /** The backing model the provider actually used; never pin this. */
  model?: string;
};

export type DecisionErrorKind = "config" | "network" | "timeout" | "http" | "malformed" | "aborted";

/**
 * Every failure the decision client can raise. `message` never contains the API
 * key: the key is scrubbed from provider text and never interpolated here.
 */
export class DecisionError extends Error {
  readonly kind: DecisionErrorKind;
  readonly status?: number;
  /** Provider error code, e.g. "invalid_api_key". */
  readonly code?: string;
  /** Provider error type, e.g. "authentication_error". */
  readonly type?: string;

  constructor(
    kind: DecisionErrorKind,
    message: string,
    options: { status?: number; code?: string; type?: string; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DecisionError";
    this.kind = kind;
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
  }
}

export const DEFAULT_DECISION_TIMEOUT_MS = 2_500;
const MAX_DETAIL = 300;
const MAX_ERROR_BODY = 8_192;

/** Resolve the endpoint, appending `/decisions` only when no override is set. */
export function decisionsUrl(config: Pick<DecisionConfig, "baseUrl" | "endpoint">): string {
  const override = config.endpoint?.trim();
  const raw = override || config.baseUrl?.trim();
  if (!raw) {
    throw new DecisionError("config", "No decision provider URL is configured.");
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DecisionError("config", `"${raw}" is not a valid decision provider URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new DecisionError("config", "The decision provider URL must be http or https.");
  }
  if (override) return url.toString();

  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/decisions") ? path : `${path}/decisions`;
  return url.toString();
}

export type DecisionCallOptions = {
  /** Caller cancellation (run abort); reported as `aborted`, not `timeout`. */
  signal?: AbortSignal;
  /** Overrides the config timeout. */
  timeoutMs?: number;
  /** Injectable transport, for tests and non-global fetch hosts. */
  fetch?: typeof fetch;
};

/**
 * POST a fully typed decision request. Use this for `score`/`noul`; use
 * `decisionChoice` for the common single-choice path.
 */
export async function postDecision(
  config: DecisionConfig,
  request: DecisionRequest,
  options: DecisionCallOptions = {}
): Promise<DecisionResponse> {
  const endpoint = decisionsUrl(config);
  const model = config.model?.trim();
  const apiKey = config.apiKey?.trim();

  if (!model) throw new DecisionError("config", "No decision model is configured.");
  if (!apiKey) throw new DecisionError("config", "No decision API key is configured.");
  if (typeof request.state !== "string" || !request.state.trim()) {
    throw new DecisionError("config", "The decision state is empty.");
  }
  const questions = request.questions ?? {};
  if (Object.keys(questions).length === 0) {
    throw new DecisionError("config", "A decision request needs at least one question.");
  }

  const timeoutMs = normaliseTimeout(options.timeoutMs ?? config.timeoutMs);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("decision timeout"));
  }, timeoutMs);
  const unlink = linkAbort(options.signal, controller);
  const fetchImpl = options.fetch ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(config.headers ?? {}),
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ model, state: request.state, questions }),
      signal: controller.signal
    });
  } catch (error) {
    if (timedOut) {
      throw new DecisionError("timeout", `The decision provider did not respond within ${timeoutMs} ms.`);
    }
    if (options.signal?.aborted) {
      throw new DecisionError("aborted", "The decision request was cancelled.");
    }
    const detail = scrub(error instanceof Error ? error.message : String(error), apiKey);
    throw new DecisionError("network", `Could not reach the decision provider.${detail ? ` ${detail}` : ""}`, {
      cause: error
    });
  } finally {
    clearTimeout(timer);
    unlink();
  }

  const text = await readBounded(response);
  if (!response.ok) {
    throw httpError(response.status, text, apiKey);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new DecisionError("malformed", "The decision provider returned a response that is not valid JSON.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DecisionError("malformed", "The decision provider returned an unexpected response shape.");
  }

  const record = payload as Record<string, unknown>;
  const rawAnswers = record.answers;
  if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
    throw new DecisionError("malformed", "The decision provider returned no answers.");
  }

  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, raw] of Object.entries(rawAnswers as Record<string, unknown>)) {
    answers[id] = normaliseAnswer(raw);
  }

  return {
    answers,
    usage: normaliseUsage(record.usage),
    model: typeof record.model === "string" && record.model.trim() ? record.model.trim() : undefined
  };
}

export type ChoiceCall = {
  state: string;
  questionId: string;
  instructions: string;
  criteria: Record<string, string>;
};

export type ChoiceCallResult = {
  answer: ChoiceAnswer;
  usage: DecisionUsage;
  model?: string;
};

/** Ask one choice question and return its typed answer. */
export async function decisionChoice(
  config: DecisionConfig,
  call: ChoiceCall,
  options: DecisionCallOptions = {}
): Promise<ChoiceCallResult> {
  const questionId = call.questionId?.trim();
  if (!questionId) throw new DecisionError("config", "A decision question needs an id.");
  if (!call.instructions?.trim()) {
    throw new DecisionError("config", "A decision question needs instructions.");
  }
  if (!call.criteria || Object.keys(call.criteria).length === 0) {
    throw new DecisionError("config", "A choice question needs at least one criterion.");
  }

  const response = await postDecision(
    config,
    {
      model: config.model.trim(),
      state: call.state,
      questions: {
        [questionId]: {
          type: "choice",
          instructions: call.instructions,
          criteria: call.criteria
        }
      }
    },
    options
  );

  const answer = response.answers[questionId];
  if (!answer || answer.type !== "choice") {
    throw new DecisionError(
      "malformed",
      `The decision provider did not return a choice answer for "${questionId}".`
    );
  }
  return { answer, usage: response.usage, model: response.model };
}

function normaliseTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return DEFAULT_DECISION_TIMEOUT_MS;
  return Math.max(1, Math.round(value));
}

function linkAbort(external: AbortSignal | undefined, controller: AbortController): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    controller.abort(external.reason);
    return () => undefined;
  }
  const forward = () => controller.abort(external.reason);
  external.addEventListener("abort", forward, { once: true });
  return () => external.removeEventListener("abort", forward);
}

async function readBounded(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.length > MAX_ERROR_BODY ? text.slice(0, MAX_ERROR_BODY) : text;
  } catch {
    return "";
  }
}

function httpError(status: number, body: string, apiKey: string): DecisionError {
  let type: string | undefined;
  let code: string | undefined;
  let message = "";

  if (body.trim()) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const rawError = parsed.error;
      if (rawError && typeof rawError === "object" && !Array.isArray(rawError)) {
        const err = rawError as Record<string, unknown>;
        if (typeof err.type === "string") type = err.type;
        if (typeof err.code === "string") code = err.code;
        if (typeof err.message === "string") message = err.message;
      } else if (typeof rawError === "string") {
        message = rawError;
      } else if (typeof parsed.message === "string") {
        message = parsed.message;
      }
    } catch {
      message = body;
    }
  }

  const hint =
    status === 401 || status === 403
      ? "The decision provider rejected the API key."
      : status === 404
        ? "The decision endpoint was not found."
        : status === 429
          ? "The decision provider is rate limiting."
          : `The decision provider returned HTTP ${status}.`;

  const detail = scrub(message, apiKey);
  return new DecisionError("http", detail ? `${hint} ${detail}` : hint, { status, code, type });
}

/** Strip the configured key and common secret shapes from anything we surface. */
function scrub(text: string, apiKey: string): string {
  let out = redactSecrets(String(text ?? ""));
  const key = apiKey.trim();
  if (key) out = out.split(key).join("[redacted]");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > MAX_DETAIL ? `${out.slice(0, MAX_DETAIL - 1)}…` : out;
}

function normaliseAnswer(raw: unknown): DecisionAnswer {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { type: "unknown", raw };
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type.toLowerCase() : "";

  if (type === "choice" || (type === "" && typeof obj.choice === "string")) {
    const choice = typeof obj.choice === "string" ? obj.choice : "";
    if (!choice) return { type: "unknown", raw };
    const probabilities = readProbabilities(obj.probabilities);
    const confidence =
      typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
        ? clampUnit(obj.confidence)
        : clampUnit(probabilities[choice] ?? 0);
    return { type: "choice", choice, probabilities, confidence };
  }

  if (type === "score") {
    const score = typeof obj.score === "number" && Number.isFinite(obj.score) ? obj.score : undefined;
    if (score === undefined) return { type: "unknown", raw };
    return {
      type: "score",
      score,
      rationale: typeof obj.rationale === "string" ? obj.rationale : undefined,
      confidence:
        typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
          ? clampUnit(obj.confidence)
          : undefined
    };
  }

  if (type === "noul") return { type: "noul" };
  return { type: "unknown", raw };
}

function readProbabilities(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = clampUnit(value);
  }
  return out;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

const USAGE_KEYS = {
  input: ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens", "tokens_in", "tokensIn"],
  output: ["output_tokens", "outputTokens", "completion_tokens", "completionTokens", "tokens_out", "tokensOut"],
  total: ["total_tokens", "totalTokens", "tokens"],
  cost: ["cost", "cost_usd", "costUsd", "total_cost", "totalCost", "price"]
} as const;

/** Map the provider's usage object (several common spellings) to one shape. */
export function normaliseUsage(raw: unknown): DecisionUsage {
  const usage = emptyUsage();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return usage;
  const obj = raw as Record<string, unknown>;

  usage.inputTokens = readNumber(obj, USAGE_KEYS.input);
  usage.outputTokens = readNumber(obj, USAGE_KEYS.output);
  usage.totalTokens = readNumber(obj, USAGE_KEYS.total) || usage.inputTokens + usage.outputTokens;
  usage.cost = readNumber(obj, USAGE_KEYS.cost);
  return usage;
}

function readNumber(obj: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return 0;
}
