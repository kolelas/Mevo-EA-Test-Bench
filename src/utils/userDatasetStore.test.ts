import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteUserDatasetEntry,
  loadUserDatasetEntries,
  saveUserDatasetEntry,
  type UserDatasetEntry,
} from './userDatasetStore';
import { PRESET_DATASETS } from '../engine/presets';
import type { TickRecord } from '../types/quant';

type Handler = ((ev?: unknown) => void) | null;

function createMockIndexedDb(options?: {
  initialRows?: unknown[];
  putError?: Error | DOMException | null;
  abortOnPut?: boolean;
  abortOnDelete?: boolean;
  failDeleteError?: Error | DOMException | null;
  delayCompleteMs?: number;
  trace?: string[];
}): { factory: IDBFactory; rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  for (const r of options?.initialRows || []) {
    if (r && typeof r === 'object' && 'symbol' in r) {
      rows.set(String((r as { symbol: unknown }).symbol), r);
    }
  }
  const trace = options?.trace;

  const factory = {
    open(_name: string, _version?: number) {
      const openReq: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null as Handler,
        onsuccess: null as Handler,
        onerror: null as Handler,
        onblocked: null as Handler,
      };
      const storeNames = new Set<string>();
      const db = {
        objectStoreNames: {
          contains: (s: string) => storeNames.has(s),
        },
        createObjectStore: (s: string) => {
          storeNames.add(s);
          return {};
        },
        close: () => {
          trace?.push('db.close');
        },
        transaction(_store: string, _mode: 'readonly' | 'readwrite') {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null as Handler,
            onabort: null as Handler,
            onerror: null as Handler,
            objectStore() {
              return {
                getAll() {
                  const req: Record<string, unknown> = {
                    result: Array.from(rows.values()),
                    error: null,
                    onsuccess: null as Handler,
                    onerror: null as Handler,
                  };
                  queueMicrotask(() => {
                    (req.onsuccess as Handler)?.();
                    trace?.push('getAll.onsuccess');
                    setTimeout(() => {
                      trace?.push('read.tx.oncomplete');
                      (tx.oncomplete as Handler)?.();
                    }, options?.delayCompleteMs ?? 0);
                  });
                  return req;
                },
                put(entry: UserDatasetEntry) {
                  const req: Record<string, unknown> = {
                    result: entry.symbol,
                    error: null,
                    onsuccess: null as Handler,
                    onerror: null as Handler,
                  };
                  queueMicrotask(() => {
                    if (options?.putError) {
                      req.error = options.putError;
                      trace?.push('put.onerror');
                      (req.onerror as Handler)?.();
                      return;
                    }
                    (req.onsuccess as Handler)?.();
                    trace?.push('put.onsuccess');
                    if (options?.abortOnPut) {
                      tx.error = new Error('Simulated transaction abort before commit');
                      trace?.push('put.tx.onabort');
                      (tx.onabort as Handler)?.();
                      return;
                    }
                    rows.set(entry.symbol, entry);
                    setTimeout(() => {
                      trace?.push('put.tx.oncomplete');
                      (tx.oncomplete as Handler)?.();
                    }, options?.delayCompleteMs ?? 0);
                  });
                  return req;
                },
                delete(symbol: string) {
                  const req: Record<string, unknown> = {
                    result: undefined,
                    error: null,
                    onsuccess: null as Handler,
                    onerror: null as Handler,
                  };
                  queueMicrotask(() => {
                    if (options?.failDeleteError) {
                      req.error = options.failDeleteError;
                      trace?.push('delete.onerror');
                      (req.onerror as Handler)?.();
                      return;
                    }
                    (req.onsuccess as Handler)?.();
                    trace?.push('delete.onsuccess');
                    if (options?.abortOnDelete) {
                      tx.error = new Error('Simulated delete abort');
                      trace?.push('delete.tx.onabort');
                      (tx.onabort as Handler)?.();
                      return;
                    }
                    rows.delete(symbol);
                    setTimeout(() => {
                      trace?.push('delete.tx.oncomplete');
                      (tx.oncomplete as Handler)?.();
                    }, options?.delayCompleteMs ?? 0);
                  });
                  return req;
                },
              };
            },
          };
          return tx;
        },
      };

      queueMicrotask(() => {
        openReq.result = db;
        (openReq.onupgradeneeded as Handler)?.();
        (openReq.onsuccess as Handler)?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  };

  return { factory: factory as unknown as IDBFactory, rows };
}

function sampleEntry(symbol = 'EURUSD_CSV'): UserDatasetEntry {
  const ticks: TickRecord[] = [
    {
      timestampUtc: Date.UTC(2025, 0, 2, 10, 0),
      symbol,
      bid: 1.09,
      ask: 1.0902,
      volume: 1,
      flags: 'BID_ASK',
      quoteProvenance: 'authentic_bid_ask',
      source: 'Broker CSV',
      qualityStatus: 'valid',
    },
  ];
  return {
    symbol,
    dataset: {
      ...PRESET_DATASETS[0],
      symbol,
      name: `${symbol} Uploaded`,
      provenanceType: 'uploaded',
      quoteProvenance: 'authentic_bid_ask',
      storageScope: 'browser_cached',
      isSynthetic: false,
      tickCount: 1,
    },
    ticks,
    updatedAt: 1_700_000_000_000,
  };
}

test('userDatasetStore: resolves writes strictly on tx.oncomplete, reads back, and deletes cleanly', async () => {
  const trace: string[] = [];
  const { factory, rows } = createMockIndexedDb({ delayCompleteMs: 15, trace });
  const prev = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  (globalThis as { indexedDB?: IDBFactory }).indexedDB = factory;

  try {
    const saveRes = await saveUserDatasetEntry('uid_1', sampleEntry('EURUSD_CSV'));
    assert.equal(saveRes.ok, true);
    assert.deepEqual(trace.slice(0, 2), ['put.onsuccess', 'put.tx.oncomplete']);
    assert.equal(rows.size, 1);

    const loadRes = await loadUserDatasetEntries('uid_1');
    assert.equal(loadRes.ok, true);
    assert.equal(loadRes.entries.length, 1);
    assert.equal(loadRes.entries[0].symbol, 'EURUSD_CSV');
    assert.equal(loadRes.entries[0].dataset.storageScope, 'browser_cached');

    const delRes = await deleteUserDatasetEntry('uid_1', 'EURUSD_CSV');
    assert.equal(delRes.ok, true);
    assert.equal(rows.size, 0);
  } finally {
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = prev;
  }
});

test('userDatasetStore: surfaces QuotaExceededError, tx.onabort, corrupt records, and delete failures honestly', async () => {
  const prev = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  try {
    // 1. QuotaExceededError
    const quotaErr = new Error('Storage quota exceeded');
    quotaErr.name = 'QuotaExceededError';
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = createMockIndexedDb({
      putError: quotaErr,
    }).factory;
    const qRes = await saveUserDatasetEntry('uid_1', sampleEntry('XAUUSD_CSV'));
    assert.equal(qRes.ok, false);
    assert.equal(qRes.errorCode, 'QUOTA_EXCEEDED');

    // 2. Transaction abort before commit
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = createMockIndexedDb({
      abortOnPut: true,
    }).factory;
    const abortRes = await saveUserDatasetEntry('uid_1', sampleEntry('XAUUSD_CSV'));
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.errorCode, 'ABORTED');

    // 3. Delete abort/failure
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = createMockIndexedDb({
      abortOnDelete: true,
    }).factory;
    const delAbort = await deleteUserDatasetEntry('uid_1', 'XAUUSD_CSV');
    assert.equal(delAbort.ok, false);
    assert.equal(delAbort.errorCode, 'ABORTED');

    // 4. Corrupt stored entry alongside a valid entry
    const valid = sampleEntry('VALID_SYM');
    const corrupt = {
      symbol: 'CORRUPT_SYM',
      dataset: { symbol: 'CORRUPT_SYM', provider: 'Broken', instrumentSpec: PRESET_DATASETS[0].instrumentSpec },
      ticks: [{ timestampUtc: 1000, bid: 0, ask: -1, volume: 1 }],
      updatedAt: 1,
    };
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = createMockIndexedDb({
      initialRows: [valid, corrupt],
    }).factory;
    const loadCorrupt = await loadUserDatasetEntries('uid_1');
    assert.equal(loadCorrupt.ok, false);
    assert.equal(loadCorrupt.errorCode, 'CORRUPT_DATA');
    assert.deepEqual(loadCorrupt.corruptSymbols, ['CORRUPT_SYM']);
    assert.equal(loadCorrupt.entries.length, 1);
    assert.equal(loadCorrupt.entries[0].symbol, 'VALID_SYM');
  } finally {
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = prev;
  }
});
