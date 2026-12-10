import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  setLogLevel,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import {
  EvaluationProfileSeedError,
  ProfilePublicationConflictError,
  deleteUserCloudDataset,
  ensureUserProfile,
  fetchUserCloudDatasetTicksWindow,
  isCloudEvaluationCatalogInitialized,
  listCloudEvaluationProfiles,
  listCloudEvaluationProfileVersions,
  loadCloudUserEvaluationReports,
  loadUserCloudDatasets,
  loadUserOptimisations,
  recoverPendingEvaluationProfileSupersessions,
  resolveAdminAccess,
  saveCloudEvaluationProfile,
  saveCloudUserEvaluationReport,
  saveUserCloudDataset,
  saveUserOptimisation,
  seedDefaultEvaluationProfilesIfEmpty,
  submitCloudProfileRequest,
  transitionCloudProfileStatus,
  updateCloudProfileRequestStatus,
  type UserCloudUploadPhase,
} from './firebase';
import type { User } from 'firebase/auth';
import {
  detectPendingSupersessionProfiles,
  fetchEvaluationProfilesCatalog,
  recoverAdminPendingSupersessions,
} from './utils/propGovernanceClient';
import { DEFAULT_PROP_EVALUATION_PROFILES } from './engine/propFirmEvaluator';
import { finalizeCheckpoint } from './engine/testingLoop';
import type {
  DatasetInfo,
  OptimisationRun,
  OptimisationSearchSummary,
  PropEvaluationBatchReport,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  TickQuoteProvenance,
  TickRecord,
} from './types/quant';

const PROJECT_ID = 'demo-mevo-quant-lab';
const ADMIN_UID = 'admin_uid_dl';
const ADMIN_EMAIL = 'blacquebeat@gmail.com';
const TRADER1_UID = 'trader_uid_dl_1';
const TRADER2_UID = 'trader_uid_dl_2';

let testEnv: RulesTestEnvironment;

function parseEmulatorHostPort(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8088';
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8088 };
}

function traderDb(uid: string, email = `${uid}@example.com`): Firestore {
  return testEnv
    .authenticatedContext(uid, { email, email_verified: true })
    .firestore() as unknown as Firestore;
}

function adminDb(): Firestore {
  return testEnv
    .authenticatedContext(ADMIN_UID, { email: ADMIN_EMAIL, email_verified: true })
    .firestore() as unknown as Firestore;
}

async function seedUserProfile(db: Firestore, uid: string, email: string, role: 'user' | 'admin' = 'user') {
  await assertSucceeds(
    setDoc(doc(db, 'users', uid), {
      uid,
      email,
      displayName: uid,
      role,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
}

function makeDatasetInfo(symbol: string, quoteProvenance: TickQuoteProvenance, tickCount: number): DatasetInfo {
  return {
    symbol,
    name: `${symbol} Integration Test Feed`,
    assetClass: symbol === 'BTCUSDT' ? 'Crypto' : 'Forex',
    provenanceType: 'uploaded',
    quoteProvenance,
    storageScope: 'cloud_persisted',
    isSynthetic: false,
    isIncomplete: false,
    provider: 'Broker Integration CSV',
    licenseNote: 'Integration test ticks',
    tickCount,
    dateFrom: '2026-01-01',
    dateTo: '2026-01-31',
    qualityScore: 100,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 1.0,
    pipSize: symbol === 'BTCUSDT' ? 1 : 0.0001,
    contractSize: symbol === 'BTCUSDT' ? 1 : 100_000,
    basePrice: symbol === 'BTCUSDT' ? 95000 : 1.1,
    volatility: 0.7,
    instrumentSpec: {
      contractSize: symbol === 'BTCUSDT' ? 1 : 100_000,
      tickSize: symbol === 'BTCUSDT' ? 0.01 : 0.00001,
      tickValue: 1,
      pipSize: symbol === 'BTCUSDT' ? 1 : 0.0001,
      marginLeverage: symbol === 'BTCUSDT' ? 10 : 100,
      stopOutLevelPct: 50,
      swapLongPerLot: -3.5,
      swapShortPerLot: -1.5,
      accountCurrency: 'USD',
    },
  };
}

function makeDailyTicks(params: {
  symbol: string;
  startYear: number;
  startMonthZero: number;
  startDay: number;
  days: number;
  ticksPerDay?: number;
  baseBid?: number;
  priceShift?: number;
  quoteProvenance?: TickQuoteProvenance;
  includeLast?: boolean;
}): TickRecord[] {
  const {
    symbol,
    startYear,
    startMonthZero,
    startDay,
    days,
    ticksPerDay = 2,
    baseBid = 1.1,
    priceShift = 0,
    quoteProvenance = 'authentic_bid_ask',
    includeLast = false,
  } = params;

  const ticks: TickRecord[] = [];
  for (let d = 0; d < days; d++) {
    for (let k = 0; k < ticksPerDay; k++) {
      const ts = Date.UTC(startYear, startMonthZero, startDay + d, 10, k, 0);
      const bid = Number((baseBid + d * 0.001 + k * 0.0002 + priceShift).toFixed(5));
      const ask = Number((bid + 0.0002).toFixed(5));
      ticks.push({
        timestampUtc: ts,
        symbol,
        bid,
        ask,
        ...(includeLast ? { last: Number(((bid + ask) / 2).toFixed(5)) } : {}),
        volume: Number((1.2 + d * 0.1 + k * 0.3).toFixed(2)),
        flags: includeLast ? 'TRADE' : 'BID_ASK',
        quoteProvenance,
        source: 'Broker Integration CSV',
        qualityStatus: 'valid',
      });
    }
  }
  return ticks;
}

before(async () => {
  setLogLevel('error');
  const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf-8');
  const { host, port } = parseEmulatorHostPort();
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { host, port, rules },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedUserProfile(traderDb(TRADER1_UID, 't1@example.com'), TRADER1_UID, 't1@example.com', 'user');
  await seedUserProfile(traderDb(TRADER2_UID, 't2@example.com'), TRADER2_UID, 't2@example.com', 'user');
  await seedUserProfile(adminDb(), ADMIN_UID, ADMIN_EMAIL, 'admin');
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test('Cloud Data Layer: multi-chunk upload & exact reconstruction via loadUserCloudDatasets and fetchUserCloudDatasetTicksWindow', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticks = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 0,
    startDay: 1,
    days: 12,
    ticksPerDay: 2,
    quoteProvenance: 'executed_trade_estimated_spread',
    includeLast: true,
  });
  const ds = makeDatasetInfo('EURUSD', 'executed_trade_estimated_spread', ticks.length);
  const progressLog: [number, number][] = [];

  const saveRes = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: ds,
    ticks,
    batchSize: 5,
    firestoreDb: db,
    onProgress: (committed, planned) => progressLog.push([committed, planned]),
  });

  assert.equal(saveRes.ok, true, saveRes.error);
  assert.equal(saveRes.committedChunks, 12);
  assert.equal(saveRes.plannedChunks, 12);
  assert.equal(saveRes.manifest?.uploadComplete, true);
  assert.equal(saveRes.manifest?.chunkCount, 12);
  assert.match(saveRes.manifest?.fingerprint ?? '', /^[0-9a-f]{64}$/);
  assert.ok(progressLog.length >= 3);
  assert.deepEqual(progressLog[progressLog.length - 1], [12, 12]);

  const loaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].manifest.uploadComplete, true);
  assert.equal(loaded[0].manifest.chunkCount, 12);
  assert.equal(loaded[0].dataset.isIncomplete, false);
  assert.equal(loaded[0].dataset.cloudFingerprint, saveRes.manifest?.fingerprint);

  const restored = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: loaded[0].manifest,
    firestoreDb: db,
  });
  assert.equal(restored.uploadComplete, true);
  assert.deepEqual(restored.missingChunks, []);
  assert.equal(restored.requestedChunks, 12);
  assert.equal(restored.ticks.length, ticks.length);

  for (let i = 0; i < ticks.length; i++) {
    assert.equal(restored.ticks[i].timestampUtc, ticks[i].timestampUtc);
    assert.equal(restored.ticks[i].bid, ticks[i].bid);
    assert.equal(restored.ticks[i].ask, ticks[i].ask);
    assert.equal(restored.ticks[i].last, ticks[i].last);
    assert.equal(restored.ticks[i].volume, ticks[i].volume);
    assert.equal(restored.ticks[i].quoteProvenance, 'executed_trade_estimated_spread');
  }

  // Sub-window query fetches only overlapping days
  const windowFrom = Date.UTC(2026, 0, 5, 0, 0, 0);
  const windowTo = Date.UTC(2026, 0, 7, 23, 59, 59);
  const sliced = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: loaded[0].manifest,
    dateFromUtc: windowFrom,
    dateToUtc: windowTo,
    firestoreDb: db,
  });
  assert.equal(sliced.requestedChunks, 3);
  assert.equal(sliced.ticks.length, 6);
});

test('Cloud Data Layer: interrupted multi-batch upload honestly records incomplete state and cleanly resumes', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticks = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 1,
    startDay: 1,
    days: 12,
  });
  const ds = makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticks.length);

  // Interrupt right before batch #2 (chunks 11..12) after batches 0 and 1 (10 chunks) commit
  const failedSave = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: ds,
    ticks,
    batchSize: 5,
    firestoreDb: db,
    beforePhase: (phase, info) => {
      if (phase === 'commit_batch' && info?.batchIndex === 2) {
        throw new Error('Simulated network drop on final batch');
      }
    },
  });

  assert.equal(failedSave.ok, false);
  assert.equal(failedSave.committedChunks, 10);
  assert.equal(failedSave.plannedChunks, 12);
  assert.match(failedSave.error ?? '', /Simulated network drop/);

  const incompleteLoaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  assert.equal(incompleteLoaded.length, 1);
  assert.equal(incompleteLoaded[0].manifest.uploadComplete, false);
  assert.equal(incompleteLoaded[0].manifest.committedChunks, 10);
  assert.equal(incompleteLoaded[0].manifest.plannedChunks, 12);
  assert.equal(incompleteLoaded[0].dataset.isIncomplete, true);

  // Resume same dataset: must NOT run prepare_manifest reset and must only upload remaining 1 batch
  const observedPhases: { phase: UserCloudUploadPhase; batchIndex?: number }[] = [];
  const resumed = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: ds,
    ticks,
    batchSize: 5,
    firestoreDb: db,
    beforePhase: (phase, info) => {
      observedPhases.push({ phase, batchIndex: info?.batchIndex });
    },
  });

  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.committedChunks, 12);
  assert.equal(resumed.manifest?.uploadComplete, true);
  assert.equal(
    observedPhases.some((p) => p.phase === 'prepare_manifest'),
    false,
    'Resuming interrupted upload must not wipe checkpoint manifest'
  );
  assert.equal(
    observedPhases.filter((p) => p.phase === 'commit_batch').length,
    1,
    'Only the remaining 2 chunks in 1 batch should be written on resume'
  );

  const finalLoaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  const restored = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: finalLoaded[0].manifest,
    firestoreDb: db,
  });
  assert.equal(restored.ticks.length, ticks.length);
  assert.deepEqual(restored.missingChunks, []);
});

test('Cloud Data Layer: dataset replacement marks uploadComplete: false before chunk writes, recovers from interruption, and replaces internal prices', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticksA = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 2,
    startDay: 1,
    days: 3,
    baseBid: 1.08,
  });
  const ticksB = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 2,
    startDay: 1,
    days: 3,
    baseBid: 1.08,
    priceShift: 0.015,
  });
  // Make endpoints match on day 1 & day 3 while internal tick prices differ? Here full shift differs all, which is fine too;
  // also verify endpoint-equal/internal-different replacement!
  ticksB[0].bid = ticksA[0].bid;
  ticksB[0].ask = ticksA[0].ask;
  ticksB[ticksB.length - 1].bid = ticksA[ticksA.length - 1].bid;
  ticksB[ticksB.length - 1].ask = ticksA[ticksA.length - 1].ask;

  const saveA = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksA.length),
    ticks: ticksA,
    firestoreDb: db,
  });
  assert.equal(saveA.ok, true);
  const fpA = saveA.manifest!.fingerprint;

  // Observe manifest in Firestore BEFORE first chunk batch writes, and abort at batch #1
  type ManifestSnapshot = { uploadComplete: boolean; fingerprint: string; plannedChunks: number };
  let manifestDuringBatch0: ManifestSnapshot | undefined;
  const failedReplace = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksB.length),
    ticks: ticksB,
    batchSize: 1,
    firestoreDb: db,
    beforePhase: async (phase, info) => {
      if (phase === 'commit_batch' && info?.batchIndex === 0) {
        const snap = await getDoc(doc(db, 'users', TRADER1_UID, 'datasets', 'EURUSD'));
        const data = snap.data() as ManifestSnapshot;
        manifestDuringBatch0 = {
          uploadComplete: data.uploadComplete,
          fingerprint: data.fingerprint,
          plannedChunks: data.plannedChunks,
        };
      }
      if (phase === 'commit_batch' && info?.batchIndex === 1) {
        throw new Error('Replacement interrupted after chunk 1');
      }
    },
  });

  assert.equal(failedReplace.ok, false);
  const observedMid = manifestDuringBatch0 as ManifestSnapshot | undefined;
  assert.ok(observedMid);
  assert.equal(observedMid.uploadComplete, false);
  assert.notEqual(observedMid.fingerprint, fpA);
  assert.equal(observedMid.plannedChunks, 3);

  const midState = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  assert.equal(midState[0].manifest.uploadComplete, false);
  assert.equal(midState[0].manifest.committedChunks, 1);
  assert.equal(midState[0].manifest.plannedChunks, 3);
  assert.equal(midState[0].dataset.isIncomplete, true);

  // Resume replacement and verify all internal B ticks are reconstructed
  const finishReplace = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksB.length),
    ticks: ticksB,
    batchSize: 1,
    firestoreDb: db,
  });
  assert.equal(finishReplace.ok, true, finishReplace.error);
  assert.equal(finishReplace.manifest?.uploadComplete, true);
  assert.notEqual(finishReplace.manifest?.fingerprint, fpA);

  const finalLoaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  const restored = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: finalLoaded[0].manifest,
    firestoreDb: db,
  });
  assert.equal(restored.ticks.length, ticksB.length);
  assert.equal(restored.ticks[2].bid, ticksB[2].bid);
  assert.notEqual(restored.ticks[2].bid, ticksA[2].bid);
});

