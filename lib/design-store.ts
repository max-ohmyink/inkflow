/**
 * The guest's saved designs, kept only in this browser's IndexedDB. There is no server database:
 * the server holds a finished job just long enough for the browser to download its images here.
 *
 * Two object stores:
 * - "designs": one record per request, keyed by job id (metadata, plus the finished job once ready).
 * - "files":   the image and SVG files of finished designs, keyed by `${jobId}/${index}/${kind}`.
 *
 * Where IndexedDB is missing (native app, tests), the same API works from memory for the session.
 */
import type { StencilJob } from "./stencil-client";

export type FileKind = "original" | "stencil" | "color" | "svg";

/** What a history entry stores. `job` is present once its files are saved on this device. */
export type DesignRecord<Saved> = {
  id: string;
  saved: Saved;
  /** Unix ms; newest first in the list. */
  savedAt: number;
  /** The finished job, with file URLs replaced by `local:` file keys. */
  job?: StencilJob;
};

const DB_NAME = "ai-tattoo";
const DB_VERSION = 1;
const DESIGNS = "designs";
const FILES = "files";

export const LOCAL_FILE_PREFIX = "local:";

export function fileKey(jobId: string, index: number, kind: FileKind): string {
  return `${jobId}/${index}/${kind}`;
}

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== "undefined" && indexedDB !== null;
  } catch {
    return false;
  }
}

let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DESIGNS))
          db.createObjectStore(DESIGNS, { keyPath: "id" });
        if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("indexeddb_blocked"));
    }).catch((error) => {
      opening = null;
      throw error;
    });
  }
  return opening;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("indexeddb_aborted"));
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// In-memory fallback for platforms without IndexedDB.
const memoryDesigns = new Map<string, DesignRecord<unknown>>();
const memoryFiles = new Map<string, Blob>();

/** Asks the browser not to clear this site's storage when space runs low (best effort). */
let persistAsked = false;
export function requestPersistentStorage(): void {
  if (persistAsked) return;
  persistAsked = true;
  try {
    void navigator?.storage?.persist?.().catch(() => undefined);
  } catch {
    // Not supported; the data is still stored, just as "best effort".
  }
}

export async function listDesigns<Saved>(): Promise<DesignRecord<Saved>[]> {
  let all: DesignRecord<Saved>[];
  if (!hasIndexedDb()) {
    all = [...memoryDesigns.values()] as DesignRecord<Saved>[];
  } else {
    const db = await openDb();
    const tx = db.transaction(DESIGNS, "readonly");
    all = (await result(
      tx.objectStore(DESIGNS).getAll(),
    )) as DesignRecord<Saved>[];
  }
  return all.sort((left, right) => right.savedAt - left.savedAt);
}

export async function getDesign<Saved>(
  id: string,
): Promise<DesignRecord<Saved> | undefined> {
  if (!hasIndexedDb())
    return memoryDesigns.get(id) as DesignRecord<Saved> | undefined;
  const db = await openDb();
  const tx = db.transaction(DESIGNS, "readonly");
  return (await result(tx.objectStore(DESIGNS).get(id))) as
    DesignRecord<Saved> | undefined;
}

export async function putDesign<Saved>(
  record: DesignRecord<Saved>,
): Promise<void> {
  if (!hasIndexedDb()) {
    memoryDesigns.set(record.id, record as DesignRecord<unknown>);
    return;
  }
  const db = await openDb();
  const tx = db.transaction(DESIGNS, "readwrite");
  tx.objectStore(DESIGNS).put(record);
  await done(tx);
}

/** Saves a finished job and all its files in one transaction, so a design is never half saved. */
export async function putFinishedDesign<Saved>(
  record: DesignRecord<Saved>,
  files: Map<string, Blob>,
): Promise<void> {
  if (!hasIndexedDb()) {
    for (const [key, blob] of files) memoryFiles.set(key, blob);
    memoryDesigns.set(record.id, record as DesignRecord<unknown>);
    return;
  }
  const db = await openDb();
  const tx = db.transaction([DESIGNS, FILES], "readwrite");
  const store = tx.objectStore(FILES);
  for (const [key, blob] of files) store.put(blob, key);
  tx.objectStore(DESIGNS).put(record);
  await done(tx);
}

export async function getFile(key: string): Promise<Blob | undefined> {
  if (!hasIndexedDb()) return memoryFiles.get(key);
  const db = await openDb();
  const tx = db.transaction(FILES, "readonly");
  return (await result(tx.objectStore(FILES).get(key))) as Blob | undefined;
}

/** Deletes designs and every file that belongs to them. */
export async function deleteDesigns(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const prefixes = ids.map((id) => `${id}/`);
  if (!hasIndexedDb()) {
    for (const id of ids) memoryDesigns.delete(id);
    for (const key of [...memoryFiles.keys()])
      if (prefixes.some((prefix) => key.startsWith(prefix)))
        memoryFiles.delete(key);
    return;
  }
  const db = await openDb();
  const tx = db.transaction([DESIGNS, FILES], "readwrite");
  const designs = tx.objectStore(DESIGNS);
  const files = tx.objectStore(FILES);
  for (const id of ids) {
    designs.delete(id);
    // Every file key of a job starts with "<id>/"; "<id>0" is the first key after that range.
    files.delete(IDBKeyRange.bound(`${id}/`, `${id}0`, false, true));
  }
  await done(tx);
}

export async function clearDesigns(): Promise<void> {
  if (!hasIndexedDb()) {
    memoryDesigns.clear();
    memoryFiles.clear();
    return;
  }
  const db = await openDb();
  const tx = db.transaction([DESIGNS, FILES], "readwrite");
  tx.objectStore(DESIGNS).clear();
  tx.objectStore(FILES).clear();
  await done(tx);
}

/** Test helper: forgets the in-memory fallback. */
export function resetMemoryDesignStore(): void {
  memoryDesigns.clear();
  memoryFiles.clear();
}
