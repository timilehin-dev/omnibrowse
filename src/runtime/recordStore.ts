import { db } from "../lib/db";

/**
 * Small CRUD store for a family of records kept in the shared `kv` object
 * store under one prefix. Watches and triggers share the same shape — list
 * every row, read/overwrite one, toggle it and delete it — so the prefix
 * convention (`prefix + id`) lives in one place.
 *
 * The record is stored unchanged: the caller owns its fields, defaults and
 * migrations. This module only owns the key, the row envelope and the lookup.
 */

export type RecordStoreOptions<T> = {
  /** Generates ids for new records. Exposed as `newId()` on the store. */
  id?: () => string;
  /** Ordering applied by `list`, before `limit`. */
  sort?: (a: T, b: T) => number;
  /** Maximum number of rows returned by `list`. */
  limit?: number;
};

export type RecordStore<T extends { id: string }> = {
  list: () => Promise<T[]>;
  get: (id: string) => Promise<T | undefined>;
  put: (record: T) => Promise<T>;
  delete: (id: string) => Promise<void>;
  update: (id: string, fn: (record: T) => T | void | Promise<T | void>) => Promise<T | undefined>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  newId: () => string;
};

/** The UUID-with-short-fallback id shape used by watches and triggers. */
export function newRecordId(fallbackPrefix = ""): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${fallbackPrefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function recordStore<T extends { id: string }>(
  prefix: string,
  options: RecordStoreOptions<T> = {}
): RecordStore<T> {
  const keyFor = (id: string) => `${prefix}${id}`;
  const newId = options.id ?? (() => newRecordId());

  async function list(): Promise<T[]> {
    const rows = await db.all<{ key: string; value: T }>("kv");
    const records = rows.filter((row) => row.key.startsWith(prefix)).map((row) => row.value);
    if (options.sort) records.sort(options.sort);
    if (options.limit === undefined) return records;
    return records.slice(0, Math.max(0, options.limit));
  }

  async function get(id: string): Promise<T | undefined> {
    const row = await db.get<{ key: string; value: T }>("kv", keyFor(id));
    return row?.value;
  }

  async function put(record: T): Promise<T> {
    await db.put("kv", { key: keyFor(record.id), value: record });
    return record;
  }

  async function remove(id: string): Promise<void> {
    await db.delete("kv", keyFor(id));
  }

  async function update(
    id: string,
    fn: (record: T) => T | void | Promise<T | void>
  ): Promise<T | undefined> {
    const record = await get(id);
    if (!record) return undefined;
    const next = (await fn(record)) ?? record;
    await put(next);
    return next;
  }

  async function setEnabled(id: string, enabled: boolean): Promise<void> {
    await update(id, (record) => {
      Object.assign(record, { enabled });
    });
  }

  return { list, get, put, delete: remove, update, setEnabled, newId };
}