test('Cloud Data Layer: chunk discovery failure aborts safely, preserves existing data, and allows retry', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticksA = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 3,
    startDay: 1,
    days: 2,
    baseBid: 1.07,
  });
  const ticksB = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 3,
    startDay: 5,
    days: 2,
    baseBid: 1.09,
  });

  const saveA = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksA.length),
    ticks: ticksA,
    firestoreDb: db,
  });
  assert.equal(saveA.ok, true);

  const discoveryFail = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksB.length),
    ticks: ticksB,
    firestoreDb: db,
    beforePhase: (phase) => {
      if (phase === 'discover_chunks') {
        throw new Error('permission-denied during chunk discovery');
      }
    },
  });

  assert.equal(discoveryFail.ok, false);
  assert.equal(discoveryFail.committedChunks, 0);
  assert.match(discoveryFail.error ?? '', /permission-denied during chunk discovery/);

  // Existing completed Dataset A must remain completely intact
  const loadedAfterFail = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  assert.equal(loadedAfterFail.length, 1);
  assert.equal(loadedAfterFail[0].manifest.uploadComplete, true);
  assert.equal(loadedAfterFail[0].manifest.fingerprint, saveA.manifest!.fingerprint);

  const restoredA = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: loadedAfterFail[0].manifest,
    firestoreDb: db,
  });
  assert.equal(restoredA.ticks.length, ticksA.length);
  assert.equal(restoredA.ticks[0].bid, ticksA[0].bid);

  // Subsequent safe retry succeeds cleanly
  const retryOk = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksB.length),
    ticks: ticksB,
    firestoreDb: db,
  });
  assert.equal(retryOk.ok, true);
  assert.equal(retryOk.manifest?.uploadComplete, true);
});

test('Cloud Data Layer: stale chunks are removed only after replacement commit and deletion failure does not claim completion', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticksOld = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 4,
    startDay: 1,
    days: 3,
  });
  const ticksNew = makeDailyTicks({
    symbol: 'EURUSD',
    startYear: 2026,
    startMonthZero: 4,
    startDay: 10,
    days: 1,
  });

  const saveOld = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksOld.length),
    ticks: ticksOld,
    firestoreDb: db,
  });
  assert.equal(saveOld.ok, true);

  // Simulate transient error during stale chunk cleanup
  const failCleanup = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksNew.length),
    ticks: ticksNew,
    firestoreDb: db,
    beforePhase: (phase) => {
      if (phase === 'delete_stale') {
        throw new Error('Stale cleanup interrupted');
      }
    },
  });
  assert.equal(failCleanup.ok, false);

  const midLoaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  assert.equal(midLoaded[0].manifest.uploadComplete, false);

  // Retry succeeds and deletes all 3 old chunks, keeping only 2026_05_10_p000
  const cleanRetry = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('EURUSD', 'authentic_bid_ask', ticksNew.length),
    ticks: ticksNew,
    firestoreDb: db,
  });
  assert.equal(cleanRetry.ok, true, cleanRetry.error);
  assert.equal(cleanRetry.manifest?.uploadComplete, true);
  assert.equal(cleanRetry.manifest?.chunkCount, 1);

  const chunksSnap = await getDocs(
    query(
      collection(db, 'users', TRADER1_UID, 'datasets', 'EURUSD', 'chunks'),
      where('ownerId', '==', TRADER1_UID)
    )
  );
  assert.deepEqual(
    chunksSnap.docs.map((d) => d.id),
    ['2026_05_10_p000']
  );
});

test('Regression: replacing a chunk containing optional last-price (l) data with one lacking last prices deletes old l field in Firestore', async () => {
  const db = traderDb(TRADER1_UID, 't1@example.com');
  const ticksWithLast = makeDailyTicks({
    symbol: 'BTCUSDT',
    startYear: 2026,
    startMonthZero: 5,
    startDay: 1,
    days: 1,
    ticksPerDay: 3,
    baseBid: 95000,
    quoteProvenance: 'executed_trade_estimated_spread',
    includeLast: true,
  });

  const upWithLast = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('BTCUSDT', 'executed_trade_estimated_spread', ticksWithLast.length),
    ticks: ticksWithLast,
    firestoreDb: db,
  });
  assert.equal(upWithLast.ok, true);

  const chunkRef = doc(db, 'users', TRADER1_UID, 'datasets', 'BTCUSDT', 'chunks', '2026_06_01_p000');
  const snapWithLast = await getDoc(chunkRef);
  assert.equal(snapWithLast.exists(), true);
  assert.equal(Array.isArray(snapWithLast.data()?.l), true);
  assert.equal((snapWithLast.data()?.l as number[]).length, 3);

  // Replace the exact same day's chunk with Bid/Ask ticks that have NO last price
  const ticksWithoutLast = makeDailyTicks({
    symbol: 'BTCUSDT',
    startYear: 2026,
    startMonthZero: 5,
    startDay: 1,
    days: 1,
    ticksPerDay: 3,
    baseBid: 96000,
    quoteProvenance: 'authentic_bid_ask',
    includeLast: false,
  });

  const upWithoutLast = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('BTCUSDT', 'authentic_bid_ask', ticksWithoutLast.length),
    ticks: ticksWithoutLast,
    firestoreDb: db,
  });
  assert.equal(upWithoutLast.ok, true, upWithoutLast.error);

  const snapAfterReplace = await getDoc(chunkRef);
  assert.equal(snapAfterReplace.exists(), true);
  assert.equal(
    'l' in (snapAfterReplace.data() || {}),
    false,
    'Old last-price field "l" must be explicitly deleted when replacing chunk without last prices'
  );

  const loaded = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: db });
  const restored = await fetchUserCloudDatasetTicksWindow({
    uid: TRADER1_UID,
    manifest: loaded[0].manifest,
    firestoreDb: db,
  });
  assert.equal(restored.ticks.length, 3);
  for (const t of restored.ticks) {
    assert.equal(t.last, undefined);
    assert.equal(t.quoteProvenance, 'authentic_bid_ask');
  }
  assert.equal(restored.ticks[0].bid, ticksWithoutLast[0].bid);
});

