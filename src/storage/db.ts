/**
 * IndexedDB storage (usable from window and worker):
 *  - `features`: per-frame visual fingerprints keyed by [jobKey, frameIndex] (resumable analysis)
 *  - `results`:  finished analysis results keyed by jobKey (instant re-open)
 *  - `history`:  processing history entries
 */
import type { AnalysisResult, FrameFeatures } from '../engine/types';

const DB_NAME = 'r1-loop-detector';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('features')) db.createObjectStore('features');
      if (!db.objectStoreNames.contains('results')) db.createObjectStore('results');
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => (dbPromise = null));
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        const r = fn(s);
        t.oncomplete = () => resolve(r ? (r as IDBRequest<T>).result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export async function getFeatures(jobKey: string, indices: number[]): Promise<(FrameFeatures | undefined)[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const t = db.transaction('features', 'readonly');
      const s = t.objectStore('features');
      const out: (FrameFeatures | undefined)[] = new Array(indices.length);
      indices.forEach((i, k) => {
        const r = s.get(`${jobKey}|${i}`);
        r.onsuccess = () => (out[k] = r.result as FrameFeatures | undefined);
      });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
    });
  } catch {
    return indices.map(() => undefined);
  }
}

export async function putFeatures(jobKey: string, list: FrameFeatures[]): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction('features', 'readwrite');
      const s = t.objectStore('features');
      for (const f of list) s.put(f, `${jobKey}|${f.frameIndex}`);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    /* quota exceeded or unavailable: caching is best-effort */
  }
}

/** Removes cached fingerprints of all jobs except the most recent `keep` job keys. */
export async function pruneFeatures(keepKeys: string[]): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction('features', 'readwrite');
      const s = t.objectStore('features');
      const req = s.openKeyCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const key = String(c.key);
        if (!keepKeys.some((k) => key.startsWith(k + '|'))) s.delete(c.key);
        c.continue();
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } catch {
    /* ignore */
  }
}

export async function saveResult(jobKey: string, result: AnalysisResult): Promise<void> {
  try {
    await tx('results', 'readwrite', (s) => s.put(result, jobKey));
  } catch {
    /* ignore */
  }
}

export async function loadResult(jobKey: string): Promise<AnalysisResult | undefined> {
  try {
    return (await tx<AnalysisResult>('results', 'readonly', (s) => s.get(jobKey))) ?? undefined;
  } catch {
    return undefined;
  }
}

export interface HistoryEntry {
  id: string;
  jobKey: string;
  fileName: string;
  fileSize: number;
  date: number;
  mode: string;
  duration: number;
  counts: { video: number; audio: number; combined: number };
  best?: { stream: string; start: number; end: number; score: number };
  ms: number;
}

export async function addHistory(e: HistoryEntry): Promise<void> {
  try {
    await tx('history', 'readwrite', (s) => s.put(e));
  } catch {
    /* ignore */
  }
}

export async function listHistory(): Promise<HistoryEntry[]> {
  try {
    const all = (await tx<HistoryEntry[]>('history', 'readonly', (s) => s.getAll())) ?? [];
    return all.sort((a, b) => b.date - a.date);
  } catch {
    return [];
  }
}

export async function clearAll(): Promise<void> {
  try {
    await tx('features', 'readwrite', (s) => s.clear());
    await tx('results', 'readwrite', (s) => s.clear());
    await tx('history', 'readwrite', (s) => s.clear());
  } catch {
    /* ignore */
  }
}

export async function deleteHistory(id: string): Promise<void> {
  try {
    await tx('history', 'readwrite', (s) => s.delete(id));
  } catch {
    /* ignore */
  }
}

/** Storage estimate (bytes) if supported. */
export async function storageEstimate(): Promise<{ usage: number; quota: number } | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
}
