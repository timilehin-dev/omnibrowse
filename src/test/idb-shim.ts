/**
 * A minimal in-memory IndexedDB shim, just enough to run the OmniBrowse `db`
 * layer under Node for tests. It implements the exact surface `src/lib/db.ts`
 * touches: open (with onupgradeneeded), object stores with keyPath, and
 * index().getAll for exact and range queries.
 *
 * It is deliberately not a general engine — only what the memory-store tests
 * need. Each install gets a fresh, isolated store set.
 */

type IndexKey = string | number | Array<string | number> | null;

type IndexDef = { keyPath: string | string[]; entries: Array<{ primary: string; key: IndexKey; value: unknown }> };
type ObjectStoreDef = {
  keyPath: string;
  records: Map<string, unknown>;
  indexes: Map<string, IndexDef>;
};

function indexKeyOf(value: unknown, keyPath: string | string[]): IndexKey {
  const record = value as Record<string, unknown>;
  if (Array.isArray(keyPath)) return keyPath.map((field) => record[field]);
  return record[keyPath];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.every((item, i) => item === b[i]);
  }
  return false;
}

/** Per-element ordering for composite (array) keys; -1/0/1. */
function compareKeys(a: IndexKey, b: IndexKey): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i += 1) {
      const left = a[i];
      const right = b[i];
      if (left === right) continue;
      if (left === undefined) return -1;
      if (right === undefined) return 1;
      if (left < right) return -1;
      if (left > right) return 1;
    }
    return 0;
  }
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  return a < b ? -1 : 1;
}

function rangeContains(key: IndexKey, range: { lower?: IndexKey; upper?: IndexKey; includeLower?: boolean; includeUpper?: boolean }): boolean {
  if (range.lower != null) {
    const cmp = compareKeys(key, range.lower);
    if (cmp < 0 || (cmp === 0 && range.includeLower === false)) return false;
  }
  if (range.upper != null) {
    const cmp = compareKeys(key, range.upper);
    if (cmp > 0 || (cmp === 0 && range.includeUpper === false)) return false;
  }
  return true;
}

function makeRequest() {
  const request = {
    result: undefined,
    error: null,
    onsuccess: null as null | (() => void),
    onerror: null as null | (() => void),
    _resolve(value: unknown) {
      this.result = value;
      queueMicrotask(() => this.onsuccess?.());
    },
    _reject(err: unknown) {
      this.error = err;
      queueMicrotask(() => this.onerror?.());
    }
  };
  return request;
}

function makeStoreApi(def: ObjectStoreDef) {
  function addToIndexes(value: unknown, primary: string): void {
    for (const index of def.indexes.values()) {
      index.entries = index.entries.filter((entry) => entry.primary !== primary);
      index.entries.push({ primary, key: indexKeyOf(value, index.keyPath), value });
    }
  }
  function removeFromIndexes(primary: string): void {
    for (const index of def.indexes.values()) {
      index.entries = index.entries.filter((entry) => entry.primary !== primary);
    }
  }

  const api = {
    get(key: string) {
      const request = makeRequest();
      request._resolve(def.records.get(key));
      return request;
    },
    put(value: unknown) {
      const request = makeRequest();
      const key = (value as Record<string, unknown>)[def.keyPath];
      const primary = String(key);
      if (def.records.has(primary)) removeFromIndexes(primary);
      def.records.set(primary, value);
      addToIndexes(value, primary);
      request._resolve(key);
      return request;
    },
    delete(key: string) {
      const request = makeRequest();
      const primary = String(key);
      if (def.records.has(primary)) {
        removeFromIndexes(primary);
        def.records.delete(primary);
      }
      request._resolve(undefined);
      return request;
    },
    getAll() {
      const request = makeRequest();
      request._resolve([...def.records.values()]);
      return request;
    },
    clear() {
      const request = makeRequest();
      const removed = def.records.size;
      def.records.clear();
      for (const index of def.indexes.values()) index.entries = [];
      request._resolve(removed);
      return request;
    },
    index(name: string) {
      const index = def.indexes.get(name);
      return {
        getAll(query: unknown) {
          const request = makeRequest();
          if (!index) {
            request._reject(new Error(`Unknown index ${name}`));
            return request;
          }
          const match = (key: IndexKey): boolean => {
            if (query == null) return true;
            if (typeof query === "string" || typeof query === "number") return key === query;
            const range = query as { type?: string; lower?: IndexKey; upper?: IndexKey; includeLower?: boolean; includeUpper?: boolean };
            if (range.type === "none") return false;
            if (range.type === "only") return deepEqual(key, range.lower);
            return rangeContains(key, range);
          };
          request._resolve(index.entries.filter((entry) => match(entry.key)).map((entry) => entry.value));
          return request;
        }
      };
    }
  };
  return api;
}

export function installIdbShim(): void {
  const stores = new Map<string, ObjectStoreDef>();

  const database = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore(name: string, options?: { keyPath?: string }) {
      const def: ObjectStoreDef = { keyPath: options?.keyPath ?? "id", records: new Map(), indexes: new Map() };
      const api = makeStoreApi(def);
      const withCreateIndex = api as typeof api & { createIndex: (name: string, keyPath: string | string[]) => void };
      withCreateIndex.createIndex = (indexName, keyPath) => {
        def.indexes.set(indexName, { keyPath, entries: [] });
      };
      stores.set(name, def);
      return withCreateIndex;
    },
    transaction(storeName: string, _mode: string) {
      const def = stores.get(storeName);
      if (!def) throw new Error(`No such store ${storeName}`);
      return { objectStore: () => makeStoreApi(def) };
    }
  };

  (globalThis as Record<string, unknown>).indexedDB = {
    open(_name: string, _version?: number) {
      const request = makeRequest() as ReturnType<typeof makeRequest> & {
        onupgradeneeded: null | (() => void);
        result: unknown;
      };
      request.onsuccess = null;
      request.error = null;
      // During onupgradeneeded the real IDBDatabase is request.result, so set it
      // up front — the store population mutates `database` in place.
      request.result = database;
      // Fire the upgrade (which populates the stores) then success, both after
      // the caller has attached its handlers.
      queueMicrotask(() => {
        const upgradeReq = request as unknown as { onupgradeneeded?: () => void };
        upgradeReq.onupgradeneeded?.();
      });
      queueMicrotask(() => {
        const successReq = request as unknown as { onsuccess?: () => void };
        successReq.onsuccess?.();
      });
      return request as unknown as ReturnType<typeof indexedDB.open>;
    }
  };

  (globalThis as Record<string, unknown>).IDBKeyRange = {
    bound(lower: unknown, upper: unknown) {
      return { type: "range", lower, upper, includeLower: true, includeUpper: true };
    },
    only(key: unknown) {
      return { type: "only", lower: key, upper: key };
    },
    min(lower: unknown) {
      return { type: "range", lower, upper: null, includeUpper: false };
    },
    max(upper: unknown) {
      return { type: "range", lower: null, upper, includeUpper: true };
    },
    none() {
      return { type: "none" };
    }
  };
}
