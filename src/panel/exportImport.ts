import type {
  Artifact,
  Chat,
  Job,
  Memory,
  Message,
  Run,
  SitePolicy,
  Skill,
  Task
} from "../shared/types";
import { db, type StoreName } from "../lib/db";

export const EXPORT_VERSION = 1;

type ExportData = {
  chats: Chat[];
  messages: Message[];
  runs: Run[];
  jobs: Job[];
  tasks: Task[];
  memories: Memory[];
  skills: Skill[];
  sites: SitePolicy[];
  artifacts: Artifact[];
};

type Envelope = {
  version: number;
  exportedAt: string;
  data: Partial<ExportData>;
};

type RecordKey = keyof ExportData;

const COLLECTIONS: Array<{ key: RecordKey; store: StoreName; idField: string }> = [
  { key: "chats", store: "chats", idField: "id" },
  { key: "messages", store: "messages", idField: "id" },
  { key: "runs", store: "runs", idField: "id" },
  { key: "jobs", store: "jobs", idField: "id" },
  { key: "tasks", store: "tasks", idField: "id" },
  { key: "memories", store: "memories", idField: "id" },
  { key: "skills", store: "skills", idField: "id" },
  { key: "sites", store: "sites", idField: "host" },
  { key: "artifacts", store: "artifacts", idField: "id" }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

async function gather(): Promise<ExportData> {
  const [chats, messages, runs, jobs, tasks, memories, skills, sites, artifacts] = await Promise.all([
    db.all<Chat>("chats"),
    db.all<Message>("messages"),
    db.all<Run>("runs"),
    db.all<Job>("jobs"),
    db.all<Task>("tasks"),
    db.all<Memory>("memories"),
    db.all<Skill>("skills"),
    db.all<SitePolicy>("sites"),
    db.all<Artifact>("artifacts")
  ]);

  return { chats, messages, runs, jobs, tasks, memories, skills, sites, artifacts };
}

export async function exportAll(): Promise<{ filename: string; bytes: number }> {
  const data = await gather();
  const envelope: Envelope = { version: EXPORT_VERSION, exportedAt: new Date().toISOString(), data };
  const json = JSON.stringify(envelope, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const filename = `omnibrowse-export-${stamp()}.json`;

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);

  return { filename, bytes: blob.size };
}

export async function importAll(file: File): Promise<{ imported: number }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error("This file is not valid JSON. Choose an OmniBrowse export file.");
  }

  if (!isRecord(parsed)) {
    throw new Error("This file is not an OmniBrowse export.");
  }

  if (typeof parsed.version !== "number") {
    throw new Error("This file is not an OmniBrowse export: it has no version field.");
  }

  if (parsed.version !== EXPORT_VERSION) {
    throw new Error(
      `Unsupported export version ${parsed.version}. This build can only read version ${EXPORT_VERSION} files.`
    );
  }

  if (!isRecord(parsed.data)) {
    throw new Error("This export is missing its data section.");
  }

  const data = parsed.data;
  let imported = 0;

  for (const collection of COLLECTIONS) {
    const rows = data[collection.key];
    if (rows === undefined) continue;

    if (!Array.isArray(rows)) {
      throw new Error(`The "${collection.key}" section of this export is not a list.`);
    }

    for (const row of rows) {
      if (!isRecord(row)) {
        throw new Error(`The "${collection.key}" section contains an entry that is not an object.`);
      }
      if (typeof row[collection.idField] !== "string" || !row[collection.idField]) {
        throw new Error(`An entry in "${collection.key}" is missing its ${collection.idField}.`);
      }
    }

    for (const row of rows as Array<Record<string, unknown>>) {
      await db.put(collection.store, row);
      imported += 1;
    }
  }

  return { imported };
}