test('Cloud Data Layer: deleteUserCloudDataset deletes the manifest and every chunk, and private datasets block other accounts & admins', async () => {
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const t2Db = traderDb(TRADER2_UID, 't2@example.com');
  const admDb = adminDb();

  const ticks = makeDailyTicks({
    symbol: 'XAUUSD',
    startYear: 2026,
    startMonthZero: 6,
    startDay: 1,
    days: 3,
    baseBid: 2650,
  });
  const saveRes = await saveUserCloudDataset({
    uid: TRADER1_UID,
    dataset: makeDatasetInfo('XAUUSD', 'authentic_bid_ask', ticks.length),
    ticks,
    firestoreDb: t1Db,
  });
  assert.equal(saveRes.ok, true);
  const manifest = saveRes.manifest!;

  // Other user & Admin CANNOT read, fetch, overwrite, or delete Trader 1's private dataset via real functions
  for (const foreignDb of [t2Db, admDb]) {
    await assert.rejects(
      () => loadUserCloudDatasets(TRADER1_UID, { firestoreDb: foreignDb }),
      /false for 'list'|permission-denied/i
    );
    await assert.rejects(
      () =>
        fetchUserCloudDatasetTicksWindow({
          uid: TRADER1_UID,
          manifest,
          firestoreDb: foreignDb,
        }),
      /false for 'get'|permission-denied/i
    );
    const foreignWrite = await saveUserCloudDataset({
      uid: TRADER1_UID,
      dataset: makeDatasetInfo('XAUUSD', 'authentic_bid_ask', ticks.length),
      ticks,
      firestoreDb: foreignDb,
    });
    assert.equal(foreignWrite.ok, false);

    const foreignDelete = await deleteUserCloudDataset(TRADER1_UID, 'XAUUSD', {
      firestoreDb: foreignDb,
    });
    assert.equal(foreignDelete.ok, false);
  }

  // Owner deletion removes manifest and all 3 chunks cleanly
  const delRes = await deleteUserCloudDataset(TRADER1_UID, 'XAUUSD', { firestoreDb: t1Db });
  assert.equal(delRes.ok, true, delRes.error);
  assert.equal(delRes.deletedChunks, 3);

  const afterLoad = await loadUserCloudDatasets(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(afterLoad.length, 0);

  const manifestSnap = await getDoc(doc(t1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD'));
  assert.equal(manifestSnap.exists(), false);

  const chunksSnap = await getDocs(
    query(
      collection(t1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD', 'chunks'),
      where('ownerId', '==', TRADER1_UID)
    )
  );
  assert.equal(chunksSnap.size, 0);
});

test('Cloud Optimisation Archive: saveUserOptimisation & loadUserOptimisations retain >100 runs and >4000 fingerprints losslessly with partial-write protection', async () => {
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const t2Db = traderDb(TRADER2_UID, 't2@example.com');

  const runs: OptimisationRun[] = Array.from({ length: 245 }, (_, idx) => ({
    id: `OPT-${String(idx + 1).padStart(4, '0')}`,
    passNumber: idx + 1,
    params: { fast: 5 + (idx % 20), slow: 20 + idx },
    netProfit: 100 + idx,
    netProfitPct: 1 + idx * 0.1,
    maxDrawdown: 50,
    maxDrawdownPct: 0.5,
    profitToDrawdownRatio: (100 + idx) / 50,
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

  const makeRuns = (count: number, profitShift = 0): OptimisationRun[] =>
    Array.from({ length: count }, (_, idx) => ({
      id: `OPT-${String(idx + 1).padStart(4, '0')}`,
      passNumber: idx + 1,
      params: { fast: 5 + (idx % 20), slow: 20 + idx },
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

  const makeSummary = (
    strategyId: string,
    runCount: number,
    fpCount: number,
    profitShift = 0
  ): OptimisationSearchSummary => {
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
      totalConfigurationSpace: 20_000,
      remainingCombinations: Math.max(0, 20_000 - fpCount),
      testedFingerprints,
      cursorIndex: fpCount,
      cursorIndexBig: String(fpCount),
      status: 'paused',
      updatedAtUtc: '2026-12-06T09:00:00.000Z',
    });
    return {
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      totalPlanned: fpCount,
      totalExecuted: runs.length,
      profitableCount: runs.length,
      stoppedEarly: true,
      foundProfitable: true,
      elapsedMs: 950,
      testRunId: cp.testRunId,
      loopStatus: 'paused',
      totalConfigurationSpace: 20_000,
      remainingCombinations: Math.max(0, 20_000 - fpCount),
      top10ByProfitToDrawdown: runs.slice(-10).reverse(),
      runs,
      checkpoint: cp,
    };
  };

  // Scenario 1 & 16: Initial generational save creates active archive, verifies chunks, retains >100 runs & >5000 fingerprints
  const initialSummary = makeSummary('strat_emu_1', 260, 5250, 0);
  await assert.rejects(() =>
    saveUserOptimisation(TRADER1_UID, 'strat_emu_1', initialSummary, {
      firestoreDb: t1Db,
      beforePhase: (phase) => {
        if (phase === 'commit_chunks') {
          throw new Error('Simulated initial chunk commit failure');
        }
      },
    })
  );
  // Aborted initial save leaves ZERO active manifest
  const afterInitialAbort = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(afterInitialAbort.strat_emu_1, undefined);

  const pub1 = await saveUserOptimisation(TRADER1_UID, 'strat_emu_1', initialSummary, {
    firestoreDb: t1Db,
    generationId: 'gen_init_001',
  });
  assert.equal(pub1.generationId, 'gen_init_001');
  assert.equal(pub1.writeSequence, 1);

  const loaded1 = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  const restored1 = loaded1.strat_emu_1;
  assert.ok(restored1);
  assert.equal(restored1.archiveComplete, true);
  assert.equal(restored1.archiveVerified, true);
  assert.equal(restored1.archiveVerificationStatus, 'verified');
  assert.equal(restored1.archiveGenerationId, 'gen_init_001');
  assert.equal(restored1.runs.length, 260);
  assert.equal(restored1.checkpoint?.testedFingerprints.length, 5250);
  assert.equal(restored1.runs[0].netProfit, 100);

  // Scenarios 3–8, 10, 11: Failures during pre-write, first/mid/final batch, verification, and pre-publish preserve gen_init_001 intact!
  // We force multiple run+fp chunk batches (>20 chunks) so first, middle, and final batches execute separately
  const bigReplacement = makeSummary('strat_emu_1', 260, 5250, 777);

  // Scenario 3: Pre-write failure
  await assert.rejects(() =>
    saveUserOptimisation(TRADER1_UID, 'strat_emu_1', bigReplacement, {
      firestoreDb: t1Db,
      generationId: 'gen_fail_pre',
      beforePhase: (phase) => {
        if (phase === 'prepare_generation') throw new Error('Pre-write fail');
      },
    })
  );

  // Scenario 4: First chunk batch failure
  await assert.rejects(() =>
    saveUserOptimisation(TRADER1_UID, 'strat_emu_1', bigReplacement, {
      firestoreDb: t1Db,
      generationId: 'gen_fail_b0',
      beforePhase: (phase, info) => {
        if (phase === 'commit_chunks' && info.batchIndex === 0) throw new Error('Batch 0 fail');
      },
    })
  );

  // Scenario 7: Tamper staged chunk before verification -> verification fails & refuses to publish
  await assert.rejects(
    () =>
      saveUserOptimisation(TRADER1_UID, 'strat_emu_1', makeSummary('strat_emu_1', 60, 180, 999), {
        firestoreDb: t1Db,
        generationId: 'gen_fail_verify',
        beforePhase: async (phase) => {
          if (phase === 'verify_generation') {
            await updateDoc(
              doc(
                t1Db,
                'users',
                TRADER1_UID,
                'optimisations',
                'strat_emu_1',
                'generations',
                'gen_fail_verify',
                'chunks',
                'runs_p000'
              ),
              { count: 999, updatedAt: serverTimestamp() }
            ).catch(async () => {
              // If rules reject mismatch count, mutate netProfit inside runs array while keeping count valid
              const ref = doc(
                t1Db,
                'users',
                TRADER1_UID,
                'optimisations',
                'strat_emu_1',
                'generations',
                'gen_fail_verify',
                'chunks',
                'runs_p000'
              );
              const snap = await getDoc(ref);
              const tampered = ((snap.data()?.runs as OptimisationRun[]) || []).map((r, i) =>
                i === 0 ? { ...r, netProfit: r.netProfit + 5555 } : r
              );
              await updateDoc(ref, { runs: tampered, updatedAt: serverTimestamp() });
            });
          }
        },
      }),
    /Corrupted chunk payload|SHA-256/i
  );

  // Scenario 8: Failure right before atomic manifest swap
  await assert.rejects(() =>
    saveUserOptimisation(TRADER1_UID, 'strat_emu_1', makeSummary('strat_emu_1', 60, 180, 888), {
      firestoreDb: t1Db,
      generationId: 'gen_fail_publish',
      beforePhase: (phase) => {
        if (phase === 'publish_manifest') throw new Error('Pre-publish fail');
      },
    })
  );

  // Active generation MUST still be gen_init_001 with 260 runs & 5250 fingerprints & profitShift=0
  const preservedLoad = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(preservedLoad.strat_emu_1.archiveGenerationId, 'gen_init_001');
  assert.equal(preservedLoad.strat_emu_1.runs.length, 260);
  assert.equal(preservedLoad.strat_emu_1.runs[0].netProfit, 100);
  assert.equal(preservedLoad.strat_emu_1.checkpoint?.testedFingerprints.length, 5250);

  // Scenario 9: Failure during obsolete cleanup after publish does NOT invalidate newly published generation
  let cleanupWarningCaught: unknown = null;
  const pub2 = await saveUserOptimisation(
    TRADER1_UID,
    'strat_emu_1',
    makeSummary('strat_emu_1', 75, 310, 500),
    {
      firestoreDb: t1Db,
      generationId: 'gen_pub_002',
      beforePhase: (phase) => {
        if (phase === 'cleanup_obsolete') throw new Error('Simulated cleanup permission/network error');
      },
      onCleanupWarning: (w) => {
        cleanupWarningCaught = w;
      },
    }
  );
  assert.equal(pub2.generationId, 'gen_pub_002');
  assert.equal(pub2.writeSequence, 2);
  assert.ok(cleanupWarningCaught);

  const afterPub2 = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(afterPub2.strat_emu_1.archiveGenerationId, 'gen_pub_002');
  assert.equal(afterPub2.strat_emu_1.runs.length, 75);
  assert.equal(afterPub2.strat_emu_1.runs[0].netProfit, 600);

  // Scenario 2 & 11: Retry/next save completes cleanly AND removes all prior obsolete/aborted generations!
  const pub3 = await saveUserOptimisation(
    TRADER1_UID,
    'strat_emu_1',
    makeSummary('strat_emu_1', 55, 220, 600),
    {
      firestoreDb: t1Db,
      generationId: 'gen_pub_003',
    }
  );
  assert.equal(pub3.writeSequence, 3);
  const gensSnap = await getDocs(
    query(
      collection(t1Db, 'users', TRADER1_UID, 'optimisations', 'strat_emu_1', 'generations'),
      where('ownerId', '==', TRADER1_UID)
    )
  );
  assert.deepEqual(
    gensSnap.docs.map((d) => d.id),
    ['gen_pub_003']
  );

  // Scenario 12: Optimistic concurrency protection blocks stale racing publish without corrupting winner
  await assert.rejects(
    () =>
      saveUserOptimisation(TRADER1_UID, 'strat_emu_1', makeSummary('strat_emu_1', 40, 120, 100), {
        firestoreDb: t1Db,
        generationId: 'gen_race_loser',
        bypassInProcessLock: true,
        beforePhase: async (phase) => {
          if (phase === 'publish_manifest') {
            await saveUserOptimisation(
              TRADER1_UID,
              'strat_emu_1',
              makeSummary('strat_emu_1', 65, 190, 900),
              {
                firestoreDb: t1Db,
                generationId: 'gen_race_winner',
                bypassInProcessLock: true,
              }
            );
          }
        },
      }),
    /Concurrent archive modification detected/i
  );
  const postRace = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(postRace.strat_emu_1.archiveGenerationId, 'gen_race_winner');
  assert.equal(postRace.strat_emu_1.runs.length, 65);
  assert.equal(postRace.strat_emu_1.runs[0].netProfit, 1000);

  // Scenario 13: Cross-user, unauthenticated, unverified access denied on generations & chunks
  const unauthDb = testEnv.unauthenticatedContext().firestore() as unknown as Firestore;
  const unverifiedDb = testEnv
    .authenticatedContext(TRADER1_UID, { email: 't1@example.com', email_verified: false })
    .firestore() as unknown as Firestore;
  const genDocRef = (targetDb: Firestore, genId = 'gen_race_winner') =>
    doc(targetDb, 'users', TRADER1_UID, 'optimisations', 'strat_emu_1', 'generations', genId);
  const genChunkRef = (targetDb: Firestore, genId = 'gen_race_winner', chunkId = 'runs_p000') =>
    doc(
      targetDb,
      'users',
      TRADER1_UID,
      'optimisations',
      'strat_emu_1',
      'generations',
      genId,
      'chunks',
      chunkId
    );

  for (const deniedDb of [unauthDb, unverifiedDb, t2Db]) {
    await assertFails(getDoc(genDocRef(deniedDb)));
    await assertFails(getDoc(genChunkRef(deniedDb)));
    await assertFails(
      getDocs(
        query(
          collection(deniedDb, 'users', TRADER1_UID, 'optimisations', 'strat_emu_1', 'generations'),
          where('ownerId', '==', TRADER1_UID)
        )
      )
    );
    await assertFails(deleteDoc(genDocRef(deniedDb)));
    await assertFails(deleteDoc(genChunkRef(deniedDb)));
  }

  // Scenario 14: Rules enforce immutable published generation chunks, valid lifecycle transitions, and active deletion lock
  await assertFails(deleteDoc(genDocRef(t1Db, 'gen_race_winner')));
  await assertFails(deleteDoc(genChunkRef(t1Db, 'gen_race_winner', 'runs_p000')));
  await assertFails(
    setDoc(genChunkRef(t1Db, 'gen_race_winner', 'runs_injected'), {
      ownerId: TRADER1_UID,
      strategyId: 'strat_emu_1',
      generationId: 'gen_race_winner',
      chunkId: 'runs_injected',
      chunkIndex: 9,
      chunkType: 'runs',
      count: 1,
      runs: [{ id: 'OPT-X' }],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Scenario 15: Tampered / reordered / missing chunk inside active generation rejected via SHA-256 verification
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminBypassDb = ctx.firestore() as unknown as Firestore;
    const ref = genChunkRef(adminBypassDb, 'gen_race_winner', 'runs_p000');
    const snap = await getDoc(ref);
    const tampered = ((snap.data()?.runs as OptimisationRun[]) || []).map((r, i) =>
      i === 0 ? { ...r, netProfit: r.netProfit + 4242 } : r
    );
    await updateDoc(ref, { runs: tampered });
  });
  await assert.rejects(
    () => loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db }),
    /Corrupted chunk payload|SHA-256/i
  );
});

test('Cloud Optimisation Chunks: Legacy v2 flat rules, invalid payloads, and mixed/missing/duplicate/reordered detection', async () => {
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const t2Db = traderDb(TRADER2_UID, 't2@example.com');
  const unauthDb = testEnv.unauthenticatedContext().firestore() as unknown as Firestore;
  const unverifiedDb = testEnv
    .authenticatedContext(TRADER1_UID, { email: 't1@example.com', email_verified: false })
    .firestore() as unknown as Firestore;
  const spoofAdminDb = testEnv
    .authenticatedContext('spoof_admin', { email: ADMIN_EMAIL, email_verified: false })
    .firestore() as unknown as Firestore;

  const makeRuns = (count: number, profitShift = 0): OptimisationRun[] =>
    Array.from({ length: count }, (_, idx) => ({
      id: `OPT-${String(idx + 1).padStart(4, '0')}`,
      passNumber: idx + 1,
      params: { fast: 5 + (idx % 20), slow: 20 + idx },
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

  const makeSummary = (runCount: number, fpCount: number, profitShift = 0): OptimisationSearchSummary => {
    const runs = makeRuns(runCount, profitShift);
    const testedFingerprints = Array.from(
      { length: fpCount },
      (_, idx) => `cfg_fp_${String(idx + 1).padStart(5, '0')}`
    );
    const cp = finalizeCheckpoint({
      testRunId: `loop_${runCount}_${fpCount}`,
      strategyId: 'strat_emu_sec',
      symbol: 'EURUSD',
      timeframe: 'H1',
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      configSpaceHash: 'spc_emu_sec',
      totalConfigurationSpace: 20_000,
      remainingCombinations: Math.max(0, 20_000 - fpCount),
      testedFingerprints,
      cursorIndex: fpCount,
      cursorIndexBig: String(fpCount),
      status: 'paused',
      updatedAtUtc: '2026-12-06T09:00:00.000Z',
    });
    return {
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      totalPlanned: fpCount,
      totalExecuted: runs.length,
      profitableCount: runs.length,
      stoppedEarly: true,
      foundProfitable: true,
      elapsedMs: 950,
      testRunId: cp.testRunId,
      loopStatus: 'paused',
      totalConfigurationSpace: 20_000,
      remainingCombinations: Math.max(0, 20_000 - fpCount),
      top10ByProfitToDrawdown: runs.slice(-10).reverse(),
      runs,
      checkpoint: cp,
    };
  };

  // Create intact multi-chunk generational archive (>200 runs, >5000 fingerprints)
  const initialSummary = makeSummary(260, 5250, 0);
  await saveUserOptimisation(TRADER1_UID, 'strat_emu_sec', initialSummary, {
    firestoreDb: t1Db,
    generationId: 'gen_sec_001',
  });
  const initialLoaded = await loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db });
  assert.equal(initialLoaded.strat_emu_sec.archiveComplete, true);
  assert.equal(initialLoaded.strat_emu_sec.archiveVerified, true);
  assert.equal(initialLoaded.strat_emu_sec.runs.length, 260);
  assert.equal(initialLoaded.strat_emu_sec.checkpoint?.testedFingerprints.length, 5250);

  // Unauthenticated, unverified, and cross-user access denied on legacy /chunks too
  const targetChunkRef = (targetDb: Firestore, chunkId = 'runs_p000') =>
    doc(targetDb, 'users', TRADER1_UID, 'optimisations', 'strat_emu_sec', 'chunks', chunkId);

  for (const deniedDb of [unauthDb, unverifiedDb, spoofAdminDb, t2Db]) {
    await assertFails(getDoc(targetChunkRef(deniedDb)));
    await assertFails(
      getDocs(
        query(
          collection(deniedDb, 'users', TRADER1_UID, 'optimisations', 'strat_emu_sec', 'chunks'),
          where('ownerId', '==', TRADER1_UID)
        )
      )
    );
    await assertFails(
      setDoc(targetChunkRef(deniedDb, 'runs_p999'), {
        ownerId: TRADER1_UID,
        strategyId: 'strat_emu_sec',
        chunkId: 'runs_p999',
        chunkIndex: 99,
        chunkType: 'runs',
        count: 1,
        runs: [{ id: 'OPT-X' }],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(deleteDoc(targetChunkRef(deniedDb)));
  }

  // Invalid chunk payloads rejected by rules even for verified owner
  await assertFails(
    setDoc(targetChunkRef(t1Db, 'runs_bad_size'), {
      ownerId: TRADER1_UID,
      strategyId: 'strat_emu_sec',
      chunkId: 'runs_bad_size',
      chunkIndex: 10,
      chunkType: 'runs',
      count: 501,
      runs: new Array(501).fill({ id: 'OPT-1' }),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(targetChunkRef(t1Db, 'fp_bad_size'), {
      ownerId: TRADER1_UID,
      strategyId: 'strat_emu_sec',
      chunkId: 'fp_bad_size',
      chunkIndex: 11,
      chunkType: 'fingerprints',
      count: 5001,
      fingerprints: new Array(5001).fill('fp_1'),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(targetChunkRef(t1Db, 'runs_mixed'), {
      ownerId: TRADER1_UID,
      strategyId: 'strat_emu_sec',
      chunkId: 'runs_mixed',
      chunkIndex: 12,
      chunkType: 'runs',
      count: 1,
      runs: [{ id: 'OPT-1' }],
      fingerprints: ['fp_1'],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(
      doc(t1Db, 'users', TRADER1_UID, 'optimisations', 'missing_parent_strat', 'chunks', 'runs_p000'),
      {
        ownerId: TRADER1_UID,
        strategyId: 'missing_parent_strat',
        chunkId: 'runs_p000',
        chunkIndex: 0,
        chunkType: 'runs',
        count: 1,
        runs: [{ id: 'OPT-1' }],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }
    )
  );

  // Reordered, duplicate, and missing chunk checks on generation chunks
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminBypassDb = ctx.firestore() as unknown as Firestore;
    await updateDoc(
      doc(
        adminBypassDb,
        'users',
        TRADER1_UID,
        'optimisations',
        'strat_emu_sec',
        'generations',
        'gen_sec_001',
        'chunks',
        'runs_p000'
      ),
      { chunkIndex: 1 }
    );
    await updateDoc(
      doc(
        adminBypassDb,
        'users',
        TRADER1_UID,
        'optimisations',
        'strat_emu_sec',
        'generations',
        'gen_sec_001',
        'chunks',
        'runs_p001'
      ),
      { chunkIndex: 0 }
    );
  });
  await assert.rejects(
    () => loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db }),
    /Reordered|out-of-sequence/i
  );

  // Restore via gen_sec_002, then test extra/duplicate and missing chunk detection
  await saveUserOptimisation(TRADER1_UID, 'strat_emu_sec', makeSummary(55, 220, 500), {
    firestoreDb: t1Db,
    generationId: 'gen_sec_002',
  });
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminBypassDb = ctx.firestore() as unknown as Firestore;
    await setDoc(
      doc(
        adminBypassDb,
        'users',
        TRADER1_UID,
        'optimisations',
        'strat_emu_sec',
        'generations',
        'gen_sec_002',
        'chunks',
        'extra_dup'
      ),
      {
        ownerId: TRADER1_UID,
        strategyId: 'strat_emu_sec',
        generationId: 'gen_sec_002',
        chunkId: 'extra_dup',
        chunkIndex: 0,
        chunkType: 'runs',
        count: 1,
        runs: makeRuns(1, 500),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }
    );
  });
  await assert.rejects(
    () => loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db }),
    /Duplicate chunkIndex|Unexpected extra chunk/i
  );

  // Remove extra_dup and fp_p000 to verify missing chunk detection
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const adminBypassDb = ctx.firestore() as unknown as Firestore;
    await deleteDoc(
      doc(
        adminBypassDb,
        'users',
        TRADER1_UID,
        'optimisations',
        'strat_emu_sec',
        'generations',
        'gen_sec_002',
        'chunks',
        'extra_dup'
      )
    );
    await deleteDoc(
      doc(
        adminBypassDb,
        'users',
        TRADER1_UID,
        'optimisations',
        'strat_emu_sec',
        'generations',
        'gen_sec_002',
        'chunks',
        'fp_p000'
      )
    );
  });
  await assert.rejects(
    () => loadUserOptimisations(TRADER1_UID, { firestoreDb: t1Db }),
    /Missing archive chunk/i
  );
});

test('Evaluation Profiles: atomic publication rollback, approved request protection, concurrency guard, historical immutability, and rules enforcement', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');

  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];
  const initialProfile: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_atomic',
    name: 'Emulator Atomic Evaluation',
    status: 'active',
    version: 1,
    versionId: 'sim_emu_atomic_v1',
  };

  // Orphan parent write WITHOUT version doc is rejected by firestore.rules (existsAfter/getAfter)
  await assertFails(
    setDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_orphan'), {
      ...initialProfile,
      id: 'sim_emu_orphan',
      versionId: 'sim_emu_orphan_v1',
      createdByAdminId: ADMIN_UID,
      updatedByAdminId: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Orphan version write WITHOUT parent doc is rejected by firestore.rules (existsAfter)
  await assertFails(
    setDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_orphan_ver', 'versions', 'sim_emu_orphan_ver_v1'), {
      versionId: 'sim_emu_orphan_ver_v1',
      profileId: 'sim_emu_orphan_ver',
      version: 1,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-08T10:00:00.000Z',
      createdAtUtc: '2026-12-08T10:00:00.000Z',
      publishedByAdminId: ADMIN_UID,
      changeSummary: 'Orphan version should fail',
      snapshot: initialProfile,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Unauthorized non-admin user cannot create/modify evaluation profiles, versions, notes, or audit logs
  await assertFails(
    setDoc(doc(t1Db, 'evaluation_profiles', 'sim_emu_unauth'), {
      ...initialProfile,
      id: 'sim_emu_unauth',
      versionId: 'sim_emu_unauth_v1',
      createdByAdminId: TRADER1_UID,
      updatedByAdminId: TRADER1_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(t1Db, 'evaluation_profile_audit_logs', 'audit_unauth_1'), {
      id: 'audit_unauth_1',
      adminUid: TRADER1_UID,
      action: 'profile_created',
      profileId: 'sim_emu_unauth',
      changedParameters: ['all'],
      timestampUtc: '2026-12-08T10:00:00.000Z',
      publicationStatus: 'active',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(t1Db, 'evaluation_profile_admin_notes', 'note_unauth_1'), {
      id: 'note_unauth_1',
      targetType: 'profile',
      targetId: 'sim_emu_unauth',
      adminNotes: 'Unauthorized',
      updatedAtUtc: '2026-12-08T10:00:00.000Z',
      updatedByAdminId: TRADER1_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: TRADER1_UID,
        profile: { ...initialProfile, id: 'sim_emu_unauth_svc', versionId: 'sim_emu_unauth_svc_v1' },
        mode: 'create',
        firestoreDb: t1Db,
      }),
    /permission|insufficient|PERMISSION_DENIED/i
  );

  // Valid atomic creation succeeds (parent + v1 version + audit log)
  const created = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: initialProfile,
    mode: 'create',
    changeSummary: 'Initial emulator v1',
    idempotencyKey: 'emu_v1_create_idem',
    firestoreDb: admDb,
  });
  assert.equal(created.profile.version, 1);

  const v1Snap = await getDoc(
    doc(admDb, 'evaluation_profiles', 'sim_emu_atomic', 'versions', 'sim_emu_atomic_v1')
  );
  assert.equal(v1Snap.exists(), true);
  assert.equal(v1Snap.data()?.publicationStatus, 'published');
  const v1AuditSnap = await getDoc(doc(admDb, 'evaluation_profile_audit_logs', 'audit_emu_v1_create_idem'));
  assert.equal(v1AuditSnap.exists(), true);
  assert.equal(v1AuditSnap.data()?.action, 'profile_created');

  // Non-admin user cannot mutate or delete an existing profile or version
  await assertFails(
    updateDoc(doc(t1Db, 'evaluation_profiles', 'sim_emu_atomic'), {
      profitObjectivePct: 25,
      updatedByAdminId: TRADER1_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(t1Db, 'evaluation_profiles', 'sim_emu_atomic')));

  // Seed approved request to link during v2 publication
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypassDb = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypassDb, 'evaluation_profile_requests', 'req_emu_1'), {
      id: 'req_emu_1',
      ownerId: TRADER1_UID,
      requesterDisplayName: 'Trader 1',
      requesterEmail: 't1@example.com',
      requestedName: 'Emulator Atomic Evaluation',
      reason: 'Need custom intraday rule simulation profile.',
      websiteReference: 'https://example.com',
      additionalInfo: '',
      submittedAtUtc: '2026-12-08T10:00:00.000Z',
      updatedAtUtc: '2026-12-08T10:00:00.000Z',
      status: 'approved',
      statusMessageToUser: 'Approved',
      linkedProfileId: null,
      linkedVersionId: null,
      completedAtUtc: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  // Bypassing publication to link an approved request to a non-existent profile/version is rejected by rules
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profile_requests', 'req_emu_1'), {
      linkedProfileId: 'missing_profile_id',
      linkedVersionId: 'missing_profile_id_v99',
      completedAtUtc: '2026-12-08T11:00:00.000Z',
      updatedAtUtc: '2026-12-08T11:00:00.000Z',
      updatedAt: serverTimestamp(),
    })
  );

  // Failure injection at write_version_record, write_audit_log, and link_approved_request rolls back cleanly
  for (const phase of [
    'before_transaction_commit',
    'write_version_record',
    'write_audit_log',
    'link_approved_request',
  ] as const) {
    await assert.rejects(
      () =>
        saveCloudEvaluationProfile({
          adminUid: ADMIN_UID,
          profile: { ...created.profile, profitObjectivePct: 14 },
          mode: 'replace_version',
          previousProfile: created.profile,
          requestId: 'req_emu_1',
          firestoreDb: admDb,
          beforePhase: (p) => {
            if (p === phase) throw new Error(`EMU_FAIL_${phase}`);
          },
        }),
      new RegExp(`EMU_FAIL_${phase}`)
    );

    const live = await listCloudEvaluationProfiles(false, { firestoreDb: t1Db });
    assert.equal(live.length, 1);
    assert.equal(live[0].version, 1);
    assert.equal(live[0].profitObjectivePct, basePreset.profitObjectivePct);

    const vers = await listCloudEvaluationProfileVersions('sim_emu_atomic', true, {
      firestoreDb: admDb,
    });
    assert.equal(vers.length, 1);
    assert.equal(vers[0].publicationStatus, 'published');

    const reqSnap = await getDoc(doc(admDb, 'evaluation_profile_requests', 'req_emu_1'));
    const reqData = reqSnap.data() as PropEvaluationProfileRequest;
    assert.equal(reqData.linkedProfileId, null);
    assert.equal(reqData.completedAtUtc, null);
  }

  // Successful replace_version atomically links request, supersedes v1, creates v2, and records audit log
  const v2Res = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...created.profile, profitObjectivePct: 14 },
    mode: 'replace_version',
    previousProfile: created.profile,
    requestId: 'req_emu_1',
    idempotencyKey: 'emu_v2_idem',
    firestoreDb: admDb,
  });
  assert.equal(v2Res.profile.version, 2);

  const reqCompletedSnap = await getDoc(doc(admDb, 'evaluation_profile_requests', 'req_emu_1'));
  const reqCompleted = reqCompletedSnap.data() as PropEvaluationProfileRequest;
  assert.equal(reqCompleted.linkedProfileId, 'sim_emu_atomic');
  assert.equal(reqCompleted.linkedVersionId, 'sim_emu_atomic_v2');
  assert.ok(reqCompleted.completedAtUtc);

  const v2AuditSnap = await getDoc(doc(admDb, 'evaluation_profile_audit_logs', 'audit_emu_v2_idem'));
  assert.equal(v2AuditSnap.exists(), true);
  assert.equal(v2AuditSnap.data()?.action, 'profile_version_replaced');

  // Historical immutable version snapshot modification & deletion fail even for admin
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_atomic', 'versions', 'sim_emu_atomic_v1'), {
      snapshot: { ...created.profile, profitObjectivePct: 99 },
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    deleteDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_atomic', 'versions', 'sim_emu_atomic_v1'))
  );

  // Stale concurrent admin trying to replace from v1 snapshot is blocked with ProfilePublicationConflictError
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...created.profile, dailyLossLimitPct: 3 },
        mode: 'replace_version',
        previousProfile: created.profile,
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // Idempotent retry returns committed v2 without bumping to v3
  const retryRes = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...created.profile, profitObjectivePct: 14 },
    mode: 'replace_version',
    previousProfile: created.profile,
    requestId: 'req_emu_1',
    idempotencyKey: 'emu_v2_idem',
    firestoreDb: admDb,
  });
  assert.equal(retryRes.profile.version, 2);

  // Verify immutable v1 snapshot preserved as superseded
  const postVers = await listCloudEvaluationProfileVersions('sim_emu_atomic', true, {
    firestoreDb: admDb,
  });
  assert.equal(postVers.length, 2);
  assert.equal(postVers.find((v) => v.version === 1)?.publicationStatus, 'superseded');
  assert.equal(
    postVers.find((v) => v.version === 1)?.snapshot.profitObjectivePct,
    basePreset.profitObjectivePct
  );
  assert.equal(postVers.find((v) => v.version === 2)?.publicationStatus, 'published');

  // Draft creation, in-place draft edit, and activation transition maintain rule invariants
  const draftCreated = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: {
      ...structuredClone(basePreset),
      id: 'sim_emu_draft',
      name: 'Draft Transition Profile',
      status: 'draft',
      version: 1,
      versionId: 'sim_emu_draft_v1',
    },
    mode: 'create',
    firestoreDb: admDb,
  });
  assert.equal(draftCreated.profile.status, 'draft');
  // Non-admin cannot read draft profiles
  const t1Visible = await listCloudEvaluationProfiles(false, { firestoreDb: t1Db });
  assert.equal(t1Visible.some((p) => p.id === 'sim_emu_draft'), false);

  const draftActivated = await transitionCloudProfileStatus({
    adminUid: ADMIN_UID,
    profile: draftCreated.profile,
    nextStatus: 'active',
    firestoreDb: admDb,
  });
  assert.equal(draftActivated.status, 'active');
  const draftVerAfter = await getDoc(
    doc(admDb, 'evaluation_profiles', 'sim_emu_draft', 'versions', 'sim_emu_draft_v1')
  );
  assert.equal(draftVerAfter.data()?.publicationStatus, 'published');
});

