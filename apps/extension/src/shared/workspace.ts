import { normalizeWorkspacePath } from "./workspace-path";

export type WorkspaceDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission(options: { mode: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission(options: { mode: "read" | "readwrite" }): Promise<PermissionState>;
  values(): AsyncIterableIterator<FileSystemHandle>;
};

const DB_NAME = "omnibrowse-workspace";
const STORE_NAME = "handles";
const ROOT_KEY = "selected-root";
export const MAX_WORKSPACE_FILE_BYTES = 1_000_000;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open workspace storage."));
  });
}

export async function saveWorkspaceRoot(handle: WorkspaceDirectoryHandle): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(handle, ROOT_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not save the workspace folder."));
    });
  } finally { db.close(); }
}

export async function getWorkspaceRoot(): Promise<WorkspaceDirectoryHandle> {
  const db = await openDatabase();
  try {
    return await new Promise<WorkspaceDirectoryHandle>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(ROOT_KEY);
      request.onsuccess = () => request.result ? resolve(request.result as WorkspaceDirectoryHandle) : reject(new Error("Choose a workspace folder in OmniBrowse settings first."));
      request.onerror = () => reject(request.error ?? new Error("Could not read the selected workspace folder."));
    });
  } finally { db.close(); }
}

export async function getWorkspaceStatus(): Promise<{ selected: boolean; name?: string; permission?: PermissionState }> {
  try {
    const root = await getWorkspaceRoot();
    const permission = await root.queryPermission({ mode: "readwrite" });
    return { selected: true, name: root.name, permission };
  } catch { return { selected: false }; }
}

export async function requestWorkspacePermission(): Promise<PermissionState> {
  const root = await getWorkspaceRoot();
  return root.requestPermission({ mode: "readwrite" });
}

async function requirePermission(mode: "read" | "readwrite"): Promise<WorkspaceDirectoryHandle> {
  const root = await getWorkspaceRoot();
  const permission = await root.queryPermission({ mode });
  if (permission !== "granted") throw new Error("Workspace access is not currently granted. Re-authorize the selected folder in OmniBrowse settings.");
  return root;
}

async function resolveDirectory(root: WorkspaceDirectoryHandle, path: string, create = false): Promise<WorkspaceDirectoryHandle> {
  let current: WorkspaceDirectoryHandle = root;
  if (!path) return current;
  for (const segment of path.split("/")) current = await current.getDirectoryHandle(segment, { create }) as WorkspaceDirectoryHandle;
  return current;
}

async function resolveParent(root: WorkspaceDirectoryHandle, path: string, createParents = false): Promise<{ parent: WorkspaceDirectoryHandle; name: string }> {
  const normalized = normalizeWorkspacePath(path);
  const segments = normalized.split("/");
  const name = segments.pop()!;
  const parent = await resolveDirectory(root, segments.join("/"), createParents);
  return { parent, name };
}

export async function listWorkspaceFiles(path = ""): Promise<Array<{ name: string; path: string; kind: "file" | "directory"; size?: number; lastModified?: number }>> {
  const normalized = normalizeWorkspacePath(path, true);
  const root = await requirePermission("read");
  const directory = await resolveDirectory(root, normalized);
  const entries: Array<{ name: string; path: string; kind: "file" | "directory"; size?: number; lastModified?: number }> = [];
  for await (const entry of directory.values()) {
    if (entries.length >= 200) break;
    if (entry.kind === "file") {
      const file = await (entry as FileSystemFileHandle).getFile();
      entries.push({ name: entry.name, path: normalized ? normalized + "/" + entry.name : entry.name, kind: "file", size: file.size, lastModified: file.lastModified });
    } else entries.push({ name: entry.name, path: normalized ? normalized + "/" + entry.name : entry.name, kind: "directory" });
  }
  return entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

export async function readWorkspaceFile(path: string): Promise<{ path: string; content: string; size: number; lastModified: number }> {
  const normalized = normalizeWorkspacePath(path);
  const root = await requirePermission("read");
  const { parent, name } = await resolveParent(root, normalized);
  const file = await (await parent.getFileHandle(name)).getFile();
  if (file.size > MAX_WORKSPACE_FILE_BYTES) throw new Error("This file exceeds the 1 MB text-read limit.");
  const content = await file.text();
  if (content.includes("\0")) throw new Error("This appears to be a binary file. Only UTF-8 text files can be read by the workspace tool.");
  return { path: normalized, content, size: file.size, lastModified: file.lastModified };
}

export async function writeWorkspaceFile(path: string, content: string): Promise<{ path: string; size: number; lastModified: number }> {
  const normalized = normalizeWorkspacePath(path);
  if (typeof content !== "string" || new TextEncoder().encode(content).byteLength > MAX_WORKSPACE_FILE_BYTES) throw new Error("Workspace writes are limited to 1 MB of UTF-8 text.");
  const root = await requirePermission("readwrite");
  const { parent, name } = await resolveParent(root, normalized);
  const handle = await parent.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try { await writable.write(content); await writable.close(); }
  catch (error) { await writable.abort().catch(() => undefined); throw error; }
  const file = await handle.getFile();
  return { path: normalized, size: file.size, lastModified: file.lastModified };
}

export async function createWorkspaceDirectory(path: string): Promise<{ path: string; created: true }> {
  const normalized = normalizeWorkspacePath(path);
  const root = await requirePermission("readwrite");
  await resolveDirectory(root, normalized, true);
  return { path: normalized, created: true };
}

export async function deleteWorkspaceFile(path: string): Promise<{ path: string; deleted: true }> {
  const normalized = normalizeWorkspacePath(path);
  const root = await requirePermission("readwrite");
  const { parent, name } = await resolveParent(root, normalized);
  await parent.getFileHandle(name);
  await parent.removeEntry(name);
  return { path: normalized, deleted: true };
}
