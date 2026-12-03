import type { DatasetInfo, MarketArchiveSummary, TickRecord } from '../types/quant';

export interface UserDatasetEntry {
  symbol: string;
  dataset: DatasetInfo;
  ticks: TickRecord[];
  updatedAt: number;
}

export interface LoadUserDatasetsResult {
  ok: boolean;
  entries: UserDatasetEntry[];
  corruptSymbols: string[];
  error?: string;
  errorCode?: 'INVALID_UID' | 'UNAVAILABLE' | 'READ_FAILED' | 'CORRUPT_DATA';
}

export interface MutateUserDatasetResult {
  ok: boolean;
  error?: string;
  errorCode?: 'INVALID_INPUT' | 'UNAVAILABLE' | 'QUOTA_EXCEEDED' | 'ABORTED' | 'WRITE_FAILED';
}

const STORE_NAME = 'datasets';
const DB_VERSION = 1;

function getIndexedDbFactory(): IDBFactory | null {
  if (typeof globalThis === 'undefined') return null;
  const candidate = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  return candidate ?? null;
}

function classifyStorageError(err: unknown, fallbackMessage: string): {
  error: string;
  errorCode: 'QUOTA_EXCEEDED' | 'ABORTED' | 'WRITE_FAILED';
} {
  const name =
    err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
  const msg = err instanceof Error ? err.message : err ? String(err) : fallbackMessage;
  const lower = `${name} ${msg}`.toLowerCase();
  if (lower.includes('quota') || lower.includes('quotaexceeded')) {
    return {
      error: 'Browser IndexedDB quota exceeded while caching dataset locally.',
      errorCode: 'QUOTA_EXCEEDED',
    };
  }
  if (lower.includes('abort')) {
    return {
      error: msg || 'IndexedDB transaction aborted before completion.',
      errorCode: 'ABORTED',
    };
  }
  return {
    error: msg || fallbackMessage,
    errorCode: 'WRITE_FAILED',
  };
}

function isValidTickSample(tick: unknown): tick is TickRecord {
  if (!tick || typeof tick !== 'object') return false;
  const t = tick as Partial<TickRecord>;
  return (
    typeof t.timestampUtc === 'number' &&
    Number.isFinite(t.timestampUtc) &&
    t.timestampUtc > 0 &&
    typeof t.bid === 'number' &&
    Number.isFinite(t.bid) &&
    t.bid > 0 &&
    typeof t.ask === 'number' &&
    Number.isFinite(t.ask) &&
    t.ask >= t.bid &&
    typeof t.volume === 'number' &&
    Number.isFinite(t.volume) &&
    t.volume >= 0
  );
}

function isValidStoredEntry(row: unknown): row is UserDatasetEntry {
  if (!row || typeof row !== 'object') return false;
  const candidate = row as Partial<UserDatasetEntry>;
  if (typeof candidate.symbol !== 'string' || !candidate.symbol.trim()) return false;
  if (!candidate.dataset || typeof candidate.dataset !== 'object') return false;
  if (
    typeof candidate.dataset.symbol !== 'string' ||
    !candidate.dataset.symbol.trim() ||
    typeof candidate.dataset.provider !== 'string' ||
    !candidate.dataset.instrumentSpec
  ) {
    return false;
  }
  if (!Array.isArray(candidate.ticks) || candidate.ticks.length === 0) return false;
  const first = candidate.ticks[0];
  const mid = candidate.ticks[Math.floor(candidate.ticks.length / 2)];
  const last = candidate.ticks[candidate.ticks.length - 1];
  return isValidTickSample(first) && isValidTickSample(mid) && isValidTickSample(last);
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
    req.onblocked = () => reject(new Error('IndexedDB open request was blocked.'));
  });
}

export async function loadUserDatasetEntries(uid: string): Promise<LoadUserDatasetsResult> {
  if (!uid || !uid.trim()) {
    return {
      ok: false,
      entries: [],
      corruptSymbols: [],
      error: 'Missing user ID for local dataset cache.',
      errorCode: 'INVALID_UID',
    };
  }
  if (!getIndexedDbFactory()) {
    return {
      ok: false,
      entries: [],
      corruptSymbols: [],
      error: 'Browser IndexedDB storage is unavailable in this environment.',
      errorCode: 'UNAVAILABLE',
    };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      let settled = false;
      let resultRows: unknown[] = [];
      const tx = db!.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();

      req.onsuccess = () => {
        resultRows = Array.isArray(req.result) ? req.result : [];
      };
      req.onerror = () => {
        if (!settled) {
          settled = true;
          reject(req.error ?? new Error('Failed to read persisted datasets from IndexedDB.'));
        }
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve(resultRows);
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB read transaction aborted.'));
        }
      };
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB read transaction failed.'));
        }
      };
    });

    const validEntries: UserDatasetEntry[] = [];
    const corruptSymbols: string[] = [];
    rows.forEach((raw, idx) => {
      if (isValidStoredEntry(raw)) {
        validEntries.push({
          ...raw,
          dataset: {
            ...raw.dataset,
            storageScope: raw.dataset.storageScope || 'browser_cached',
          },
        });
      } else {
        const sym =
          raw && typeof raw === 'object' && 'symbol' in raw && typeof (raw as { symbol?: unknown }).symbol === 'string'
            ? (raw as { symbol: string }).symbol
            : `record#${idx + 1}`;
        corruptSymbols.push(sym);
      }
    });

    if (corruptSymbols.length > 0) {
      return {
        ok: false,
        entries: validEntries,
        corruptSymbols,
        error: `Skipped ${corruptSymbols.length} corrupt cached dataset record(s): ${corruptSymbols.slice(0, 3).join(', ')}.`,
        errorCode: 'CORRUPT_DATA',
      };
    }

    return {
      ok: true,
      entries: validEntries,
      corruptSymbols: [],
    };
  } catch (err) {
    return {
      ok: false,
      entries: [],
      corruptSymbols: [],
      error: err instanceof Error ? err.message : 'Unable to read datasets from browser storage.',
      errorCode: 'READ_FAILED',
    };
  } finally {
    db?.close();
  }
}

