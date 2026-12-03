import type { DatasetInfo, MarketArchiveSummary, TickRecord } from '../types/quant';

export interface UserDatasetEntry {
  symbol: string;
  dataset: DatasetInfo;
  ticks: TickRecord[];
  updatedAt: number;
}

const STORE_NAME = 'datasets';
const DB_VERSION = 1;

function getIndexedDbFactory(): IDBFactory | null {
  if (typeof globalThis === 'undefined') return null;
  const candidate = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  return candidate ?? null;
}

function openUserDb(uid: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb = getIndexedDbFactory();
    if (!idb) {
      reject(new Error('IndexedDB is unavailable in this environment.'));
      return;
    }
    const cleanUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const req = idb.open(`mevo_user_datasets_${cleanUid}`, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'symbol' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB store.'));
  });
}

export async function loadUserDatasetEntries(uid: string): Promise<UserDatasetEntry[]> {
  if (!uid || !getIndexedDbFactory()) return [];
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    return await new Promise<UserDatasetEntry[]>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as UserDatasetEntry[]) : [];
        resolve(rows.filter((r) => Boolean(r?.symbol && r?.dataset && Array.isArray(r?.ticks))));
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to read persisted datasets.'));
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export async function saveUserDatasetEntry(
  uid: string,
  entry: UserDatasetEntry
): Promise<{ ok: boolean; error?: string }> {
  if (!uid) return { ok: false, error: 'Missing user ID.' };
  if (!getIndexedDbFactory()) {
    return { ok: false, error: 'Browser IndexedDB storage is unavailable.' };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(entry);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('IndexedDB write rejected.'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to save dataset to browser storage.',
    };
  } finally {
    db?.close();
  }
}

export async function deleteUserDatasetEntry(
  uid: string,
  symbol: string
): Promise<{ ok: boolean; error?: string }> {
  if (!uid) return { ok: false, error: 'Missing user ID.' };
  if (!getIndexedDbFactory()) return { ok: true };
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(symbol);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('IndexedDB delete failed.'));
    });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to delete local dataset override.',
    };
  } finally {
    db?.close();
  }
}

/**
 * Pure merge helper combining baseline preset datasets, cloud market archives,
 * and a user's personal persisted CSV / live-synced dataset overrides.
 */
export function mergeDatasetsWithUserOverrides(params: {
  presets: DatasetInfo[];
  cloudArchives: MarketArchiveSummary[];
  userEntries: UserDatasetEntry[];
  archiveToDataset: (arc: MarketArchiveSummary) => DatasetInfo;
}): {
  datasets: DatasetInfo[];
  ticksBySymbol: Record<string, TickRecord[]>;
} {
  const { presets, cloudArchives, userEntries, archiveToDataset } = params;
  const archiveDsBySymbol = new Map<string, DatasetInfo>();
  for (const arc of cloudArchives) {
    archiveDsBySymbol.set(arc.symbol, archiveToDataset(arc));
  }

  const basePresets = presets.map((d) => archiveDsBySymbol.get(d.symbol) ?? d);
  const seen = new Set(basePresets.map((d) => d.symbol));
  const extraArchives = Array.from(archiveDsBySymbol.values()).filter((d) => !seen.has(d.symbol));
  let merged = [...basePresets, ...extraArchives];

  const ticksBySymbol: Record<string, TickRecord[]> = {};
  for (const entry of userEntries) {
    if (!entry?.symbol || !entry.dataset) continue;
    const sym = entry.symbol.toUpperCase();
    ticksBySymbol[sym] = entry.ticks;
    if (merged.some((d) => d.symbol === sym)) {
      merged = merged.map((d) => (d.symbol === sym ? entry.dataset : d));
    } else {
      merged = [...merged, entry.dataset];
    }
  }

  return { datasets: merged, ticksBySymbol };
}