test('Evaluation Profiles: recoverable default seeding restores partial presets and missing v1 versions without overwriting existing profiles', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');

  // Non-admin user cannot seed default evaluation profiles
  await assert.rejects(
    () =>
      seedDefaultEvaluationProfilesIfEmpty(TRADER1_UID, {
        firestoreDb: t1Db,
      }),
    (err) => err instanceof EvaluationProfileSeedError && err.report.failedProfiles.length > 0
  );

  // Customize preset[0] BEFORE seeding; preset[1] exists WITHOUT _v1 version record
  const firstPreset = DEFAULT_PROP_EVALUATION_PROFILES[0];
  await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: {
      ...structuredClone(firstPreset),
      name: 'Customized Admin Preset One',
      profitObjectivePct: 16,
      status: 'active',
      version: 1,
      versionId: `${firstPreset.id}_v1`,
    },
    mode: 'create',
    firestoreDb: admDb,
  });

  const secondPreset = DEFAULT_PROP_EVALUATION_PROFILES[1];
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypassDb = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypassDb, 'evaluation_profiles', secondPreset.id), {
      ...structuredClone(secondPreset),
      name: 'Legacy Preset Two No V1',
      status: 'active',
      version: 1,
      versionId: `${secondPreset.id}_v1`,
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      updatedAtUtc: '2026-12-01T00:00:00.000Z',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      effectiveDateUtc: '2026-12-01T00:00:00.000Z',
      createdByAdminId: ADMIN_UID,
      updatedByAdminId: ADMIN_UID,
      usageCount: 3,
      sourceTag: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const thirdId = DEFAULT_PROP_EVALUATION_PROFILES[2].id;
  await assert.rejects(
    () =>
      seedDefaultEvaluationProfilesIfEmpty(ADMIN_UID, {
        firestoreDb: admDb,
        beforeProfileSeed: (pid, phase) => {
          if (pid === thirdId && phase === 'inside_transaction_before_write') {
            throw new Error('EMU_SEED_INTERRUPT');
          }
        },
      }),
    (err) => err instanceof EvaluationProfileSeedError && err.report.failedProfiles.length === 1
  );

  // Recover missing preset and run idempotently
  const recovered = await seedDefaultEvaluationProfilesIfEmpty(ADMIN_UID, {
    firestoreDb: admDb,
  });
  assert.equal(recovered.complete, true);
  assert.deepEqual(recovered.createdProfileIds, [thirdId]);
  assert.equal(recovered.skippedExistingProfileIds.includes(firstPreset.id), true);
  assert.equal(recovered.skippedExistingProfileIds.includes(secondPreset.id), true);

  // Customized preset[0] was never overwritten
  const firstAfter = await getDoc(doc(admDb, 'evaluation_profiles', firstPreset.id));
  assert.equal(firstAfter.data()?.name, 'Customized Admin Preset One');
  assert.equal(firstAfter.data()?.profitObjectivePct, 16);

  // Legacy preset[1] kept its custom name & usageCount AND had its missing _v1 version recovered
  const secondAfter = await getDoc(doc(admDb, 'evaluation_profiles', secondPreset.id));
  assert.equal(secondAfter.data()?.name, 'Legacy Preset Two No V1');
  assert.equal(secondAfter.data()?.usageCount, 3);
  const secondV1 = await getDoc(
    doc(admDb, 'evaluation_profiles', secondPreset.id, 'versions', `${secondPreset.id}_v1`)
  );
  assert.equal(secondV1.exists(), true);
  assert.equal(secondV1.data()?.publicationStatus, 'published');

  const all = await listCloudEvaluationProfiles(true, { firestoreDb: admDb });
  assert.equal(all.length, DEFAULT_PROP_EVALUATION_PROFILES.length);

  const noop = await seedDefaultEvaluationProfilesIfEmpty(ADMIN_UID, {
    firestoreDb: admDb,
  });
  assert.equal(noop.seeded, false);
  assert.equal(noop.skippedExistingProfileIds.length, DEFAULT_PROP_EVALUATION_PROFILES.length);
});

