import type { Chat, Message, Run, Settings } from "../shared/types";

const DB_NAME = "omnibrowse";
const DB_VERSION = 2;

export type StoreName =
  | "chats"
  | "messages"
  | "runs"
  | "kv"
  | "jobs"
  | "tasks"
  | "memories"
  | "skills"
  | "sites"
  | "artifacts"
  | "profiles";

let cached: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (cached) return cached;
  cached = new Promise<IDBDatabase>((resolve, reject) => {    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("chats")) {
        const store = db.createObjectStore("chats", { keyPath: "id" });
        store.createIndex("updatedAt", "updatedAt");
      }
      if (!db.objectStoreNames.contains("messages")) {
        const store = db.createObjectStore("messages", { keyPath: "id" });
        store.createIndex("chatSeq", ["chatId", "seq"]);
      }
      if (!db.objectStoreNames.contains("runs")) {
        const store = db.createObjectStore("runs", { keyPath: "id" });
        store.createIndex("chatId", "chatId");
        store.createIndex("startedAt", "startedAt");
      }
      if (!db.objectStoreNames.contains("kv")) {
        db.createObjectStore("kv", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("jobs")) {
        const store = db.createObjectStore("jobs", { keyPath: "id" });
        store.createIndex("nextRunAt", "nextRunAt");
      }
      if (!db.objectStoreNames.contains("tasks")) {
        const store = db.createObjectStore("tasks", { keyPath: "id" });
        store.createIndex("chatId", "chatId");
        store.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains("memories")) {
        const store = db.createObjectStore("memories", { keyPath: "id" });
        store.createIndex("scope", "scope");
        store.createIndex("lastUsedAt", "lastUsedAt");
      }
      if (!db.objectStoreNames.contains("skills")) {
        db.createObjectStore("skills", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("sites")) {
        db.createObjectStore("sites", { keyPath: "host" });
      }
      if (!db.objectStoreNames.contains("artifacts")) {
        const store = db.createObjectStore("artifacts", { keyPath: "id" });
        store.createIndex("runId", "runId");
        store.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains("profiles")) {
        db.createObjectStore("profiles", { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Unable to open the local database."));
    request.onblocked = () => reject(new Error("Database upgrade blocked by another OmniBrowse tab."));
  });
  return cached;
}

function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDatabase().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const request = fn(tx.objectStore(store));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Database request failed."));
      })
  );
}

function notifyMessagesMutated(): void {
  for (const listener of messageMutationListeners) listener();
}

/**
 * Register a callback that fires after any mutation to the `messages`
 * object store. Used by the transcript inverted-index to invalidate its
 * cache so freshly written or deleted messages are visible on the next
 * `conversation_search` call. The listener list is intentionally small
 * (one entry in practice: the transcript module) so a call is cheap.
 */
export function onMessagesMutated(listener: () => void): void {
  messageMutationListeners.add(listener);
}

const messageMutationListeners = new Set<() => void>();

export const db = {
  async get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return (await run<T | undefined>(store, "readonly", (s) => s.get(key) as IDBRequest<T | undefined>)) ?? undefined;
  },

  async put<T>(store: StoreName, value: T): Promise<void> {
    await run(store, "readwrite", (s) => s.put(value as unknown as object) as IDBRequest<IDBValidKey>);
    if (store === "messages") notifyMessagesMutated();
  },

  async delete(store: StoreName, key: IDBValidKey): Promise<void> {
    await run(store, "readwrite", (s) => s.delete(key) as unknown as IDBRequest<undefined>);
    if (store === "messages") notifyMessagesMutated();
  },

  /**
   * Delete every record in a store. Atomic per store (a single IDB `clear`),
   * and returns how many records were removed so a caller can report the
   * total. Re-running on an empty store clears nothing, so a sequence of
   * clears is safe to retry after a partial failure.
   */
  async clear(store: StoreName): Promise<number> {
    const removed = await run<number>(store, "readwrite", (s) => s.clear() as unknown as IDBRequest<number>);
    if (store === "messages") notifyMessagesMutated();
    return removed ?? 0;
  },

  async all<T>(store: StoreName): Promise<T[]> {
    return (await run<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>)) ?? [];
  },

  async byIndex<T>(store: StoreName, index: string, query: IDBValidKey | IDBKeyRange): Promise<T[]> {
    return openDatabase().then(
      (database) =>
        new Promise<T[]>((resolve, reject) => {
          const tx = database.transaction(store, "readonly");
          const request = tx.objectStore(store).index(index).getAll(query);
          request.onsuccess = () => resolve(request.result as T[]);
          request.onerror = () => reject(request.error ?? new Error("Index query failed."));
        })
    );
  }
};

export const chatStore = {
  async list(): Promise<Chat[]> {
    const chats = await db.all<Chat>("chats");
    return chats.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  },
  get: (id: string) => db.get<Chat>("chats", id),
  save: (chat: Chat) => db.put("chats", chat),
  async remove(id: string): Promise<void> {
    const messages = await chatStore.messages(id);
    await Promise.all(messages.map((message) => db.delete("messages", message.id)));
    await db.delete("chats", id);
  },
  async messages(chatId: string): Promise<Message[]> {
    const messages = await db.byIndex<Message>("messages", "chatSeq", IDBKeyRange.bound([chatId, 0], [chatId, Number.MAX_SAFE_INTEGER]));
    return messages.sort((a, b) => a.seq - b.seq);
  },
  async append(message: Message): Promise<void> {
    await db.put("messages", message);
    const chat = await chatStore.get(message.chatId);
    if (!chat) return;
    chat.updatedAt = Date.now();
    chat.messageCount += 1;
    await chatStore.save(chat);
  },
  async update(message: Message): Promise<void> {
    await db.put("messages", message);
  },
  async nextSeq(chatId: string): Promise<number> {
    const messages = await chatStore.messages(chatId);
    const last = messages.at(-1);
    return (last?.seq ?? 0) + 1;
  }
};

export const runStore = {
  save: (run: Run) => db.put("runs", run),
  get: (id: string) => db.get<Run>("runs", id),
  byChat: (chatId: string) => db.byIndex<Run>("runs", "chatId", chatId)
};

export const SETTINGS_KEY = "settings";

/** Generic row shape of the `kv` store: standing docs, plans, review cards, settings. */
export type KvRow = { key: string; value: unknown };

export const settingsStore = {
  async load(): Promise<Partial<Settings>> {
    const row = await db.get<{ key: string; value: Partial<Settings> }>("kv", SETTINGS_KEY);
    return row?.value ?? {};
  },
  async save(settings: Settings): Promise<void> {
    await db.put("kv", { key: SETTINGS_KEY, value: settings });
  }
};
