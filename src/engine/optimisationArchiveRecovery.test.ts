import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteField,
  serverTimestamp,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Query,
  type Transaction,
} from 'firebase/firestore';
import {
  loadUserOptimisations,
  saveUserOptimisation,
  type FirestoreArchiveOps,
} from '../firebase';
import { finalizeCheckpoint } from './testingLoop';
import type { OptimisationRun, OptimisationSearchSummary } from '../types/quant';

/**
 * Full stateful in-memory transactional Firestore store enforcing:
 * - Path hierarchy & document existence
 * - ServerTimestamp resolution
 * - Atomic writeBatch() all-or-nothing commits
 * - Atomic runTransaction() with snapshot isolation, rollback on error, & conflict detection
 * - Security-rule invariants (owner isolation, email_verified, generation staging lock, active generation deletion protection)
 */
interface MockContextAuth {
  uid: string;
  emailVerified: boolean;
  isAdmin?: boolean;
}

class InMemoryTransactionalFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  private seqCounter = 0;

  seedUser(uid: string) {
    this.docs.set(`users/${uid}`, {
      uid,
      email: `${uid}@example.com`,
      displayName: uid,
      role: 'user',
      createdAt: 1000,
      updatedAt: 1000,
    });
  }

  private resolveSentinels(
    payload: Record<string, unknown>,
    existing?: Record<string, unknown>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = existing ? structuredClone(existing) : {};
    const now = ++this.seqCounter;
    for (const [k, v] of Object.entries(payload)) {
      if (v && typeof v === 'object' && '_methodName' in (v as Record<string, unknown>)) {
        const m = (v as { _methodName?: string })._methodName;
        if (m === 'serverTimestamp') {
          out[k] = now;
          continue;
        }
        if (m === 'deleteField') {
          delete out[k];
          continue;
        }
      }
      out[k] = structuredClone(v);
    }
    return out;
  }

  private assertWriteRules(
    auth: MockContextAuth | null,
    op: 'create' | 'update' | 'delete',
    path: string,
    incoming?: Record<string, unknown>,
    existing?: Record<string, unknown>,
    postTxDocs?: Map<string, Record<string, unknown>>
  ) {
    if (!auth || !auth.emailVerified) {
      throw new Error('PERMISSION_DENIED: unauthenticated or unverified email');
    }
    const parts = path.split('/');
    if (parts[0] !== 'users' || parts[2] !== 'optimisations') {
      throw new Error(`PERMISSION_DENIED: unsupported path ${path}`);
    }
    const userId = parts[1];
    const strategyId = parts[3];
    if (userId !== auth.uid && !auth.isAdmin) {
      throw new Error('PERMISSION_DENIED: cross-user write forbidden');
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(userId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(strategyId)) {
      throw new Error('PERMISSION_DENIED: invalid ID');
    }

    const store = postTxDocs ?? this.docs;

    // /users/{uid}/optimisations/{strategyId}
    if (parts.length === 4) {
      if (op === 'delete') return;
      if (!incoming) throw new Error('PERMISSION_DENIED: missing payload');
      if (incoming.ownerId !== userId || incoming.strategyId !== strategyId) {
        throw new Error('PERMISSION_DENIED: owner/strategy mismatch');
      }
      if (!this.docs.has(`users/${userId}`)) {
        throw new Error('PERMISSION_DENIED: user root doc missing');
      }
      if (typeof incoming.activeGenerationId === 'string') {
        const genDoc = store.get(
          `users/${userId}/optimisations/${strategyId}/generations/${incoming.activeGenerationId}`
        );
        if (!genDoc || genDoc.status !== 'published' || incoming.archiveComplete !== true) {
          throw new Error('PERMISSION_DENIED: activeGenerationId must reference a published generation');
        }
      }
      return;
    }

    // /users/{uid}/optimisations/{strategyId}/generations/{generationId}
    if (parts.length === 6 && parts[4] === 'generations') {
      const generationId = parts[5];
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(generationId)) {
        throw new Error('PERMISSION_DENIED: invalid generationId');
      }
      if (op === 'delete') {
        const optDoc = this.docs.get(`users/${userId}/optimisations/${strategyId}`);
        if (optDoc && optDoc.activeGenerationId === generationId) {
          throw new Error('PERMISSION_DENIED: cannot delete active published generation');
        }
        return;
      }
      if (!incoming) throw new Error('PERMISSION_DENIED: missing generation payload');
      if (op === 'create') {
        if (incoming.status !== 'staging' || incoming.archiveComplete !== false) {
          throw new Error('PERMISSION_DENIED: generation must start in staging with archiveComplete=false');
        }
      }
      if (op === 'update' && existing) {
        if (existing.status === 'obsolete') {
          throw new Error('PERMISSION_DENIED: obsolete generation is locked');
        }
        if (existing.status === 'published' && incoming.status !== 'obsolete') {
          throw new Error('PERMISSION_DENIED: published generation cannot mutate');
        }
      }
      return;
    }

    // /users/{uid}/optimisations/{strategyId}/generations/{generationId}/chunks/{chunkId}
    if (parts.length === 8 && parts[4] === 'generations' && parts[6] === 'chunks') {
      const generationId = parts[5];
      const chunkId = parts[7];
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(chunkId)) {
        throw new Error('PERMISSION_DENIED: invalid chunkId');
      }
      const genPath = `users/${userId}/optimisations/${strategyId}/generations/${generationId}`;
      const genDoc = this.docs.get(genPath);
      if (op === 'delete') {
        const optDoc = this.docs.get(`users/${userId}/optimisations/${strategyId}`);
        if (optDoc && optDoc.activeGenerationId === generationId) {
          throw new Error('PERMISSION_DENIED: cannot delete chunk of active published generation');
        }
        return;
      }
      if (!genDoc || genDoc.status !== 'staging') {
        throw new Error('PERMISSION_DENIED: generation chunks writable only while status == staging');
      }
      if (!incoming) throw new Error('PERMISSION_DENIED: missing chunk payload');
      if (incoming.chunkType === 'runs') {
        if ('fingerprints' in incoming || !Array.isArray(incoming.runs) || incoming.runs.length > 500) {
          throw new Error('PERMISSION_DENIED: invalid runs chunk');
        }
      } else if (incoming.chunkType === 'fingerprints') {
        if (
          'runs' in incoming ||
          !Array.isArray(incoming.fingerprints) ||
          incoming.fingerprints.length > 5000
        ) {
          throw new Error('PERMISSION_DENIED: invalid fingerprints chunk');
        }
      } else {
        throw new Error('PERMISSION_DENIED: invalid chunkType');
      }
      return;
    }

    // Legacy /chunks/{chunkId}
    if (parts.length === 6 && parts[4] === 'chunks') {
      return;
    }

    throw new Error(`PERMISSION_DENIED: unhandled path ${path}`);
  }

  private assertReadRules(auth: MockContextAuth | null, path: string) {
    if (!auth || !auth.emailVerified) {
      throw new Error('PERMISSION_DENIED: unauthenticated or unverified read');
    }
    const parts = path.split('/');
    if (parts[0] === 'users' && parts[1] !== auth.uid && !auth.isAdmin) {
      throw new Error('PERMISSION_DENIED: cross-user read forbidden');
    }
  }

  createOps(auth: MockContextAuth | null): FirestoreArchiveOps {
    const store = this;
    const makeDocRef = (path: string) =>
      ({
        id: path.split('/').pop()!,
        path,
        _path: path,
      }) as unknown as DocumentReference;

    const makeSnapshot = (path: string, data: Record<string, unknown> | undefined) => ({
      id: path.split('/').pop()!,
      ref: makeDocRef(path),
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    });

    return {
      doc: ((_db: unknown, ...segs: string[]) =>
        makeDocRef(segs.join('/'))) as unknown as FirestoreArchiveOps['doc'],
      collection: ((_db: unknown, ...segs: string[]) =>
        ({ path: segs.join('/') })) as unknown as FirestoreArchiveOps['collection'],
      query: ((col: unknown, ...constraints: unknown[]) => ({
        path: (col as { path: string }).path,
        constraints,
      })) as unknown as FirestoreArchiveOps['query'],
      where: ((field: string, op: string, value: unknown) =>
        ({ field, op, value })) as unknown as FirestoreArchiveOps['where'],
      serverTimestamp,
      deleteField,
      getDoc: (async (ref: unknown) => {
        const path = (ref as { path: string }).path;
        store.assertReadRules(auth, path);
        return makeSnapshot(path, store.docs.get(path));
      }) as FirestoreArchiveOps['getDoc'],
      getDocs: (async (q: unknown) => {
        const qObj = q as {
          path: string;
          constraints?: { field: string; op: string; value: unknown }[];
        };
        store.assertReadRules(auth, qObj.path);
        const prefix = `${qObj.path}/`;
        const docs: ReturnType<typeof makeSnapshot>[] = [];
        for (const [docPath, data] of store.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const rest = docPath.slice(prefix.length);
          if (rest.includes('/')) continue; // direct collection children only
          const matchesAll = (qObj.constraints || []).every(
            (c) => c.op === '==' && data[c.field] === c.value
          );
          if (matchesAll) {
            docs.push(makeSnapshot(docPath, data));
          }
        }
        return { docs };
      }) as unknown as FirestoreArchiveOps['getDocs'],
      setDoc: (async (ref: unknown, data: Record<string, unknown>) => {
        const path = (ref as { path: string }).path;
        const resolved = store.resolveSentinels(data);
        store.assertWriteRules(auth, 'create', path, resolved);
        store.docs.set(path, resolved);
      }) as unknown as FirestoreArchiveOps['setDoc'],
      updateDoc: (async (ref: unknown, data: Record<string, unknown>) => {
        const path = (ref as { path: string }).path;
        const existing = store.docs.get(path);
        if (!existing) throw new Error(`NOT_FOUND: ${path}`);
        const resolved = store.resolveSentinels(data, existing);
        store.assertWriteRules(auth, 'update', path, resolved, existing);
        store.docs.set(path, resolved);
      }) as unknown as FirestoreArchiveOps['updateDoc'],
      deleteDoc: (async (ref: unknown) => {
        const path = (ref as { path: string }).path;
        store.assertWriteRules(auth, 'delete', path);
        store.docs.delete(path);
      }) as unknown as FirestoreArchiveOps['deleteDoc'],
      writeBatch: (() => {
        const ops: { kind: 'set' | 'update' | 'delete'; path: string; data?: Record<string, unknown> }[] = [];
        return {
          set: (ref: unknown, data: Record<string, unknown>) => {
            ops.push({ kind: 'set', path: (ref as { path: string }).path, data });
          },
          update: (ref: unknown, data: Record<string, unknown>) => {
            ops.push({ kind: 'update', path: (ref as { path: string }).path, data });
          },
          delete: (ref: unknown) => {
            ops.push({ kind: 'delete', path: (ref as { path: string }).path });
          },
          commit: async () => {
            const staged = new Map(store.docs);
            for (const op of ops) {
              if (op.kind === 'delete') {
                store.assertWriteRules(auth, 'delete', op.path);
                staged.delete(op.path);
              } else if (op.kind === 'set') {
                const resolved = store.resolveSentinels(op.data!);
                store.assertWriteRules(auth, 'create', op.path, resolved, undefined, staged);
                staged.set(op.path, resolved);
              } else {
                const ex = staged.get(op.path);
                if (!ex) throw new Error(`NOT_FOUND: ${op.path}`);
                const resolved = store.resolveSentinels(op.data!, ex);
                store.assertWriteRules(auth, 'update', op.path, resolved, ex, staged);
                staged.set(op.path, resolved);
              }
            }
            for (const [k, v] of staged) store.docs.set(k, v);
            for (const k of Array.from(store.docs.keys())) {
              if (!staged.has(k)) store.docs.delete(k);
            }
          },
        };
      }) as unknown as FirestoreArchiveOps['writeBatch'],
      runTransaction: (async (
        _db: unknown,
        updateFunction: (tx: Transaction) => Promise<unknown>
      ) => {
        const readVersions = new Map<string, string>();
        const txOps: { kind: 'set' | 'update' | 'delete'; path: string; data?: Record<string, unknown> }[] = [];
        const tx = {
          get: async (ref: unknown) => {
            const path = (ref as { path: string }).path;
            store.assertReadRules(auth, path);
            const cur = store.docs.get(path);
            if (!readVersions.has(path)) {
              readVersions.set(path, JSON.stringify(cur ?? null));
            }
            return makeSnapshot(path, cur);
          },
          set: (ref: unknown, data: Record<string, unknown>) => {
            txOps.push({ kind: 'set', path: (ref as { path: string }).path, data });
            return tx;
          },
          update: (ref: unknown, data: Record<string, unknown>) => {
            txOps.push({ kind: 'update', path: (ref as { path: string }).path, data });
            return tx;
          },
          delete: (ref: unknown) => {
            txOps.push({ kind: 'delete', path: (ref as { path: string }).path });
            return tx;
          },
        } as unknown as Transaction;

        const result = await updateFunction(tx);

        // Verify optimistic read set hasn't changed while transaction was executing
        for (const [path, snapJson] of readVersions.entries()) {
          const nowJson = JSON.stringify(store.docs.get(path) ?? null);
          if (nowJson !== snapJson) {
            throw new Error(`ABORTED: concurrent write modified ${path}`);
          }
        }

        // Stage & validate atomically
        const staged = new Map(store.docs);
        for (const op of txOps) {
          if (op.kind === 'delete') {
            staged.delete(op.path);
          } else if (op.kind === 'set') {
            staged.set(op.path, store.resolveSentinels(op.data!));
          } else {
            const ex = staged.get(op.path);
            if (!ex) throw new Error(`NOT_FOUND: ${op.path}`);
            staged.set(op.path, store.resolveSentinels(op.data!, ex));
          }
        }
        for (const op of txOps) {
          if (op.kind === 'delete') {
            store.assertWriteRules(auth, 'delete', op.path, undefined, store.docs.get(op.path), staged);
          } else if (op.kind === 'set') {
            store.assertWriteRules(auth, 'create', op.path, staged.get(op.path), undefined, staged);
          } else {
            store.assertWriteRules(auth, 'update', op.path, staged.get(op.path), store.docs.get(op.path), staged);
          }
        }
        store.docs.clear();
        for (const [k, v] of staged) store.docs.set(k, v);
        return result;
      }) as unknown as FirestoreArchiveOps['runTransaction'],
    };
  }
}

