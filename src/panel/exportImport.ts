import type {
  Artifact,
  Chat,
  Job,
  Memory,
  Message,
  Run,
  Settings,
  SitePolicy,
  Skill,
  Task
} from "../shared/types";
import type { KvRow } from "../lib/db";
import { db, SETTINGS_KEY, type StoreName } from "../lib/db";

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
  /** Standing documents, plans and pending review cards — never provider settings. */
  kv: KvRow[];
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
  { key: "artifacts", store: "artifacts", idField: "id" },
  { key: "kv", store: "kv", idField: "key" }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

/**
 * Everything the user can legitimately take with them. The `kv` store holds
 * the standing documents, per-chat plans and pending review cards promised by
 * the UI and privacy policy — but it also holds the provider settings, whose
 * API key must never end up in a downloadable file.
 */
export async function collectExportData(): Promise<ExportData> {
  const [chats, messages, runs, jobs, tasks, memories, skills, sites, artifacts, kv] = await Promise.all([
    db.all<Chat>("chats"),
    db.all<Message>("messages"),
    db.all<Run>("runs"),
    db.all<Job>("jobs"),
    db.all<Task>("tasks"),
    db.all<Memory>("memories"),
    db.all<Skill>("skills"),
    db.all<SitePolicy>("sites"),
    db.all<Artifact>("artifacts"),
    db.all<KvRow>("kv")
  ]);

  return {
    chats,
    messages,
    runs,
    jobs,
    tasks,
    memories,
    skills,
    sites,
    artifacts,
    kv: kv.filter((row) => row.key !== SETTINGS_KEY)
  };
}

export async function exportAll(): Promise<{ filename: string; bytes: number }> {
  const data = await collectExportData();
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
      // A hand-edited export must not be able to overwrite the live API key.
      if (collection.store === "kv" && row.key === SETTINGS_KEY) continue;
      await db.put(collection.store, row);
      imported += 1;
    }
  }

  return { imported };
}

/**
 * Wipe all user data while keeping the panel usable.
 *
 * Clears every pure-data store (chats, messages, runs, jobs, tasks, memories,
 * skills, sites, artifacts, profiles) and the `kv` store, which also holds the
 * standing documents and per-chat plans. The one `kv` row that carries the
 * user's provider settings is captured first and written back afterwards, so a
 * data wipe never logs the user out of their model provider.
 *
 * Idempotent and safe to retry: each store is cleared with a single atomic
 * `clear`, so a second pass over already-emptied stores removes nothing and a
 * partial failure can be re-run to finish the job.
 */
export async function eraseAllData(): Promise<{
  removed: number;
  storesCleared: number;
  settingsPreserved: boolean;
}> {
  // 1. Snapshot the settings row before touching anything.
  const settingsRow = await db.get<{ key: string; value: Partial<Settings> }>("kv", SETTINGS_KEY);

  // 2. Wipe the pure-data stores.
  const dataStores: StoreName[] = [
    "chats",
    "messages",
    "runs",
    "jobs",
    "tasks",
    "memories",
    "skills",
    "sites",
    "artifacts",
    "profiles"
  ];
  let removed = 0;
  for (const store of dataStores) {
    removed += await db.clear(store);
  }

  // 3. Wipe the whole kv store, then restore the settings row if there was one.
  removed += await db.clear("kv");
  let settingsPreserved = false;
  if (settingsRow) {
    await db.put("kv", settingsRow);
    settingsPreserved = true;
  }

  return { removed, storesCleared: dataStores.length + 1, settingsPreserved };
}