test('Batch 12.6.4 Emulator Rules: profile delete/mutation bans, snapshot consistency, request transition/completion guards, idempotency conflict, and /admins/{uid} auth', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const t2Db = traderDb(TRADER2_UID, 't2@example.com');
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];

  const v1Prof: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_remed_1',
    name: 'Remediation Guard Profile',
    status: 'active',
    version: 1,
    versionId: 'sim_emu_remed_1_v1',
  };

  const savedV1 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: v1Prof,
    mode: 'create',
    idempotencyKey: 'emu_remed_v1',
    firestoreDb: admDb,
  });

  // 1. Even an administrator CANNOT delete an evaluation profile
  await assertFails(deleteDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_remed_1')));
  const stillParent = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_remed_1'));
  assert.equal(stillParent.exists(), true);

  // 2. Direct updateDoc mutating rule parameters on an active profile WITHOUT version bump fails rules
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_remed_1'), {
      profitObjectivePct: 22,
      updatedAtUtc: '2026-12-09T02:00:00.000Z',
      updatedByAdminId: ADMIN_UID,
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Rogue version create where snapshot mismatches parent core or active status mismatch fails rules
  await assertFails(
    setDoc(
      doc(admDb, 'evaluation_profiles', 'sim_emu_remed_1', 'versions', 'sim_emu_remed_1_v9'),
      {
        versionId: 'sim_emu_remed_1_v9',
        profileId: 'sim_emu_remed_1',
        version: 1,
        publicationStatus: 'published',
        publishedAtUtc: '2026-12-09T02:00:00.000Z',
        createdAtUtc: '2026-12-09T02:00:00.000Z',
        publishedByAdminId: ADMIN_UID,
        snapshot: { ...v1Prof, profitObjectivePct: 99 },
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }
    )
  );

  // 4. Reusing idempotency key with altered payload rejects with ProfilePublicationConflictError
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...v1Prof, profitObjectivePct: 12 },
        mode: 'create',
        idempotencyKey: 'emu_remed_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 5. Archiving & verifying archived profile cannot transition directly back to active in rules or service
  const archived = await transitionCloudProfileStatus({
    adminUid: ADMIN_UID,
    profile: savedV1.profile,
    nextStatus: 'archived',
    firestoreDb: admDb,
  });
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_remed_1'), {
      status: 'active',
      updatedAtUtc: '2026-12-09T02:05:00.000Z',
      updatedByAdminId: ADMIN_UID,
      updatedAt: serverTimestamp(),
    })
  );
  await assert.rejects(
    () =>
      transitionCloudProfileStatus({
        adminUid: ADMIN_UID,
        profile: archived,
        nextStatus: 'active',
        firestoreDb: admDb,
      }),
    /archived profile/i
  );

  // Replacing archived profile with v2 succeeds
  const v2Active = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...archived, status: 'active', profitObjectivePct: 11 },
    mode: 'replace_version',
    previousProfile: archived,
    firestoreDb: admDb,
  });
  assert.equal(v2Active.profile.version, 2);
  assert.equal(v2Active.profile.status, 'active');

  // 6. Ordinary user request create rejects pre-authored statusMessageToUser; valid empty message succeeds
  await assertFails(
    setDoc(doc(t1Db, 'evaluation_profile_requests', 'req_spoof_msg_emu'), {
      id: 'req_spoof_msg_emu',
      ownerId: TRADER1_UID,
      requesterDisplayName: 'T1',
      requesterEmail: 't1@example.com',
      requestedName: 'Fake Msg Request',
      reason: 'Need custom prop simulator preset.',
      websiteReference: '',
      additionalInfo: '',
      submittedAtUtc: '2026-12-09T02:00:00.000Z',
      updatedAtUtc: '2026-12-09T02:00:00.000Z',
      status: 'submitted',
      statusMessageToUser: 'Approved by Admin',
      linkedProfileId: null,
      linkedVersionId: null,
      completedAtUtc: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  const cleanReq = await submitCloudProfileRequest({
    uid: TRADER1_UID,
    displayName: 'Trader One',
    email: 't1@example.com',
    requestedName: 'Valid Request Emu',
    reason: 'Testing clean submission invariants',
    firestoreDb: t1Db,
  });
  assert.equal(cleanReq.status, 'submitted');
  assert.equal(cleanReq.statusMessageToUser, '');

  // Admin cannot mark submitted/unlinked request completed directly in rules or service
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profile_requests', cleanReq.id), {
      completedAtUtc: '2026-12-09T02:10:00.000Z',
      updatedAtUtc: '2026-12-09T02:10:00.000Z',
      updatedAt: serverTimestamp(),
    })
  );
  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: ADMIN_UID,
        requestId: cleanReq.id,
        nextStatus: 'under_review',
        markCompleted: true,
        firestoreDb: admDb,
      }),
    /cannot be marked completed/i
  );

  // 7. /admins/{uid} doc grants dynamic admin access & /users/{uid}.role tampering cannot elevate ordinary user
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'admins', TRADER2_UID), {
      uid: TRADER2_UID,
      email: 't2@example.com',
      grantedAt: serverTimestamp(),
    });
    // Simulate tampered /users/{uid}.role = 'admin' for TRADER1_UID
    await setDoc(doc(bypass, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'T1',
      role: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const t1MockUser = {
    uid: TRADER1_UID,
    email: 't1@example.com',
    emailVerified: true,
    displayName: 'T1',
  } as unknown as User;
  const t2MockUser = {
    uid: TRADER2_UID,
    email: 't2@example.com',
    emailVerified: true,
    displayName: 'T2',
  } as unknown as User;

  assert.equal(await resolveAdminAccess(t1MockUser, { firestoreDb: t1Db }), false);
  const t1Ensured = await ensureUserProfile(t1MockUser, { firestoreDb: t1Db });
  assert.equal(t1Ensured.role, 'user');
  await assertFails(
    setDoc(doc(t1Db, 'evaluation_catalog_meta', 'default'), {
      initialized: true,
      updatedAtUtc: '2026-12-09T02:00:00.000Z',
      updatedByAdminId: TRADER1_UID,
      updatedAt: serverTimestamp(),
    })
  );

  assert.equal(await resolveAdminAccess(t2MockUser, { firestoreDb: t2Db }), true);
  const t2Ensured = await ensureUserProfile(t2MockUser, { firestoreDb: t2Db });
  assert.equal(t2Ensured.role, 'admin');
  const t2Created = await saveCloudEvaluationProfile({
    adminUid: TRADER2_UID,
    profile: {
      ...v1Prof,
      id: 'sim_t2_adm',
      name: 'Admin Doc User Profile',
      version: 1,
      versionId: 'sim_t2_adm_v1',
    },
    mode: 'create',
    firestoreDb: t2Db,
  });
  assert.equal(t2Created.profile.createdByAdminId, TRADER2_UID);
});