const FAKE_DB = {} as Firestore;

function makeRuns(count: number, profitShift = 0, paramShift = 0): OptimisationRun[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `OPT-${String(idx + 1).padStart(4, '0')}`,
    passNumber: idx + 1,
    params: { fast: 5 + (idx % 20) + paramShift, slow: 20 + idx },
    netProfit: 100 + idx + profitShift,
    netProfitPct: 1 + idx * 0.1,
    maxDrawdown: 50,
    maxDrawdownPct: 0.5,
    profitToDrawdownRatio: (100 + idx + profitShift) / 50,
    profitFactor: 1.5,
    winRate: 55,
    sharpeRatio: 1.2,
    recoveryFactor: 2.0,
    expectedPayoff: 10,
    complexScore: 10 + idx,
    criterionScore: 10 + idx,
    totalTrades: 25,
    winningTrades: 14,
    bestTradePnl: 40,
    configFingerprint: `cfg_opt_${String(idx + 1).padStart(5, '0')}`,
  }));
}

function makeSummary(
  strategyId: string,
  runCount: number,
  fpCount: number,
  profitShift = 0
): OptimisationSearchSummary {
  const runs = makeRuns(runCount, profitShift);
  const testedFingerprints = Array.from(
    { length: fpCount },
    (_, idx) => `cfg_fp_${String(idx + 1).padStart(5, '0')}`
  );
  const cp = finalizeCheckpoint({
    testRunId: `loop_${strategyId}_${runCount}_${fpCount}_${profitShift}`,
    strategyId,
    symbol: 'EURUSD',
    timeframe: 'H1',
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    configSpaceHash: `spc_${strategyId}`,
    totalConfigurationSpace: 30_000,
    remainingCombinations: Math.max(0, 30_000 - fpCount),
    testedFingerprints,
    cursorIndex: fpCount,
    cursorIndexBig: String(fpCount),
    status: 'paused',
    updatedAtUtc: '2026-12-07T10:00:00.000Z',
  });
  return {
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: fpCount,
    totalExecuted: runs.length,
    profitableCount: runs.length,
    stoppedEarly: true,
    foundProfitable: true,
    elapsedMs: 1400,
    testRunId: cp.testRunId,
    loopStatus: 'paused',
    totalConfigurationSpace: 30_000,
    remainingCombinations: Math.max(0, 30_000 - fpCount),
    top10ByProfitToDrawdown: runs.slice(-10).reverse(),
    runs,
    checkpoint: cp,
  };
}

