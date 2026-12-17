/**
 * Best-effort secret redaction for anything that can leave the agent loop:
 * saved artifacts, exported run reports and the durable audit log.
 *
 * This is a pattern scrubber, not a guarantee — a user can still type a secret
 * into arbitrary prose. It catches the common provider/gateway key shapes and
 * well-known query/header forms.
 */

const PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}/g, label: "sk-[redacted]" },
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, label: "Bearer [redacted]" },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, label: "ghp_[redacted]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, label: "AKIA[redacted]" },
  { re: /\b(?:AIza[0-9A-Za-z_-]{30,})/g, label: "AIza[redacted]" },
  { re: /([?&](?:api[_-]?key|token|access_token|key)=)[^&\s"']+/gi, label: "$1[redacted]" },
  { re: /("(?:api[_-]?key|token|authorization|secret)"\s*:\s*")[^"]+"/gi, label: '$1[redacted]"' },
  { re: /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*[^\s,;"']{8,}/gi, label: "$1: [redacted]" }
];

export function redactSecrets(input: string): string {
  let text = String(input ?? "");
  for (const pattern of PATTERNS) {
    text = text.replace(pattern.re, pattern.label);
  }
  return text;
}

/** Redact before showing a value in a log or a bounded UI line. */
export function redactClip(input: string, max = 240): string {
  const text = redactSecrets(String(input ?? "")).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