test('Batch 12.6.4 Emulator Service: live catalog_meta empty vs uninitialized, draft-request activation, seeding v>1 safety, and chunked evaluation report lifecycle', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const t1ClientCtx = {
    actor: { uid: TRADER1_UID, email: 't1@example.com', displayName: 'Trader 1', isAdmin: false },
    useCloud: true,
  };

  // 1. Fresh uninitialized DB returns defaults to ordinary users
  assert.equal(await isCloudEvaluationCatalogInitialized({ firestoreDb: t1Db }), false);
  const freshCatalog = await fetchEvaluationProfilesCatalog(t1ClientCtx, { firestoreDb: t1Db });
  assert.equal(freshCatalog.length, DEFAULT_PROP_EVALUATION_PROFILES.length);

  // 2. After seeding, deactivating all profiles sets catalog initialized=true and ordinary users receive []
  await seedDefaultEvaluationProfilesIfEmpty(ADMIN_UID, { firestoreDb: admDb });
  assert.equal(await isCloudEvaluationCatalogInitialized({ firestoreDb: t1Db }), true);
  const allSeeded = await listCloudEvaluationProfiles(true, { firestoreDb: admDb });
  const deactivatedSeeded: PropEvaluationProfile[] = [];
  for (const p of allSeeded) {
    deactivatedSeeded.push(
      await transitionCloudProfileStatus({
        adminUid: ADMIN_UID,
        profile: p,
        nextStatus: 'inactive',
        firestoreDb: admDb,
      })
    );
  }
  const emptiedCatalog = await fetchEvaluationProfilesCatalog(t1ClientCtx, { firestoreDb: t1Db });
  assert.deepEqual(emptiedCatalog, []);

  // 3. Approved request -> create draft -> activate transitions request atomically
  const req = await submitCloudProfileRequest({
    uid: TRADER1_UID,
    displayName: 'T1',
    email: 't1@example.com',
    requestedName: 'Emulator Draft Request Profile',
    reason: 'Verify draft->activate request linking',
    firestoreDb: t1Db,
  });
  await updateCloudProfileRequestStatus({
    adminUid: ADMIN_UID,
    requestId: req.id,
    nextStatus: 'approved',
    statusMessageToUser: 'Approved as draft',
    firestoreDb: admDb,
  });
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];
  const draftRes = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: {
      ...structuredClone(basePreset),
      id: 'sim_emu_req_draft',
      name: 'Draft Request Profile',
      status: 'draft',
      version: 1,
      versionId: 'sim_emu_req_draft_v1',
    },
    mode: 'create',
    requestId: req.id,
    firestoreDb: admDb,
  });
  assert.equal(draftRes.profile.sourceRequestId, req.id);
  const reqBeforeAct = (await getDoc(doc(admDb, 'evaluation_profile_requests', req.id))).data() as PropEvaluationProfileRequest;
  assert.equal(reqBeforeAct.linkedProfileId, null);

  await transitionCloudProfileStatus({
    adminUid: ADMIN_UID,
    profile: draftRes.profile,
    nextStatus: 'active',
    firestoreDb: admDb,
  });
  const reqAfterAct = (await getDoc(doc(admDb, 'evaluation_profile_requests', req.id))).data() as PropEvaluationProfileRequest;
  assert.equal(reqAfterAct.linkedProfileId, 'sim_emu_req_draft');
  assert.equal(reqAfterAct.linkedVersionId, 'sim_emu_req_draft_v1');
  assert.ok(reqAfterAct.completedAtUtc);

  // 4. Seeding refuses to synthesize v1 for preset at version=2 without v1
  const targetPreset = DEFAULT_PROP_EVALUATION_PROFILES[2];
  const currentTargetProfile = deactivatedSeeded.find((x) => x.id === targetPreset.id)!;
  await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: {
      ...currentTargetProfile,
      status: 'active',
      profitObjectivePct: 13,
    },
    mode: 'replace_version',
    previousProfile: currentTargetProfile,
    firestoreDb: admDb,
  });
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await deleteDoc(
      doc(bypass, 'evaluation_profiles', targetPreset.id, 'versions', `${targetPreset.id}_v1`)
    );
  });
  await assert.rejects(
    () => seedDefaultEvaluationProfilesIfEmpty(ADMIN_UID, { firestoreDb: admDb }),
    (err) =>
      err instanceof EvaluationProfileSeedError &&
      err.report.failedProfiles.some((f) => f.profileId === targetPreset.id)
  );
  const syntheticV1 = await getDoc(
    doc(admDb, 'evaluation_profiles', targetPreset.id, 'versions', `${targetPreset.id}_v1`)
  );
  assert.equal(syntheticV1.exists(), false);

  // 5. Chunked evaluation report save, overwrite shrink-to-0, missing chunk detection, and rule enforcement
  const makeEmuTimeline = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      timestampUtc: new Date(Date.UTC(2026, 11, 1) + idx * 3600_000).toISOString(),
      balance: 100_000 + idx * 10,
      equity: 100_000 + idx * 10,
      dailyLossFloor: 95_000,
      overallLossFloor: 90_000,
      profitTargetLevel: 108_000,
      dailyDrawdownPct: 0.5,
      overallDrawdownPct: 0.5,
    }));
  const chunkedReport = {
    id: 'emu_rep_1',
    ownerId: TRADER1_UID,
    strategyId: 'strat_emu_rep',
    strategyName: 'Emu Strategy',
    sourceConfigFingerprint: 'cfg_fp_emu_1',
    datasetFingerprint: 'ds_fp_emu_1',
    symbol: 'EURUSD',
    timeframe: 'H1',
    datasetProvider: 'Emulator Feed',
    isSyntheticData: true,
    evaluatedAtUtc: '2026-12-09T03:00:00.000Z',
    batchHash: 'hash_v1',
    summary: {
      totalProfilesTested: 3,
      simulatedPasses: 2,
      simulatedFails: 1,
      compliantEndedCount: 2,
    },
    results: Array.from({ length: 3 }, (_, i) => ({
      profileId: `p_${i}`,
      profileName: `Sim Profile ${i}`,
      timeline: makeEmuTimeline(1200),
    })),
  } as unknown as PropEvaluationBatchReport;

  await saveCloudUserEvaluationReport(TRADER1_UID, chunkedReport, { firestoreDb: t1Db });
  const manSnap1 = await getDoc(doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'emu_rep_1'));
  const activeChunks1 = (manSnap1.data()?.activeChunkIds as string[]) || [];
  assert.ok(activeChunks1.length > 0);
  const loaded1 = await loadCloudUserEvaluationReports(TRADER1_UID, 'strat_emu_rep', {
    firestoreDb: t1Db,
  });
  assert.equal(loaded1[0].results.length, 3);
  assert.equal(loaded1[0].results[0].timeline.length, 1200);

  // Overwrite shrinking to inline (< chunk limit) deletes all old chunks
  const inlineReport = {
    ...chunkedReport,
    batchHash: 'hash_v2',
    results: [{ profileId: 'p_compact', profileName: 'Compact', timeline: makeEmuTimeline(5) }],
  } as unknown as PropEvaluationBatchReport;
  await saveCloudUserEvaluationReport(TRADER1_UID, inlineReport, { firestoreDb: t1Db });
  const loaded2 = await loadCloudUserEvaluationReports(TRADER1_UID, 'strat_emu_rep', {
    firestoreDb: t1Db,
  });
  assert.equal(loaded2[0].results.length, 1);
  assert.equal(loaded2[0].results[0].profileId, 'p_compact');
  assert.equal(loaded2[0].results[0].timeline.length, 5);
  for (const cid of activeChunks1) {
    const oldChunk = await getDoc(
      doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'emu_rep_1', 'chunks', cid)
    );
    assert.equal(oldChunk.exists(), false);
  }

  // Write chunked again, delete one chunk via bypass, verify load throws completeness error
  await saveCloudUserEvaluationReport(TRADER1_UID, chunkedReport, { firestoreDb: t1Db });
  const manSnap2 = await getDoc(doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'emu_rep_1'));
  const activeChunks2 = (manSnap2.data()?.activeChunkIds as string[]) || [];
  assert.ok(activeChunks2.length > 0);
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await deleteDoc(
      doc(bypass, 'users', TRADER1_UID, 'evaluation_reports', 'emu_rep_1', 'chunks', activeChunks2[0])
    );
  });
  await assert.rejects(
    () => loadCloudUserEvaluationReports(TRADER1_UID, 'strat_emu_rep', { firestoreDb: t1Db }),
    /incomplete.*missing chunk/i
  );

  // Injecting unexpected fields into user evaluation report update fails rules
  await assertFails(
    updateDoc(doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'emu_rep_1'), {
      unexpectedMaliciousField: 'evil',
      updatedAt: serverTimestamp(),
    })
  );
});

test('Batch 12.6.5 Emulator: fail-closed legacy idempotency rejects unverifiable audit records and key collisions without mutating history', async () => {
  const admDb = adminDb();
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'evaluation_profile_requests', 'req_emu_1265'), {
      id: 'req_emu_1265',
      ownerId: TRADER1_UID,
      requesterDisplayName: 'T1',
      requesterEmail: 't1@example.com',
      requestedName: 'Idempotency Verification Preset',
      reason: 'Verify fail-closed idempotency in emulator.',
      websiteReference: '',
      additionalInfo: '',
      submittedAtUtc: '2026-12-09T04:00:00.000Z',
      updatedAtUtc: '2026-12-09T04:00:00.000Z',
      status: 'approved',
      statusMessageToUser: 'Approved',
      linkedProfileId: null,
      linkedVersionId: null,
      completedAtUtc: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(bypass, 'evaluation_profile_requests', 'req_emu_1265_other'), {
      id: 'req_emu_1265_other',
      ownerId: TRADER1_UID,
      requesterDisplayName: 'T1',
      requesterEmail: 't1@example.com',
      requestedName: 'Other Request',
      reason: 'Verify requestId mismatch check.',
      websiteReference: '',
      additionalInfo: '',
      submittedAtUtc: '2026-12-09T04:00:00.000Z',
      updatedAtUtc: '2026-12-09T04:00:00.000Z',
      status: 'approved',
      statusMessageToUser: 'Approved',
      linkedProfileId: null,
      linkedVersionId: null,
      completedAtUtc: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  const v1Prof: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_1265_idem',
    name: 'Idempotency Hardened Profile',
    status: 'active',
    version: 1,
    versionId: 'sim_emu_1265_idem_v1',
    profitObjectivePct: 8,
  };

  const savedV1 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: v1Prof,
    mode: 'create',
    requestId: 'req_emu_1265',
    idempotencyKey: 'emu_1265_v1',
    firestoreDb: admDb,
  });
  assert.ok(savedV1.auditLog.operationFingerprint);

  // 1. Exact retry succeeds
  const retryV1 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: v1Prof,
    mode: 'create',
    requestId: 'req_emu_1265',
    idempotencyKey: 'emu_1265_v1',
    firestoreDb: admDb,
  });
  assert.equal(retryV1.profile.versionId, savedV1.profile.versionId);

  // 2. Collision checks: payload, mode, profileId, requestId, adminUid
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...v1Prof, profitObjectivePct: 15 },
        mode: 'create',
        requestId: 'req_emu_1265',
        idempotencyKey: 'emu_1265_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: savedV1.profile,
        mode: 'replace_version',
        previousProfile: savedV1.profile,
        requestId: 'req_emu_1265',
        idempotencyKey: 'emu_1265_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...v1Prof, id: 'sim_emu_1265_other', versionId: 'sim_emu_1265_other_v1' },
        mode: 'create',
        requestId: 'req_emu_1265',
        idempotencyKey: 'emu_1265_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: v1Prof,
        mode: 'create',
        idempotencyKey: 'emu_1265_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: v1Prof,
        mode: 'create',
        requestId: 'req_emu_1265_other',
        idempotencyKey: 'emu_1265_v1',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 3. Version collision on v2->v3 reusing v1->v2 key
  const savedV2 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...savedV1.profile, profitObjectivePct: 12 },
    mode: 'replace_version',
    previousProfile: savedV1.profile,
    idempotencyKey: 'emu_1265_v2',
    firestoreDb: admDb,
  });
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...savedV2.profile, profitObjectivePct: 12 },
        mode: 'replace_version',
        previousProfile: savedV2.profile,
        idempotencyKey: 'emu_1265_v2',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 4. Legacy audit record WITHOUT operationFingerprint fails closed & stays unmodified
  const legacyProf: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_legacy_1265',
    name: 'Legacy No Fingerprint Profile',
    status: 'active',
    version: 1,
    versionId: 'sim_emu_legacy_1265_v1',
  };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_legacy_1265'), {
      ...legacyProf,
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      updatedAtUtc: '2026-12-01T00:00:00.000Z',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      effectiveDateUtc: '2026-12-01T00:00:00.000Z',
      createdByAdminId: ADMIN_UID,
      updatedByAdminId: ADMIN_UID,
      usageCount: 0,
      sourceTag: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(
      doc(bypass, 'evaluation_profiles', 'sim_emu_legacy_1265', 'versions', 'sim_emu_legacy_1265_v1'),
      {
        versionId: 'sim_emu_legacy_1265_v1',
        profileId: 'sim_emu_legacy_1265',
        version: 1,
        publicationStatus: 'published',
        publishedAtUtc: '2026-12-01T00:00:00.000Z',
        createdAtUtc: '2026-12-01T00:00:00.000Z',
        publishedByAdminId: ADMIN_UID,
        snapshot: legacyProf,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }
    );
    await setDoc(doc(bypass, 'evaluation_profile_audit_logs', 'audit_emu_legacy_no_fp'), {
      id: 'audit_emu_legacy_no_fp',
      adminUid: ADMIN_UID,
      action: 'profile_created',
      profileId: 'sim_emu_legacy_1265',
      profileName: legacyProf.name,
      previousVersion: null,
      newVersion: 1,
      changedParameters: ['created'],
      timestampUtc: '2026-12-01T00:00:00.000Z',
      publicationStatus: 'active',
      createdAt: serverTimestamp(),
    });
  });

  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: legacyProf,
        mode: 'create',
        idempotencyKey: 'emu_legacy_no_fp',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  const legacyAuditAfter = await getDoc(
    doc(admDb, 'evaluation_profile_audit_logs', 'audit_emu_legacy_no_fp')
  );
  assert.equal(legacyAuditAfter.exists(), true);
  assert.equal(legacyAuditAfter.data()?.operationFingerprint, undefined);
});