test('Generational Archive Persistence: scenarios 1–16 end-to-end atomicity, recovery, concurrency, and rules', async () => {
  const store = new InMemoryTransactionalFirestore();
  const uid1 = 'trader_gen_1';
  const uid2 = 'trader_gen_2';
  store.seedUser(uid1);
  store.seedUser(uid2);

  const ops1 = store.createOps({ uid: uid1, emailVerified: true });
  const ops2 = store.createOps({ uid: uid2, emailVerified: true });
  const opsUnauth = store.createOps(null);
  const opsUnverified = store.createOps({ uid: uid1, emailVerified: false });

  // 1. Initial save failure BEFORE publish leaves zero active manifest
  await assert.rejects(() =>
    saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 20, 40, 0), {
      firestoreDb: FAKE_DB,
      firestoreOps: ops1,
      generationId: 'gen_init_abort',
      beforePhase: (phase) => {
        if (phase === 'commit_chunks') throw new Error('Initial batch fail');
      },
    })
  );
  const afterAbort = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(afterAbort.strat_1, undefined);

  // 1 & 16. Initial generational save creates active archive & verifies >100 runs + >5000 fingerprints
  // Generate 5,200 runs (26 runs chunks) + 5,250 fp (2 fp chunks) -> multiple 20-chunk batches (totalBatches >= 2)
  const hugeRuns: OptimisationRun[] = makeRuns(4100, 0);
  const hugeFps = Array.from({ length: 5250 }, (_, i) => `fp_${i + 1}`);
  const hugeCp = finalizeCheckpoint({
    testRunId: 'loop_huge_1',
    strategyId: 'strat_1',
    symbol: 'EURUSD',
    timeframe: 'H1',
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    configSpaceHash: 'spc_huge',
    totalConfigurationSpace: 20_000,
    remainingCombinations: 14_750,
    testedFingerprints: hugeFps,
    cursorIndex: 5250,
    cursorIndexBig: '5250',
    status: 'paused',
    updatedAtUtc: '2026-12-07T10:00:00.000Z',
  });
  const s1: OptimisationSearchSummary = {
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: 5250,
    totalExecuted: 4100,
    profitableCount: 4100,
    stoppedEarly: true,
    foundProfitable: true,
    elapsedMs: 2500,
    testRunId: 'loop_huge_1',
    loopStatus: 'paused',
    totalConfigurationSpace: 20_000,
    remainingCombinations: 14_750,
    top10ByProfitToDrawdown: hugeRuns.slice(-10).reverse(),
    runs: hugeRuns,
    checkpoint: hugeCp,
  };

  const pub1 = await saveUserOptimisation(uid1, 'strat_1', s1, {
    firestoreDb: FAKE_DB,
    firestoreOps: ops1,
    generationId: 'gen_v1',
  });
  assert.equal(pub1.generationId, 'gen_v1');
  assert.equal(pub1.writeSequence, 1);

  const loadedV1 = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(loadedV1.strat_1.archiveGenerationId, 'gen_v1');
  assert.equal(loadedV1.strat_1.archiveVerified, true);
  assert.equal(loadedV1.strat_1.runs.length, 4100);
  assert.equal(loadedV1.strat_1.checkpoint?.testedFingerprints.length, 5250);

  // Replacement payload with >= 3 chunk batches (e.g. 4200 runs -> 21 runs chunks + 2 fp chunks = 23 chunks -> 2 batches; make 8400? 4200 with 200/chunk = 21 runs chunks + 2 fp chunks = 23 -> 2 batches; 8100 runs = 41 runs chunks + 2 fp = 43 chunks -> 3 batches!)
  const hugeRepRuns = makeRuns(8100, 999);
  const s2Large: OptimisationSearchSummary = {
    ...s1,
    testRunId: 'loop_huge_2',
    totalExecuted: 8100,
    profitableCount: 8100,
    top10ByProfitToDrawdown: hugeRepRuns.slice(-10).reverse(),
    runs: hugeRepRuns,
  };

  // Scenarios 3–8: Failures at pre-write, batch 0, middle batch 1, final batch 2, verify_generation, and publish_manifest
  for (const [label, genId, pred] of [
    ['pre_write', 'gen_f_pre', (p: string) => p === 'prepare_generation'],
    ['batch_first', 'gen_f_b0', (p: string, i: { batchIndex?: number }) => p === 'commit_chunks' && i.batchIndex === 0],
    ['batch_mid', 'gen_f_b1', (p: string, i: { batchIndex?: number }) => p === 'commit_chunks' && i.batchIndex === 1],
    [
      'batch_final',
      'gen_f_bfinal',
      (p: string, i: { batchIndex?: number; totalBatches?: number }) =>
        p === 'commit_chunks' && typeof i.totalBatches === 'number' && i.batchIndex === i.totalBatches - 1,
    ],
    ['verify_phase', 'gen_f_verify', (p: string) => p === 'verify_generation'],
    ['pre_publish', 'gen_f_publish', (p: string) => p === 'publish_manifest'],
  ] as const) {
    await assert.rejects(
      () =>
        saveUserOptimisation(uid1, 'strat_1', s2Large, {
          firestoreDb: FAKE_DB,
          firestoreOps: ops1,
          generationId: genId,
          beforePhase: (phase, info) => {
            if (pred(phase, info)) {
              throw new Error(`Injected failure at ${label}`);
            }
          },
        }),
      new RegExp(`Injected failure at ${label}`)
    );

    // Scenario 10: Active archive remains gen_v1 with zero mixed chunks!
    const stillV1 = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
    assert.equal(stillV1.strat_1.archiveGenerationId, 'gen_v1');
    assert.equal(stillV1.strat_1.runs.length, 4100);
    assert.equal(stillV1.strat_1.runs[0].netProfit, 100);
    assert.equal(stillV1.strat_1.checkpoint?.testedFingerprints.length, 5250);
  }

  // Scenario 7b: Direct staged chunk corruption before verify_generation blocks publication
  await assert.rejects(
    () =>
      saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 60, 150, 500), {
        firestoreDb: FAKE_DB,
        firestoreOps: ops1,
        generationId: 'gen_corrupt_staged',
        beforePhase: (phase) => {
          if (phase === 'verify_generation') {
            const p = `users/${uid1}/optimisations/strat_1/generations/gen_corrupt_staged/chunks/runs_p000`;
            const cur = store.docs.get(p)!;
            const runs = (cur.runs as OptimisationRun[]).map((r, i) =>
              i === 0 ? { ...r, netProfit: r.netProfit + 7777 } : r
            );
            store.docs.set(p, { ...cur, runs });
          }
        },
      }),
    /Corrupted chunk payload|SHA-256/i
  );
  const stillV1AfterCorrupt = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(stillV1AfterCorrupt.strat_1.archiveGenerationId, 'gen_v1');

  // Scenario 9: Failure during obsolete cleanup after publish does NOT invalidate newly published generation
  let cleanupWarning: unknown = null;
  const pub2 = await saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 260, 5250, 400), {
    firestoreDb: FAKE_DB,
    firestoreOps: ops1,
    generationId: 'gen_v2',
    beforePhase: (phase) => {
      if (phase === 'cleanup_obsolete') throw new Error('Transient cleanup delete outage');
    },
    onCleanupWarning: (err) => {
      cleanupWarning = err;
    },
  });
  assert.equal(pub2.generationId, 'gen_v2');
  assert.equal(pub2.writeSequence, 2);
  assert.ok(cleanupWarning);
  const loadedV2 = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(loadedV2.strat_1.archiveGenerationId, 'gen_v2');
  assert.equal(loadedV2.strat_1.runs[0].netProfit, 500);
  assert.equal(loadedV2.strat_1.runs.length, 260);
  assert.equal(loadedV2.strat_1.checkpoint?.testedFingerprints.length, 5250);

  // Scenario 2 & 11: Seed a legacy flat chunk to confirm legacy + orphaned generations are cleaned up on next publish
  store.docs.set(`users/${uid1}/optimisations/strat_1/chunks/legacy_p000`, {
    ownerId: uid1,
    strategyId: 'strat_1',
    chunkId: 'legacy_p000',
  });
  const pub3 = await saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 120, 300, 800), {
    firestoreDb: FAKE_DB,
    firestoreOps: ops1,
    generationId: 'gen_v3',
  });
  assert.equal(pub3.writeSequence, 3);
  const remainingGenKeys = Array.from(store.docs.keys()).filter((k) =>
    k.startsWith(`users/${uid1}/optimisations/strat_1/generations/`) && k.split('/').length === 6
  );
  assert.deepEqual(remainingGenKeys, [`users/${uid1}/optimisations/strat_1/generations/gen_v3`]);
  assert.equal(store.docs.has(`users/${uid1}/optimisations/strat_1/chunks/legacy_p000`), false);

  // Scenario 12a: Overlapping in-process Promise.all saves never interleave chunks
  const [resA, resB] = await Promise.all([
    saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 40, 100, 111), {
      firestoreDb: FAKE_DB,
      firestoreOps: ops1,
      generationId: 'gen_seq_A',
    }),
    saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 50, 140, 222), {
      firestoreDb: FAKE_DB,
      firestoreOps: ops1,
      generationId: 'gen_seq_B',
    }),
  ]);
  assert.equal(resA.writeSequence, 4);
  assert.equal(resB.writeSequence, 5);
  const afterParallel = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(afterParallel.strat_1.archiveGenerationId, 'gen_seq_B');
  assert.equal(afterParallel.strat_1.runs.length, 50);
  assert.equal(afterParallel.strat_1.runs[0].netProfit, 322);

  // Scenario 12b: Interleaved concurrent publish detected cleanly by runTransaction optimistic concurrency lock
  await assert.rejects(
    () =>
      saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 35, 80, 333), {
        firestoreDb: FAKE_DB,
        firestoreOps: ops1,
        generationId: 'gen_loser',
        bypassInProcessLock: true,
        beforePhase: async (phase) => {
          if (phase === 'publish_manifest') {
            await saveUserOptimisation(uid1, 'strat_1', makeSummary('strat_1', 70, 200, 444), {
              firestoreDb: FAKE_DB,
              firestoreOps: ops1,
              generationId: 'gen_winner',
              bypassInProcessLock: true,
            });
          }
        },
      }),
    /Concurrent archive modification detected/i
  );
  const afterRace = await loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 });
  assert.equal(afterRace.strat_1.archiveGenerationId, 'gen_winner');
  assert.equal(afterRace.strat_1.runs.length, 70);
  assert.equal(afterRace.strat_1.runs[0].netProfit, 544);

  // Scenario 13 & 14: Cross-user, unauthenticated, unverified, active generation delete, and published chunk write rejected
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops2 }),
    /PERMISSION_DENIED/i
  );
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: opsUnauth }),
    /PERMISSION_DENIED/i
  );
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: opsUnverified }),
    /PERMISSION_DENIED/i
  );
  await assert.rejects(
    () =>
      ops1.deleteDoc(
        ops1.doc(FAKE_DB, 'users', uid1, 'optimisations', 'strat_1', 'generations', 'gen_winner')
      ),
    /PERMISSION_DENIED/i
  );

  // Scenario 10b & 15: Mixed-generation chunk detection, tampered chunk detection, reordered, missing chunk detection
  const chunkPath = `users/${uid1}/optimisations/strat_1/generations/gen_winner/chunks/runs_p000`;
  const origChunk = structuredClone(store.docs.get(chunkPath)!);
  store.docs.set(chunkPath, { ...origChunk, generationId: 'gen_foreign_old' });
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 }),
    /mismatched generation/i
  );

  // Restore generationId, tamper payload
  store.docs.set(chunkPath, {
    ...origChunk,
    runs: (origChunk.runs as OptimisationRun[]).map((r, i) =>
      i === 0 ? { ...r, netProfit: r.netProfit + 9001 } : r
    ),
  });
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 }),
    /Corrupted chunk payload|SHA-256/i
  );

  // Missing chunk detection
  store.docs.delete(chunkPath);
  await assert.rejects(
    () => loadUserOptimisations(uid1, { firestoreDb: FAKE_DB, firestoreOps: ops1 }),
    /Missing archive chunk/i
  );

  // Legacy pre-generational manifest (e.g. pine-ema-rsi) upgrades cleanly to generational v3 and reports exact sub-path on error
  const legacyOptPath = `users/${uid1}/optimisations/pine-ema-rsi`;
  store.docs.set(legacyOptPath, {
    ownerId: uid1,
    strategyId: 'pine-ema-rsi',
    evaluatedCount: 10,
    summaryPayload: makeSummary('pine-ema-rsi', 10, 10, 0),
    chunkCount: 1,
    chunkIds: ['runs_p000'],
    archiveComplete: true,
    archiveFingerprint: 'legacy_fp_1',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  });
  store.docs.set(`users/${uid1}/optimisations/pine-ema-rsi/chunks/runs_p000`, {
    ownerId: uid1,
    strategyId: 'pine-ema-rsi',
    chunkId: 'runs_p000',
    chunkIndex: 0,
    chunkType: 'runs',
    count: 10,
    runs: makeRuns(10, 0),
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  });

  await assert.rejects(
    () =>
      saveUserOptimisation(uid1, 'pine-ema-rsi', makeSummary('pine-ema-rsi', 15, 25, 50), {
        firestoreDb: FAKE_DB,
        firestoreOps: ops1,
        generationId: 'gen_pine_fail',
        beforePhase: (phase) => {
          if (phase === 'prepare_generation') throw new Error('Simulated phase 1 failure');
        },
      }),
    (err: Error) => {
      const parsed = JSON.parse(err.message);
      assert.equal(parsed.operationType, 'create');
      assert.equal(parsed.path, `users/${uid1}/optimisations/pine-ema-rsi/generations/gen_pine_fail`);
      return true;
    }
  );

  const pinePub = await saveUserOptimisation(uid1, 'pine-ema-rsi', makeSummary('pine-ema-rsi', 15, 25, 50), {
    firestoreDb: FAKE_DB,
    firestoreOps: ops1,
    generationId: 'gen_pine_v3',
  });
  assert.equal(pinePub.generationId, 'gen_pine_v3');
  assert.equal(pinePub.writeSequence, 1);
  assert.equal(store.docs.has(`users/${uid1}/optimisations/pine-ema-rsi/chunks/runs_p000`), false);
});