export async function saveUserDatasetEntry(
  uid: string,
  entry: UserDatasetEntry
): Promise<MutateUserDatasetResult> {
  if (!uid || !uid.trim() || !entry?.symbol || !entry?.dataset || !Array.isArray(entry.ticks)) {
    return {
      ok: false,
      error: 'Missing user ID or invalid dataset payload.',
      errorCode: 'INVALID_INPUT',
    };
  }
  if (!getIndexedDbFactory()) {
    return {
      ok: false,
      error: 'Browser IndexedDB storage is unavailable.',
      errorCode: 'UNAVAILABLE',
    };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(entry);
      req.onerror = () => {
        if (!settled) {
          settled = true;
          reject(req.error ?? new Error('IndexedDB write rejected.'));
        }
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
        }
      };
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB transaction failed.'));
        }
      };
    });
    return { ok: true };
  } catch (err) {
    const classified = classifyStorageError(err, 'Unable to save dataset to browser storage.');
    return {
      ok: false,
      error: classified.error,
      errorCode: classified.errorCode,
    };
  } finally {
    db?.close();
  }
}

export async function deleteUserDatasetEntry(
  uid: string,
  symbol: string
): Promise<MutateUserDatasetResult> {
  if (!uid || !uid.trim() || !symbol || !symbol.trim()) {
    return {
      ok: false,
      error: 'Missing user ID or symbol.',
      errorCode: 'INVALID_INPUT',
    };
  }
  if (!getIndexedDbFactory()) {
    return {
      ok: false,
      error: 'Browser IndexedDB storage is unavailable.',
      errorCode: 'UNAVAILABLE',
    };
  }
  let db: IDBDatabase | null = null;
  try {
    db = await openUserDb(uid);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(symbol);
      req.onerror = () => {
        if (!settled) {
          settled = true;
          reject(req.error ?? new Error('IndexedDB delete failed.'));
        }
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB delete transaction aborted.'));
        }
      };
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB delete transaction failed.'));
        }
      };
    });
    return { ok: true };
  } catch (err) {
    const classified = classifyStorageError(err, 'Unable to delete local dataset override.');
    return {
      ok: false,
      error: classified.error,
      errorCode: classified.errorCode,
    };
  } finally {
    db?.close();
  }
}

/**
 * Pure merge helper combining baseline preset datasets, cloud market archives,
 * and a user's personal cloud / browser-cached CSV / live-synced dataset overrides.
 */
export function mergeDatasetsWithUserOverrides(params: {
  presets: DatasetInfo[];
  cloudArchives: MarketArchiveSummary[];
  userEntries: UserDatasetEntry[];
  cloudUserDatasets?: DatasetInfo[];
  archiveToDataset: (arc: MarketArchiveSummary) => DatasetInfo;
}): {
  datasets: DatasetInfo[];
  ticksBySymbol: Record<string, TickRecord[]>;
} {
  const { presets, cloudArchives, userEntries, cloudUserDatasets = [], archiveToDataset } = params;
  const archiveDsBySymbol = new Map<string, DatasetInfo>();
  for (const arc of cloudArchives) {
    archiveDsBySymbol.set(arc.symbol, {
      ...archiveToDataset(arc),
      storageScope: 'shared_archive',
    });
  }

  const basePresets = presets.map(
    (d) =>
      archiveDsBySymbol.get(d.symbol) ?? {
        ...d,
        storageScope: d.storageScope || 'synthetic_preset',
      }
  );
  const seen = new Set(basePresets.map((d) => d.symbol));
  const extraArchives = Array.from(archiveDsBySymbol.values()).filter((d) => !seen.has(d.symbol));
  let merged = [...basePresets, ...extraArchives];

  const applyDatasetOverride = (nextDs: DatasetInfo) => {
    const sym = nextDs.symbol.toUpperCase();
    if (merged.some((d) => d.symbol === sym)) {
      merged = merged.map((d) => (d.symbol === sym ? nextDs : d));
    } else {
      merged = [...merged, nextDs];
    }
  };

  // Authoritative personal cloud manifests come first so they appear across devices even before local cache hydration
  for (const cloudDs of cloudUserDatasets) {
    if (!cloudDs?.symbol) continue;
    applyDatasetOverride({
      ...cloudDs,
      storageScope: 'cloud_persisted',
    });
  }

  const ticksBySymbol: Record<string, TickRecord[]> = {};
  for (const entry of userEntries) {
    if (!entry?.symbol || !entry.dataset) continue;
    const sym = entry.symbol.toUpperCase();
    ticksBySymbol[sym] = entry.ticks;
    const cloudCounterpart = cloudUserDatasets.find((d) => d.symbol.toUpperCase() === sym);
    const resolvedScope =
      entry.dataset.storageScope === 'cloud_persisted' || cloudCounterpart
        ? 'cloud_persisted'
        : entry.dataset.storageScope || 'browser_cached';
    applyDatasetOverride({
      ...entry.dataset,
      storageScope: resolvedScope,
      ...(cloudCounterpart?.cloudChunkCount ? { cloudChunkCount: cloudCounterpart.cloudChunkCount } : {}),
    });
  }

  return { datasets: merged, ticksBySymbol };
}