test('Batch 12.6.5 Emulator: automatic recoverable overflow supersession resumes interrupted batches, protects concurrency, and blocks non-admins', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];

  const adminCtx = {
    actor: { uid: ADMIN_UID, email: ADMIN_EMAIL, displayName: 'Admin', isAdmin: true },
    useCloud: true,
  };
  const traderCtx = {
    actor: { uid: TRADER1_UID, email: 't1@example.com', displayName: 'T1', isAdmin: false },
    useCloud: true,
  };

  // Seed active profile at v6 with 5 prior stale published versions pending supersession
  const pendingIds = Array.from({ length: 5 }, (_, idx) => `sim_emu_ovf_1265_v${idx + 1}`);
  const activeV6: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_ovf_1265',
    name: 'Emulator Overflow Recovery Profile',
    status: 'active',
    version: 6,
    versionId: 'sim_emu_ovf_1265_v6',
    profitObjectivePct: 11,
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-06T00:00:00.000Z',
    publishedAtUtc: '2026-12-06T00:00:00.000Z',
    effectiveDateUtc: '2026-12-06T00:00:00.000Z',
    createdByAdminId: ADMIN_UID,
    updatedByAdminId: ADMIN_UID,
    usageCount: 0,
    sourceTag: 'admin',
  };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_ovf_1265'), {
      ...activeV6,
      pendingSupersessionVersionIds: pendingIds,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    for (let v = 1; v <= 6; v++) {
      await setDoc(
        doc(bypass, 'evaluation_profiles', 'sim_emu_ovf_1265', 'versions', `sim_emu_ovf_1265_v${v}`),
        {
          versionId: `sim_emu_ovf_1265_v${v}`,
          profileId: 'sim_emu_ovf_1265',
          version: v,
          publicationStatus: 'published',
          publishedAtUtc: '2026-12-06T00:00:00.000Z',
          createdAtUtc: '2026-12-01T00:00:00.000Z',
          publishedByAdminId: ADMIN_UID,
          snapshot: {
            ...activeV6,
            version: v,
            versionId: `sim_emu_ovf_1265_v${v}`,
            profitObjectivePct: v === 1 ? 8 : 11,
          },
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }
      );
    }
  });

  // 1. Ordinary users cannot invoke recovery via client helper or direct Firestore rules
  await assert.rejects(
    () => recoverAdminPendingSupersessions(traderCtx, [], { firestoreDb: t1Db }),
    /PERMISSION_DENIED/i
  );
  await assertFails(
    recoverPendingEvaluationProfileSupersessions({
      adminUid: TRADER1_UID,
      profileId: 'sim_emu_ovf_1265',
      firestoreDb: t1Db,
    })
  );

  // 2. Partial failure on batch #2 preserves remaining pending IDs while batch #1 stays committed
  let emuBatchCounter = 0;
  const partialRes = await recoverAdminPendingSupersessions(adminCtx, undefined, {
    batchSize: 2,
    beforeBatch: () => {
      emuBatchCounter += 1;
      if (emuBatchCounter === 2) {
        throw new Error('EMU_OVF_MIDWAY_FAIL');
      }
    },
    firestoreDb: admDb,
  });
  assert.deepEqual(partialRes.recoveredProfileIds, []);
  assert.equal(partialRes.failedProfiles.length, 1);
  assert.equal(
    (
      await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_ovf_1265', 'versions', 'sim_emu_ovf_1265_v1'))
    ).data()?.publicationStatus,
    'superseded'
  );
  assert.equal(
    (
      await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_ovf_1265', 'versions', 'sim_emu_ovf_1265_v3'))
    ).data()?.publicationStatus,
    'published'
  );
  assert.equal(
    ((await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_ovf_1265'))).data()?.pendingSupersessionVersionIds as string[])
      .length,
    5
  );

  // 3. Admin dashboard initialization detects pending profile and finishes recovery idempotently
  const adminLoaded = await fetchEvaluationProfilesCatalog(adminCtx, { firestoreDb: admDb });
  assert.equal(
    detectPendingSupersessionProfiles(adminLoaded).some((p) => p.id === 'sim_emu_ovf_1265'),
    true
  );
  const completedRes = await recoverAdminPendingSupersessions(adminCtx, adminLoaded, {
    batchSize: 2,
    firestoreDb: admDb,
  });
  assert.deepEqual(completedRes.recoveredProfileIds, ['sim_emu_ovf_1265']);
  assert.equal(completedRes.failedProfiles.length, 0);
  assert.equal(completedRes.totalVersionsSuperseded, 3); // v3, v4, v5

  const parentFinalSnap = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_ovf_1265'));
  assert.deepEqual(parentFinalSnap.data()?.pendingSupersessionVersionIds, []);
  assert.equal(parentFinalSnap.data()?.profitObjectivePct, 11);

  const versAfter = await listCloudEvaluationProfileVersions('sim_emu_ovf_1265', true, {
    firestoreDb: admDb,
  });
  assert.equal(versAfter.filter((v) => v.publicationStatus === 'published').length, 1);
  assert.equal(versAfter.find((v) => v.version === 1)?.snapshot.profitObjectivePct, 8);

  // Repeated recovery is idempotent no-op
  const noopRes = await recoverAdminPendingSupersessions(adminCtx, undefined, { firestoreDb: admDb });
  assert.deepEqual(noopRes.detectedProfileIds, []);
  assert.equal(noopRes.totalVersionsSuperseded, 0);

  // 4. Concurrent publish adding new pending ID during cleanup stays preserved in emulator rules
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_conc_1265'), {
      ...activeV6,
      id: 'sim_emu_conc_1265',
      version: 3,
      versionId: 'sim_emu_conc_1265_v3',
      pendingSupersessionVersionIds: ['sim_emu_conc_1265_v1', 'sim_emu_conc_1265_v2'],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    for (let v = 1; v <= 3; v++) {
      await setDoc(
        doc(bypass, 'evaluation_profiles', 'sim_emu_conc_1265', 'versions', `sim_emu_conc_1265_v${v}`),
        {
          versionId: `sim_emu_conc_1265_v${v}`,
          profileId: 'sim_emu_conc_1265',
          version: v,
          publicationStatus: 'published',
          publishedAtUtc: '2026-12-06T00:00:00.000Z',
          createdAtUtc: '2026-12-01T00:00:00.000Z',
          publishedByAdminId: ADMIN_UID,
          snapshot: { ...activeV6, id: 'sim_emu_conc_1265', version: v, versionId: `sim_emu_conc_1265_v${v}` },
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }
      );
    }
  });

  const concRes = await recoverPendingEvaluationProfileSupersessions({
    adminUid: ADMIN_UID,
    profileId: 'sim_emu_conc_1265',
    beforeCleanupTx: async () => {
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const bypass = ctx.firestore() as unknown as Firestore;
        await updateDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_conc_1265'), {
          pendingSupersessionVersionIds: [
            'sim_emu_conc_1265_v1',
            'sim_emu_conc_1265_v2',
            'sim_emu_conc_1265_v99_concurrent',
          ],
          updatedAtUtc: new Date().toISOString(),
          updatedByAdminId: ADMIN_UID,
          updatedAt: serverTimestamp(),
        });
      });
    },
    firestoreDb: admDb,
  });
  assert.equal(concRes.clearedPending, false);
  assert.deepEqual(concRes.remainingPendingIds, ['sim_emu_conc_1265_v99_concurrent']);
  const concParentSnap = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_conc_1265'));
  assert.deepEqual(concParentSnap.data()?.pendingSupersessionVersionIds, [
    'sim_emu_conc_1265_v99_concurrent',
  ]);
});

test('Batch 12.6.6 HIGH-01 & LOW-02 Emulator: concurrent transactional recovery & inactive-parent published-prior-version supersession rules', async () => {
  const admDb = adminDb();
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];

  // HIGH-01: Seed active profile at v6 with 5 stale published versions pending supersession
  const pendingIds = Array.from({ length: 5 }, (_, idx) => `sim_emu_h01_v${idx + 1}`);
  const activeV6: PropEvaluationProfile = {
    ...structuredClone(basePreset),
    id: 'sim_emu_h01',
    name: 'Emulator Concurrent Overflow H01',
    status: 'active',
    version: 6,
    versionId: 'sim_emu_h01_v6',
    profitObjectivePct: 12,
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-06T00:00:00.000Z',
    publishedAtUtc: '2026-12-06T00:00:00.000Z',
    effectiveDateUtc: '2026-12-06T00:00:00.000Z',
    createdByAdminId: ADMIN_UID,
    updatedByAdminId: ADMIN_UID,
    usageCount: 0,
    sourceTag: 'admin',
  };
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_h01'), {
      ...activeV6,
      pendingSupersessionVersionIds: pendingIds,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    for (let v = 1; v <= 6; v++) {
      await setDoc(doc(bypass, 'evaluation_profiles', 'sim_emu_h01', 'versions', `sim_emu_h01_v${v}`), {
        versionId: `sim_emu_h01_v${v}`,
        profileId: 'sim_emu_h01',
        version: v,
        publicationStatus: 'published',
        publishedAtUtc: '2026-12-06T00:00:00.000Z',
        createdAtUtc: '2026-12-01T00:00:00.000Z',
        publishedByAdminId: ADMIN_UID,
        snapshot: { ...activeV6, version: v, versionId: `sim_emu_h01_v${v}` },
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });

  // Two concurrent workers run transactional slice supersession cleanly without PERMISSION_DENIED
  const [w1, w2] = await Promise.all([
    recoverPendingEvaluationProfileSupersessions({
      adminUid: ADMIN_UID,
      profileId: 'sim_emu_h01',
      batchSize: 2,
      firestoreDb: admDb,
    }).catch((err) => {
      throw new Error(`STEP_HIGH01_W1: ${err instanceof Error ? err.message : String(err)}`);
    }),
    recoverPendingEvaluationProfileSupersessions({
      adminUid: ADMIN_UID,
      profileId: 'sim_emu_h01',
      batchSize: 2,
      firestoreDb: admDb,
    }).catch((err) => {
      throw new Error(`STEP_HIGH01_W2: ${err instanceof Error ? err.message : String(err)}`);
    }),
  ]);
  assert.equal(w1.remainingPendingIds.length, 0);
  assert.equal(w2.remainingPendingIds.length, 0);
  const h01Snap = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_h01'));
  assert.deepEqual(h01Snap.data()?.pendingSupersessionVersionIds, []);
  const h01Vers = await listCloudEvaluationProfileVersions('sim_emu_h01', true, { firestoreDb: admDb });
  assert.equal(h01Vers.filter((v) => v.publicationStatus === 'published').length, 1);
  assert.equal(h01Vers.find((v) => v.version === 6)?.publicationStatus, 'published');

  // LOW-02: Inactive parent profile whose prior version is STILL 'published' must supersede prior version atomically
  const createdActive = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...structuredClone(basePreset), id: 'sim_emu_low02', versionId: 'sim_emu_low02_v1', status: 'active' },
    mode: 'create',
    firestoreDb: admDb,
  });
  const deactivated = await transitionCloudProfileStatus({
    adminUid: ADMIN_UID,
    profile: createdActive.profile,
    nextStatus: 'inactive',
    firestoreDb: admDb,
  });
  // Verify v1 is still 'published' while parent is 'inactive'
  const v1Before = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_low02', 'versions', 'sim_emu_low02_v1'));
  assert.equal(v1Before.data()?.publicationStatus, 'published');

  // Direct rule-level attempt to bump parent to v2 without superseding published v1 fails assertFails
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_low02'), {
      version: 2,
      versionId: 'sim_emu_low02_v2',
      status: 'active',
      updatedAt: serverTimestamp(),
    })
  );

  // Clean replace_version supersedes v1 -> superseded and publishes v2
  const replacedFromInactive = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...deactivated, status: 'active', profitObjectivePct: 15 },
    mode: 'replace_version',
    previousProfile: deactivated,
    firestoreDb: admDb,
  });
  assert.equal(replacedFromInactive.profile.version, 2);
  const v1After = await getDoc(doc(admDb, 'evaluation_profiles', 'sim_emu_low02', 'versions', 'sim_emu_low02_v1'));
  assert.equal(v1After.data()?.publicationStatus, 'superseded');
});

