import { db } from "../../lib/db";

/**
 * Hermes-style standing context: three small, always-injected documents.
 *
 * SOUL.md   — how the agent talks (tone, directness). Global.
 * MEMORY.md — durable notes the agent keeps about the work itself.
 * USER.md   — conclusions about the user, not transcripts of what they said.
 *
 * They are bounded on purpose. When one fills up the agent consolidates rather
 * than letting it grow, which is what keeps them cheap enough to inject on
 * every single step.
 */
export type DocumentName = "soul" | "memory" | "user";

export const DOCUMENT_BUDGETS: Record<DocumentName, number> = {
  soul: 1500,
  memory: 2200,
  user: 1400
};

export const DOCUMENT_FILES: Record<DocumentName, string> = {
  soul: "SOUL.md",
  memory: "MEMORY.md",
  user: "USER.md"
};

export type ProfileDocument = { name: DocumentName; text: string; updatedAt: number };

const KEY_PREFIX = "doc:";
const keyFor = (name: DocumentName) => `${KEY_PREFIX}${name}`;

function isDocumentName(value: string): value is DocumentName {
  return value === "soul" || value === "memory" || value === "user";
}

export function asDocumentName(value: unknown): DocumentName | null {
  const name = String(value ?? "").trim().toLowerCase();
  return isDocumentName(name) ? name : null;
}

export function clampToBudget(name: DocumentName, text: string): string {
  const budget = DOCUMENT_BUDGETS[name];
  if (text.length <= budget) return text;
  const note = "\n…[trimmed to budget — consolidate]";
  return `${text.slice(0, Math.max(0, budget - note.length))}${note}`;
}

export async function readDocument(name: DocumentName): Promise<ProfileDocument> {
  const row = await db.get<{ key: string; value: { text: string; updatedAt: number } }>("kv", keyFor(name));
  return { name, text: row?.value?.text ?? "", updatedAt: row?.value?.updatedAt ?? 0 };
}

export async function writeDocument(
  name: DocumentName,
  text: string
): Promise<{ document: ProfileDocument; overBudget: boolean; length: number; budget: number }> {
  const clean = String(text ?? "").trim();
  const document: ProfileDocument = { name, text: clean, updatedAt: Date.now() };
  await db.put("kv", { key: keyFor(name), value: { text: clean, updatedAt: document.updatedAt } });
  return {
    document,
    overBudget: clean.length > DOCUMENT_BUDGETS[name],
    length: clean.length,
    budget: DOCUMENT_BUDGETS[name]
  };
}

/**
 * Append a bullet. If the document is over budget the oldest bullets are
 * evicted first, so recent conclusions win — and the caller is told what fell
 * out, so the agent can decide whether to consolidate by hand.
 */
export async function appendDocument(
  name: DocumentName,
  entry: string
): Promise<{ document: ProfileDocument; evicted: string[]; overBudget: boolean }> {
  const current = await readDocument(name);
  const clean = String(entry ?? "").trim();
  if (!clean) {
    const result = await writeDocument(name, current.text);
    return { document: result.document, evicted: [], overBudget: result.overBudget };
  }

  const line = clean.startsWith("- ") ? clean : `- ${clean}`;
  const lines = current.text ? current.text.split("\n") : [];
  lines.push(line);

  const budget = DOCUMENT_BUDGETS[name];
  const evicted: string[] = [];
  let text = lines.join("\n");
  while (text.length > budget) {
    const index = lines.findIndex((candidate) => candidate.startsWith("- "));
    if (index === -1) break;
    const removed = lines.splice(index, 1)[0];
    if (removed !== undefined) evicted.push(removed);
    text = lines.join("\n");
  }

  const result = await writeDocument(name, text);
  return { document: result.document, evicted, overBudget: result.overBudget };
}

export async function documentsBlock(): Promise<{ soul: string; memory: string; user: string }> {
  const [soul, memory, user] = await Promise.all([readDocument("soul"), readDocument("memory"), readDocument("user")]);
  return {
    soul: clampToBudget("soul", soul.text),
    memory: clampToBudget("memory", memory.text),
    user: clampToBudget("user", user.text)
  };
}

export async function documentStatus(): Promise<
  Array<{ name: DocumentName; file: string; length: number; budget: number; updatedAt: number }>
> {
  const names: DocumentName[] = ["soul", "memory", "user"];
  const docs = await Promise.all(names.map((name) => readDocument(name)));
  return docs.map((doc) => ({
    name: doc.name,
    file: DOCUMENT_FILES[doc.name],
    length: doc.text.length,
    budget: DOCUMENT_BUDGETS[doc.name],
    updatedAt: doc.updatedAt
  }));
}