test('Batch 12.6.6 MED-01, MED-02, MED-HIGH-01, LOW-03 & LOW-04 Emulator: completion invariants, resilient seeding, injective idempotency, multi-batch report rollback & strict admin email claim', async () => {
  const admDb = adminDb();
  const t1Db = traderDb(TRADER1_UID, 't1@example.com');
  const basePreset = DEFAULT_PROP_EVALUATION_PROFILES[0];

  // MED-01: Create draft profile + submitted request, enforce completion rules
  const draftRes = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...structuredClone(basePreset), id: 'sim_emu_med01', versionId: 'sim_emu_med01_v1', status: 'draft' },
    mode: 'create',
    firestoreDb: admDb,
  });
  const reqCreated = await submitCloudProfileRequest({
    uid: TRADER1_UID,
    displayName: 'T1',
    email: 't1@example.com',
    requestedName: 'MED-01 Request',
    reason: 'Testing completion linkage rules',
    firestoreDb: t1Db,
  });

  // Rules reject linkedVersionId without linkedProfileId, and reject completedAtUtc on draft profile
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profile_requests', reqCreated.id), {
      status: 'approved',
      linkedProfileId: null,
      linkedVersionId: 'sim_emu_med01_v1',
      updatedAtUtc: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(admDb, 'evaluation_profile_requests', reqCreated.id), {
      status: 'approved',
      linkedProfileId: 'sim_emu_med01',
      linkedVersionId: 'sim_emu_med01_v1',
      completedAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    })
  );

  // Non-completed link to draft succeeds; completion rejected by service until activated
  const linkedToDraft = await updateCloudProfileRequestStatus({
    adminUid: ADMIN_UID,
    requestId: reqCreated.id,
    nextStatus: 'approved',
    linkedProfileId: 'sim_emu_med01',
    linkedVersionId: 'sim_emu_med01_v1',
    firestoreDb: admDb,
  });
  assert.equal(linkedToDraft.completedAtUtc, null);

  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: ADMIN_UID,
        requestId: reqCreated.id,
        nextStatus: 'approved',
        markCompleted: true,
        firestoreDb: admDb,
      }),
    /is active|published/i
  );

  await transitionCloudProfileStatus({
    adminUid: ADMIN_UID,
    profile: draftRes.profile,
    nextStatus: 'active',
    firestoreDb: admDb,
  });
  const completedReq = await updateCloudProfileRequestStatus({
    adminUid: ADMIN_UID,
    requestId: reqCreated.id,
    nextStatus: 'approved',
    markCompleted: true,
    firestoreDb: admDb,
  });
  assert.ok(completedReq.completedAtUtc);

  // MED-HIGH-01: Long >122-char and audit_-prefixed idempotency keys do not collide; replace_version retry without previousProfile succeeds
  const longBase = 'z'.repeat(123);
  const inj1 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...structuredClone(basePreset), id: 'sim_emu_mh_1', versionId: 'sim_emu_mh_1_v1', status: 'active' },
    mode: 'create',
    changeSummary: 'Initial summary',
    adminNotes: 'Initial note',
    idempotencyKey: `${longBase}1`,
    firestoreDb: admDb,
  });
  const inj2 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...structuredClone(basePreset), id: 'sim_emu_mh_2', versionId: 'sim_emu_mh_2_v1', status: 'draft' },
    mode: 'create',
    idempotencyKey: `${longBase}2`,
    firestoreDb: admDb,
  });
  assert.notEqual(inj1.auditLog.id, inj2.auditLog.id);

  const repV2 = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...inj1.profile, profitObjectivePct: 16 },
    mode: 'replace_version',
    previousProfile: inj1.profile,
    changeSummary: 'V2 summary',
    adminNotes: 'V2 note',
    idempotencyKey: 'audit_prefixed_key',
    firestoreDb: admDb,
  });
  assert.equal(repV2.profile.version, 2);
  // Retry without previousProfile succeeds, while altered adminNotes collides
  const repV2Retry = await saveCloudEvaluationProfile({
    adminUid: ADMIN_UID,
    profile: { ...inj1.profile, profitObjectivePct: 16 },
    mode: 'replace_version',
    changeSummary: 'V2 summary',
    adminNotes: 'V2 note',
    idempotencyKey: 'audit_prefixed_key',
    firestoreDb: admDb,
  });
  assert.equal(repV2Retry.profile.version, 2);
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: ADMIN_UID,
        profile: { ...inj1.profile, profitObjectivePct: 16 },
        mode: 'replace_version',
        changeSummary: 'V2 summary',
        adminNotes: 'TAMPERED note',
        idempotencyKey: 'audit_prefixed_key',
        firestoreDb: admDb,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // LOW-03: Multi-batch report chunk rollback in real Firestore emulator & mismatched chunkCount rule denial
  await assertFails(
    setDoc(doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'rep_bad_chunk_count'), {
      ownerId: TRADER1_UID,
      id: 'rep_bad_chunk_count',
      strategyId: 'strat_bad',
      evaluatedAtUtc: '2026-12-09T00:00:00.000Z',
      chunkCount: 2,
      activeChunkIds: ['only_one'],
      reportPayload: { id: 'rep_bad_chunk_count', strategyId: 'strat_bad', results: [] },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  const mkPts = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      timestamp: `2026-12-01T00:${String(idx % 60).padStart(2, '0')}:00.000Z`,
      equity: 100_000 + idx,
      balance: 100_000 + idx,
      drawdownPct: 0,
      dailyLossPct: 0,
      dailyLimitPct: 5,
    }));
  const multiReport = {
    id: 'rep_emu_low03',
    strategyId: 'strat_emu_low03',
    sourceConfigFingerprint: 'cfg',
    datasetFingerprint: 'ds',
    evaluatedAtUtc: '2026-12-09T00:00:00.000Z',
    sourceBacktestResultId: null,
    results: Array.from({ length: 6 }, (_, i) => ({
      profileId: `p_${i}`,
      profileName: `Profile ${i}`,
      profileVersion: 1,
      profileVersionId: `p_${i}_v1`,
      verdict: 'passed',
      verdictReason: 'All rules satisfied',
      summaryMetrics: {
        initialBalance: 100_000,
        finalBalance: 105_000,
        finalEquity: 105_000,
        totalReturnPct: 5,
        maxDailyLossPct: 1,
        maxOverallLossPct: 1,
        tradingDays: 5,
        totalTrades: 8,
        minTradingDaysRequired: 4,
        minTradesRequired: 1,
      },
      events: [],
      dailyLedger: [],
      timeline: mkPts(2200),
    })),
  } as unknown as PropEvaluationBatchReport;
  await assert.rejects(
    () =>
      saveCloudUserEvaluationReport(TRADER1_UID, multiReport, {
        firestoreDb: t1Db,
        beforeChunkBatchCommit: (batchIdx) => {
          if (batchIdx === 1) throw new Error('EMU_CHUNK_BATCH_2_FAIL');
        },
      }),
    /EMU_CHUNK_BATCH_2_FAIL/
  );
  assert.equal(
    (await getDoc(doc(t1Db, 'users', TRADER1_UID, 'evaluation_reports', 'rep_emu_low03'))).exists(),
    false
  );
  // Retry succeeds cleanly and loads back
  await saveCloudUserEvaluationReport(TRADER1_UID, multiReport, { firestoreDb: t1Db });
  const reloadedReports = await loadCloudUserEvaluationReports(TRADER1_UID, 'strat_emu_low03', {
    firestoreDb: t1Db,
  });
  assert.equal(reloadedReports.length, 1);
  assert.equal(reloadedReports[0].results[0].timeline.length, 2200);

  // LOW-04: Mixed-case & missing-email auth claims denied without /admins/{uid}; granted ONLY via /admins/{uid}
  const mixedEmailDb = testEnv
    .authenticatedContext('mixed_uid', { email: 'Blacquebeat@gmail.com', email_verified: true })
    .firestore() as unknown as Firestore;
  const noEmailDb = testEnv
    .authenticatedContext('noemail_uid', { email_verified: true })
    .firestore() as unknown as Firestore;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'users', 'mixed_uid'), {
      uid: 'mixed_uid',
      email: 'Blacquebeat@gmail.com',
      displayName: 'Mixed',
      role: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
  await assertFails(
    setDoc(doc(mixedEmailDb, 'evaluation_catalog_meta', 'test_mixed_meta'), {
      initialized: true,
      updatedAtUtc: new Date().toISOString(),
      updatedByAdminId: 'mixed_uid',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(noEmailDb, 'evaluation_catalog_meta', 'test_mixed_meta'), {
      initialized: true,
      updatedAtUtc: new Date().toISOString(),
      updatedByAdminId: 'noemail_uid',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(bypass, 'admins', 'mixed_uid'), {
      uid: 'mixed_uid',
      email: 'Blacquebeat@gmail.com',
      grantedAt: serverTimestamp(),
    });
  });
  await assertSucceeds(
    setDoc(doc(mixedEmailDb, 'evaluation_catalog_meta', 'test_mixed_meta'), {
      initialized: true,
      updatedAtUtc: new Date().toISOString(),
      updatedByAdminId: 'mixed_uid',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // MED-02: Partial preset missing v1 triggers onSeedError without synthesizing v1 and keeps remaining profiles readable
  const partialPresetId = DEFAULT_PROP_EVALUATION_PROFILES[0].id;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const bypass = ctx.firestore() as unknown as Firestore;
    const v2Preset = {
      ...structuredClone(DEFAULT_PROP_EVALUATION_PROFILES[0]),
      version: 2,
      versionId: `${partialPresetId}_v2`,
      status: 'active',
    };
    await setDoc(doc(bypass, 'evaluation_profiles', partialPresetId), {
      ...v2Preset,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(
      doc(bypass, 'evaluation_profiles', partialPresetId, 'versions', `${partialPresetId}_v2`),
      {
        versionId: `${partialPresetId}_v2`,
        profileId: partialPresetId,
        version: 2,
        publicationStatus: 'published',
        publishedAtUtc: '2026-12-01T00:00:00.000Z',
        createdAtUtc: '2026-12-01T00:00:00.000Z',
        publishedByAdminId: ADMIN_UID,
        snapshot: v2Preset,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }
    );
  });

  let emuSeedErr: unknown = null;
  const adminCatalogAfterPartial = await fetchEvaluationProfilesCatalog(
    {
      actor: { uid: ADMIN_UID, email: ADMIN_EMAIL, displayName: 'Admin', isAdmin: true },
      useCloud: true,
    },
    {
      firestoreDb: admDb,
      onSeedError: (err) => {
        emuSeedErr = err;
      },
    }
  );
  assert.ok(emuSeedErr instanceof EvaluationProfileSeedError);
  assert.ok(adminCatalogAfterPartial.length >= DEFAULT_PROP_EVALUATION_PROFILES.length);
  const synthV1 = await getDoc(
    doc(admDb, 'evaluation_profiles', partialPresetId, 'versions', `${partialPresetId}_v1`)
  );
  assert.equal(synthV1.exists(), false);
});





