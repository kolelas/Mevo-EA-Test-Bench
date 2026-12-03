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
  updateDoc,
  where,
  writeBatch,
  setLogLevel,
} from 'firebase/firestore';
import {
  chunkTicksColumnar,
  compactBacktestForCloud,
  compactOptimisationForCloud,
  unpackColumnarChunk,
  validateArchiveChunkRecord,
} from './src/engine/tickArchive';
import type {
  BacktestResult,
  MarketArchiveChunkRecord,
  OptimisationSearchSummary,
  TickRecord,
} from './src/types/quant';

const PROJECT_ID = 'demo-mevo-quant-lab';
const ADMIN_UID = 'admin_uid_1';
const ADMIN_EMAIL = 'blacquebeat@gmail.com';
const TRADER1_UID = 'trader_uid_1';
const TRADER2_UID = 'trader_uid_2';

let testEnv: RulesTestEnvironment;

function parseEmulatorHostPort(): { host: string; port: number } {
  const raw = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8088';
  const [host, portStr] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(portStr) || 8088 };
}

before(async () => {
  setLogLevel('error');
  const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf-8');
  const { host, port } = parseEmulatorHostPort();
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host,
      port,
      rules,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

function adminCtx() {
  return testEnv.authenticatedContext(ADMIN_UID, {
    email: ADMIN_EMAIL,
    email_verified: true,
  });
}

function unverifiedAdminCtx() {
  return testEnv.authenticatedContext('spoof_admin_uid', {
    email: ADMIN_EMAIL,
    email_verified: false,
  });
}

function traderCtx(uid: string, email = `${uid}@example.com`, emailVerified = true) {
  return testEnv.authenticatedContext(uid, {
    email,
    email_verified: emailVerified,
  });
}

function unauthCtx() {
  return testEnv.unauthenticatedContext();
}

function baseInstrumentSpec() {
  return {
    contractSize: 100_000,
    tickSize: 0.00001,
    tickValue: 1,
    pipSize: 0.0001,
    marginLeverage: 100,
    stopOutLevelPct: 50,
    swapLongPerLot: -6.5,
    swapShortPerLot: 1.8,
    accountCurrency: 'USD',
  };
}

test('Emulator: Unauthenticated & unverified users are denied across private workspaces and admin archives', async () => {
  const unauthDb = unauthCtx().firestore();
  const unverifiedTraderDb = traderCtx('unverified_1', 'u1@example.com', false).firestore();
  const spoofAdminDb = unverifiedAdminCtx().firestore();

  // Unauthenticated access denied
  await assertFails(getDoc(doc(unauthDb, 'users', TRADER1_UID)));
  await assertFails(getDocs(collection(unauthDb, 'market_archives')));
  await assertFails(getDoc(doc(unauthDb, 'admin_config', 'roadmap_checklist')));
  await assertFails(getDocs(collection(unauthDb, 'supervisor_logs')));

  // Unverified email user cannot create own profile or touch workspace
  await assertFails(
    setDoc(doc(unverifiedTraderDb, 'users', 'unverified_1'), {
      uid: 'unverified_1',
      email: 'u1@example.com',
      displayName: 'Unverified',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Unverified admin email spoof cannot impersonate admin or write archives/admin_config
  await assertFails(
    setDoc(doc(spoofAdminDb, 'market_archives', 'EURUSD'), {
      symbol: 'EURUSD',
      provider: 'Spoof',
      archiveSource: 'dukascopy',
      provenanceType: 'downloaded',
      assetClass: 'Forex',
      description: 'Spoof',
      published: true,
      avgSpreadPips: 0.4,
      pipSize: 0.0001,
      contractSize: 100_000,
      fromUtc: 1735689600000,
      toUtc: 1735689605000,
      totalTicks: 1,
      chunkCount: 1,
      chunkIndex: [],
      instrumentSpec: baseInstrumentSpec(),
      updatedBy: 'spoof_admin_uid',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(spoofAdminDb, 'admin_config', 'roadmap_checklist')));
});

test('Emulator: User profile creation, restoration, role escalation protection, and cross-user isolation', async () => {
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();
  const trader2Db = traderCtx(TRADER2_UID, 't2@example.com', true).firestore();
  const adminDb = adminCtx().firestore();

  // Trader 1 cannot self-assign role='admin'
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'admin',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Trader 1 cannot forge timestamps
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: new Date(1_600_000_000_000),
      updatedAt: new Date(1_600_000_000_000),
    })
  );

  // Valid Trader 1 profile create + subsequent update succeeds
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    updateDoc(doc(trader1Db, 'users', TRADER1_UID), {
      displayName: 'Trader One Pro',
      updatedAt: serverTimestamp(),
    })
  );

  // Role escalation via update fails
  await assertFails(
    updateDoc(doc(trader1Db, 'users', TRADER1_UID), {
      role: 'admin',
      updatedAt: serverTimestamp(),
    })
  );

  // Trader 2 cannot read Trader 1 PII or list /users
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID)));
  await assertFails(getDocs(collection(trader2Db, 'users')));

  // Admin can read Trader 1 profile & list /users
  await assertSucceeds(getDoc(doc(adminDb, 'users', TRADER1_UID)));
  await assertSucceeds(getDocs(collection(adminDb, 'users')));
});

test('Emulator: Private workspace collections (strategies, projects, backtests, optimisations) enforce Master Gate & strict owner isolation', async () => {
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();
  const trader2Db = traderCtx(TRADER2_UID, 't2@example.com', true).firestore();

  // Master Gate: writing subcollection strategy before /users/trader_uid_1 exists must fail
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'strategies', 'strat_1'), {
      ownerId: TRADER1_UID,
      id: 'strat_1',
      name: 'Pre-profile EA',
      engine: 'pine',
      version: 'v5',
      description: 'Should be blocked until user profile exists',
      code: '//@version=5\nstrategy("S")',
      params: [],
      compiledValid: true,
      diagnostics: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Create Trader 1 and Trader 2 profile docs
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(trader2Db, 'users', TRADER2_UID), {
      uid: TRADER2_UID,
      email: 't2@example.com',
      displayName: 'Trader Two',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Trader 1 creates strategy, project, backtest, optimisation
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'strategies', 'strat_1'), {
      ownerId: TRADER1_UID,
      id: 'strat_1',
      name: 'EMA Alpha',
      engine: 'pine',
      version: 'v5',
      description: 'Test strategy',
      code: '//@version=5\nstrategy("EMA Alpha")',
      params: [],
      compiledValid: true,
      diagnostics: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'projects', 'default'), {
      ownerId: TRADER1_UID,
      projectId: 'default',
      activeStrategyId: 'strat_1',
      config: { symbol: 'EURUSD', timeframe: 'H1', lotSize: 0.2 },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'backtests', 'bt_1'), {
      ownerId: TRADER1_UID,
      id: 'bt_1',
      strategyId: 'strat_1',
      strategyName: 'EMA Alpha',
      symbol: 'EURUSD',
      timeframe: 'H1',
      executionStatus: 'executed',
      resultPayload: { id: 'bt_1', netProfit: 120.5 },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'optimisations', 'strat_1'), {
      ownerId: TRADER1_UID,
      strategyId: 'strat_1',
      evaluatedCount: 40,
      summaryPayload: { totalExecuted: 40, top10ByProfitToDrawdown: [] },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Shadow field injection rejected on strategy create
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'strategies', 'strat_shadow'), {
      ownerId: TRADER1_UID,
      id: 'strat_shadow',
      name: 'Shadow EA',
      engine: 'pine',
      version: 'v5',
      description: 'Injected field',
      code: '//@version=5\nstrategy("Shadow")',
      params: [],
      compiledValid: true,
      diagnostics: [],
      isApproved: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Trader 1 queries own workspace cleanly without composite index
  const ownBacktests = await assertSucceeds(
    getDocs(
      query(
        collection(trader1Db, 'users', TRADER1_UID, 'backtests'),
        where('ownerId', '==', TRADER1_UID)
      )
    )
  );
  assert.equal(ownBacktests.size, 1);

  // Trader 2 CANNOT read, list, update, or delete ANY of Trader 1's workspace docs
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID, 'strategies', 'strat_1')));
  await assertFails(
    getDocs(
      query(
        collection(trader2Db, 'users', TRADER1_UID, 'strategies'),
        where('ownerId', '==', TRADER1_UID)
      )
    )
  );
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID, 'projects', 'default')));
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID, 'backtests', 'bt_1')));
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID, 'optimisations', 'strat_1')));
  await assertFails(
    updateDoc(doc(trader2Db, 'users', TRADER1_UID, 'projects', 'default'), {
      activeStrategyId: 'hijacked',
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(trader2Db, 'users', TRADER1_UID, 'backtests', 'bt_1')));
});

test('Emulator: Admin vs ordinary user permissions on shared archives, draft archives, admin_config, and supervisor_logs', async () => {
  const adminDb = adminCtx().firestore();
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();

  const t0 = Date.UTC(2025, 0, 2, 10, 0, 0);
  const t1 = t0 + 1000;

  // Admin creates published EURUSD archive & chunk
  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'EURUSD'), {
      symbol: 'EURUSD',
      provider: 'Dukascopy Historical Feed (EURUSD, UTC)',
      archiveSource: 'dukascopy',
      provenanceType: 'downloaded',
      quoteProvenance: 'authentic_bid_ask',
      assetClass: 'Forex',
      description: 'Authentic L1 Bid/Ask archive',
      published: true,
      avgSpreadPips: 0.4,
      pipSize: 0.0001,
      contractSize: 100_000,
      fromUtc: t0,
      toUtc: t1,
      totalTicks: 2,
      chunkCount: 1,
      chunkIndex: [{ chunkId: '2025_01_02_p000', fromUtc: t0, toUtc: t1, count: 2 }],
      instrumentSpec: baseInstrumentSpec(),
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'EURUSD', 'chunks', '2025_01_02_p000'), {
      symbol: 'EURUSD',
      chunkId: '2025_01_02_p000',
      published: true,
      source: 'Dukascopy Historical Feed (EURUSD, UTC)',
      quoteProvenance: 'authentic_bid_ask',
      flags: 'BID_ASK',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.085, 1.0851],
      a: [1.0852, 1.0853],
      v: [1.5, 2.0],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Admin creates unpublished draft USDJPY archive & chunk
  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'USDJPY'), {
      symbol: 'USDJPY',
      provider: 'Dukascopy Historical Feed (USDJPY, UTC)',
      archiveSource: 'dukascopy',
      provenanceType: 'downloaded',
      quoteProvenance: 'authentic_bid_ask',
      assetClass: 'Forex',
      description: 'Draft archive hidden from traders',
      published: false,
      avgSpreadPips: 0.5,
      pipSize: 0.01,
      contractSize: 100_000,
      fromUtc: t0,
      toUtc: t1,
      totalTicks: 2,
      chunkCount: 1,
      chunkIndex: [{ chunkId: '2025_01_02_p000', fromUtc: t0, toUtc: t1, count: 2 }],
      instrumentSpec: baseInstrumentSpec(),
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'USDJPY', 'chunks', '2025_01_02_p000'), {
      symbol: 'USDJPY',
      chunkId: '2025_01_02_p000',
      published: false,
      source: 'Dukascopy Historical Feed (USDJPY, UTC)',
      quoteProvenance: 'authentic_bid_ask',
      flags: 'BID_ASK',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [150.1, 150.12],
      a: [150.15, 150.17],
      v: [1, 1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Admin can write & read admin_config and supervisor_logs
  await assertSucceeds(
    setDoc(doc(adminDb, 'admin_config', 'roadmap_checklist'), {
      items: [{ id: 'mvp-1', label: 'Emulator Tests', done: true }],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    setDoc(doc(adminDb, 'supervisor_logs', 'log_1'), {
      id: 'log_1',
      packageId: 'pkg_1',
      model: 'gpt-4.1',
      status: 'ok',
      createdBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Ordinary trader CAN list published archives (with where('published', '==', true)) and read published chunk
  const pubList = await assertSucceeds(
    getDocs(query(collection(trader1Db, 'market_archives'), where('published', '==', true)))
  );
  assert.equal(pubList.size, 1);
  assert.equal(pubList.docs[0].id, 'EURUSD');

  await assertSucceeds(
    getDoc(doc(trader1Db, 'market_archives', 'EURUSD', 'chunks', '2025_01_02_p000'))
  );

  // Ordinary trader CANNOT read unpublished archive, cannot list all archives unfiltered, cannot mutate archives, cannot read admin_config/supervisor_logs
  await assertFails(getDocs(collection(trader1Db, 'market_archives')));
  await assertFails(getDoc(doc(trader1Db, 'market_archives', 'USDJPY')));
  await assertFails(
    getDoc(doc(trader1Db, 'market_archives', 'USDJPY', 'chunks', '2025_01_02_p000'))
  );
  await assertFails(deleteDoc(doc(trader1Db, 'market_archives', 'EURUSD')));
  await assertFails(
    updateDoc(doc(trader1Db, 'market_archives', 'EURUSD'), {
      published: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(getDoc(doc(trader1Db, 'admin_config', 'roadmap_checklist')));
  await assertFails(getDocs(collection(trader1Db, 'supervisor_logs')));
});

test('Emulator: Real firestore.rules enforce server-side archive chunk invariants & reject malformed payloads', async () => {
  const adminDb = adminCtx().firestore();
  const t0 = Date.UTC(2025, 0, 2, 10, 0, 0);
  const t1 = t0 + 1000;

  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD'), {
      symbol: 'GBPUSD',
      provider: 'Dukascopy Historical Feed (GBPUSD, UTC)',
      archiveSource: 'dukascopy',
      provenanceType: 'downloaded',
      quoteProvenance: 'authentic_bid_ask',
      assetClass: 'Forex',
      description: 'Test archive',
      published: true,
      avgSpreadPips: 0.6,
      pipSize: 0.0001,
      contractSize: 100_000,
      fromUtc: t0,
      toUtc: t1,
      totalTicks: 2,
      chunkCount: 1,
      chunkIndex: [],
      instrumentSpec: baseInstrumentSpec(),
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 1. Array length mismatch (count = 3 but arrays have 2)
  await assertFails(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD', 'chunks', 'bad_len'), {
      symbol: 'GBPUSD',
      chunkId: 'bad_len',
      published: true,
      source: 'Dukascopy',
      quoteProvenance: 'authentic_bid_ask',
      fromUtc: t0,
      toUtc: t1,
      count: 3,
      t: [t0, t1],
      b: [1.25, 1.251],
      a: [1.2502, 1.2512],
      v: [1, 1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 2. Crossed quote (ask < bid)
  await assertFails(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD', 'chunks', 'bad_spread'), {
      symbol: 'GBPUSD',
      chunkId: 'bad_spread',
      published: true,
      source: 'Dukascopy',
      quoteProvenance: 'authentic_bid_ask',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.251, 1.252],
      a: [1.25, 1.2522],
      v: [1, 1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Non-positive bid price
  await assertFails(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD', 'chunks', 'bad_bid'), {
      symbol: 'GBPUSD',
      chunkId: 'bad_bid',
      published: true,
      source: 'Dukascopy',
      quoteProvenance: 'authentic_bid_ask',
      fromUtc: t0,
      toUtc: t1,
      count: 1,
      t: [t0],
      b: [0],
      a: [1.25],
      v: [1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 4. Timestamp out of chunk [fromUtc, toUtc] bounds
  await assertFails(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD', 'chunks', 'bad_bounds'), {
      symbol: 'GBPUSD',
      chunkId: 'bad_bounds',
      published: true,
      source: 'Dukascopy',
      quoteProvenance: 'authentic_bid_ask',
      fromUtc: t0 + 500,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.25, 1.251],
      a: [1.2502, 1.2512],
      v: [1, 1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 5. Invalid quoteProvenance enum rejected
  await assertFails(
    setDoc(doc(adminDb, 'market_archives', 'GBPUSD', 'chunks', 'bad_prov'), {
      symbol: 'GBPUSD',
      chunkId: 'bad_prov',
      published: true,
      source: 'Dukascopy',
      quoteProvenance: 'fabricated_l1',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.25, 1.251],
      a: [1.2502, 1.2512],
      v: [1, 1],
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('Emulator: Large multi-chunk columnar write & retrieval preserves 11,500+ ticks and provenance across chunk boundaries', async () => {
  const adminDb = adminCtx().firestore();
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();

  const day1Start = Date.UTC(2025, 0, 2, 0, 0, 0);
  const day2Start = Date.UTC(2025, 0, 3, 0, 0, 0);
  const ticks: TickRecord[] = [];
  for (let i = 0; i < 6_500; i++) {
    ticks.push({
      timestampUtc: day1Start + i * 1000,
      symbol: 'BTCUSDT',
      bid: 95000 + (i % 20),
      ask: 95002 + (i % 20),
      last: 95001 + (i % 20),
      volume: 0.5,
      flags: 'TRADE',
      quoteProvenance: 'executed_trade_estimated_spread',
      source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
      qualityStatus: 'valid',
    });
  }
  for (let i = 0; i < 5_000; i++) {
    ticks.push({
      timestampUtc: day2Start + i * 1000,
      symbol: 'BTCUSDT',
      bid: 95100 + (i % 20),
      ask: 95102 + (i % 20),
      last: 95101 + (i % 20),
      volume: 0.75,
      flags: 'TRADE',
      quoteProvenance: 'executed_trade_estimated_spread',
      source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
      qualityStatus: 'valid',
    });
  }

  const { chunks, indexEntries } = chunkTicksColumnar({
    symbol: 'BTCUSDT',
    source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
    ticks,
    published: true,
    partitionBy: 'day',
    quoteProvenance: 'executed_trade_estimated_spread',
    flags: 'TRADE',
    includeLastPrices: true,
  });

  assert.equal(chunks.length, 3); // day1: 5000 + 1500, day2: 5000
  for (const ch of chunks) {
    const check = validateArchiveChunkRecord(ch);
    assert.equal(check.valid, true, check.errors.join(' '));
  }

  // Write parent manifest first (Master Gate)
  await assertSucceeds(
    setDoc(doc(adminDb, 'market_archives', 'BTCUSDT'), {
      symbol: 'BTCUSDT',
      provider: 'Binance Vision aggTrades (BTCUSDT, Est. Spread)',
      archiveSource: 'binance_vision',
      provenanceType: 'downloaded',
      quoteProvenance: 'executed_trade_estimated_spread',
      assetClass: 'Crypto',
      description: 'Trade-derived L1 archive',
      published: true,
      avgSpreadPips: 2,
      pipSize: 1,
      contractSize: 1,
      fromUtc: ticks[0].timestampUtc,
      toUtc: ticks[ticks.length - 1].timestampUtc,
      totalTicks: 11_500,
      chunkCount: chunks.length,
      chunkIndex: indexEntries,
      instrumentSpec: baseInstrumentSpec(),
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Batch write all 3 columnar chunks to emulator
  const batch = writeBatch(adminDb);
  for (const chunk of chunks) {
    batch.set(doc(adminDb, 'market_archives', 'BTCUSDT', 'chunks', chunk.chunkId), {
      ...chunk,
      updatedBy: ADMIN_UID,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  await assertSucceeds(batch.commit());

  // Verified trader reads chunks back and verifies lossless reconstruction + provenance preservation
  const restored: TickRecord[] = [];
  for (const entry of indexEntries) {
    const snap = await assertSucceeds(
      getDoc(doc(trader1Db, 'market_archives', 'BTCUSDT', 'chunks', entry.chunkId))
    );
    const data = snap.data() as MarketArchiveChunkRecord;
    restored.push(...unpackColumnarChunk(data));
  }

  assert.equal(restored.length, 11_500);
  assert.equal(restored[0].quoteProvenance, 'executed_trade_estimated_spread');
  assert.equal(restored[0].flags, 'TRADE');
  assert.equal(restored[0].last, 95001);
  assert.equal(restored[11_499].timestampUtc, ticks[11_499].timestampUtc);
  assert.equal(restored[11_499].quoteProvenance, 'executed_trade_estimated_spread');
});

test('Emulator: Cloud compaction strips undefined fields so setDoc and updateDoc succeed on optimisations and backtests', async () => {
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  const strategyId = 'mt5-import-mx7s2t9s-6sr4';
  const optRef = doc(trader1Db, 'users', TRADER1_UID, 'optimisations', strategyId);

  const geneticSummary = compactOptimisationForCloud({
    runs: [
      {
        id: 'OPT-0001',
        passNumber: 1,
        generation: 1,
        params: { FastPeriod: 12 },
        netProfit: 120,
        netProfitPct: 1.2,
        maxDrawdown: 30,
        maxDrawdownPct: 0.3,
        profitToDrawdownRatio: 4,
        profitFactor: 1.5,
        winRate: 60,
        sharpeRatio: 1.4,
        deflatedSharpeRatio: 0.8,
        recoveryFactor: 4,
        expectedPayoff: 12,
        complexScore: 10,
        criterionScore: 10,
        totalTrades: 10,
        winningTrades: 6,
        bestTradePnl: 40,
        isOverfitWarning: true,
      },
    ],
    top10ByProfitToDrawdown: [],
    algorithm: 'genetic',
    criterion: 'complex_max',
    totalPlanned: 1,
    totalExecuted: 1,
    generationsCompleted: 1,
    profitableCount: 1,
    stoppedEarly: false,
    foundProfitable: true,
    pboEstimatePct: null,
    elapsedMs: 15,
  } as OptimisationSearchSummary);

  await assertSucceeds(
    setDoc(optRef, {
      ownerId: TRADER1_UID,
      strategyId,
      evaluatedCount: geneticSummary.totalExecuted,
      summaryPayload: geneticSummary,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Subsequent slow_complete run has optional generation & generationsCompleted unset (explicit undefined in caller object)
  const slowSummary = compactOptimisationForCloud({
    runs: [
      {
        id: 'OPT-0001',
        passNumber: 1,
        generation: undefined,
        params: { FastPeriod: 15 },
        netProfit: 220,
        netProfitPct: 2.2,
        maxDrawdown: 25,
        maxDrawdownPct: 0.25,
        profitToDrawdownRatio: 8.8,
        profitFactor: 1.9,
        winRate: 65,
        sharpeRatio: 1.8,
        deflatedSharpeRatio: 0.9,
        recoveryFactor: 8.8,
        expectedPayoff: 22,
        complexScore: 15,
        criterionScore: 15,
        totalTrades: 10,
        winningTrades: 7,
        bestTradePnl: 55,
        isOverfitWarning: false,
      },
    ],
    top10ByProfitToDrawdown: [],
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    totalPlanned: 1,
    totalExecuted: 1,
    generationsCompleted: undefined,
    profitableCount: 1,
    stoppedEarly: false,
    foundProfitable: true,
    pboEstimatePct: null,
    elapsedMs: 12,
  } as OptimisationSearchSummary);

  await assertSucceeds(
    updateDoc(optRef, {
      evaluatedCount: slowSummary.totalExecuted,
      summaryPayload: slowSummary,
      updatedAt: serverTimestamp(),
    })
  );

  const btRef = doc(trader1Db, 'users', TRADER1_UID, 'backtests', 'bt_undef_1');
  const cleanBt = compactBacktestForCloud({
    id: 'bt_undef_1',
    createdAt: new Date().toISOString(),
    config: {
      strategyId,
      strategyName: 'Imported MT5 EA',
      engine: 'mt5',
      symbol: 'EURUSD',
      provider: 'Archive',
      timeframe: 'H1',
      dateFrom: '2025-01-01',
      dateTo: '2025-02-01',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 7,
      spreadPips: 0.4,
      slippagePips: 0.1,
      simulationMode: 'precision_tick',
      modellingMode: undefined,
      params: { FastPeriod: 15 },
    },
    engineVersion: '1.0',
    executionBackend: 'ts_research_approximation',
    executed: true,
    nonExecutionReason: undefined,
    provenanceType: 'downloaded',
    isSyntheticData: false,
    dataQuality: {
      provider: 'Archive',
      totalTicksProcessed: 100,
      validTicksPct: 100,
      gapsDetected: 0,
      duplicatesRemoved: 0,
      isIncomplete: false,
      summary: undefined,
    },
    bars: [],
    trades: [],
    equityCurve: [],
    indicators: [],
    analytics: {} as BacktestResult['analytics'],
    executionTimeMs: 5,
    logs: [],
  });

  await assertSucceeds(
    setDoc(btRef, {
      ownerId: TRADER1_UID,
      id: 'bt_undef_1',
      strategyId,
      strategyName: 'Imported MT5 EA',
      symbol: 'EURUSD',
      timeframe: 'H1',
      executionStatus: 'executed',
      resultPayload: cleanBt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
});

test('Emulator: Private user datasets (/users/{uid}/datasets + chunks) enforce Master Gate, strict admin exclusion, cross-user isolation, and chunk validation', async () => {
  const adminDb = adminCtx().firestore();
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();
  const trader2Db = traderCtx(TRADER2_UID, 't2@example.com', true).firestore();
  const unverifiedDb = traderCtx('unverified_ds', 'u@example.com', false).firestore();
  const unauthDb = unauthCtx().firestore();

  const t0 = Date.UTC(2025, 1, 1, 10, 0, 0);
  const t1 = t0 + 1000;

  // 1. Master Gate: writing dataset manifest before /users/{uid} exists fails
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      dataset: {
        symbol: 'EURUSD_PRIV',
        provider: 'Broker CSV',
        provenanceType: 'uploaded',
        quoteProvenance: 'authentic_bid_ask',
      },
      chunkCount: 1,
      totalTicks: 2,
      fromUtc: t0,
      toUtc: t1,
      chunkIndex: [{ chunkId: '2025_02_01_p000', fromUtc: t0, toUtc: t1, count: 2 }],
      fingerprint: 'fp-1',
      uploadComplete: false,
      committedChunks: 0,
      plannedChunks: 1,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // Create Trader 1 user profile
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 2. Writing a chunk before the parent dataset manifest exists must fail (Master Gate)
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks', '2025_02_01_p000'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      chunkId: '2025_02_01_p000',
      source: 'Broker CSV',
      quoteProvenance: 'authentic_bid_ask',
      flags: 'BID_ASK',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.085, 1.0851],
      a: [1.0852, 1.0853],
      v: [1, 2],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 3. Shadow field injection on dataset manifest fails
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      dataset: {
        symbol: 'EURUSD_PRIV',
        provider: 'Broker CSV',
        provenanceType: 'uploaded',
        quoteProvenance: 'authentic_bid_ask',
      },
      chunkCount: 1,
      totalTicks: 2,
      fromUtc: t0,
      toUtc: t1,
      chunkIndex: [],
      fingerprint: 'fp-1',
      uploadComplete: false,
      committedChunks: 0,
      plannedChunks: 1,
      adminOverride: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 4. Valid private dataset manifest + checkpoint update succeeds
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      dataset: {
        symbol: 'EURUSD_PRIV',
        provider: 'Broker CSV',
        provenanceType: 'uploaded',
        quoteProvenance: 'authentic_bid_ask',
      },
      chunkCount: 0,
      totalTicks: 0,
      fromUtc: t0,
      toUtc: t1,
      chunkIndex: [],
      fingerprint: 'fp-1',
      uploadComplete: false,
      committedChunks: 0,
      plannedChunks: 1,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 5. Malformed chunk (crossed spread / array length mismatch) is rejected
  await assertFails(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks', 'bad_chunk'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      chunkId: 'bad_chunk',
      source: 'Broker CSV',
      quoteProvenance: 'authentic_bid_ask',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.086, 1.0861],
      a: [1.085, 1.0862],
      v: [1, 2],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  // 6. Valid chunk write + manifest completion update succeed
  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks', '2025_02_01_p000'), {
      ownerId: TRADER1_UID,
      symbol: 'EURUSD_PRIV',
      chunkId: '2025_02_01_p000',
      source: 'Broker CSV',
      quoteProvenance: 'authentic_bid_ask',
      flags: 'BID_ASK',
      fromUtc: t0,
      toUtc: t1,
      count: 2,
      t: [t0, t1],
      b: [1.085, 1.0851],
      a: [1.0852, 1.0853],
      v: [1, 2],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    updateDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV'), {
      chunkCount: 1,
      totalTicks: 2,
      chunkIndex: [{ chunkId: '2025_02_01_p000', fromUtc: t0, toUtc: t1, count: 2 }],
      uploadComplete: true,
      committedChunks: 1,
      updatedAt: serverTimestamp(),
    })
  );

  // Owner can list own datasets and chunks with where('ownerId', '==', uid)
  const ownList = await assertSucceeds(
    getDocs(query(collection(trader1Db, 'users', TRADER1_UID, 'datasets'), where('ownerId', '==', TRADER1_UID)))
  );
  assert.equal(ownList.size, 1);

  // 7. STRICT ADMIN EXCLUSION: Admin CANNOT get, list, update, or delete Trader 1's private datasets or chunks
  await assertFails(getDoc(doc(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV')));
  await assertFails(
    getDocs(query(collection(adminDb, 'users', TRADER1_UID, 'datasets'), where('ownerId', '==', TRADER1_UID)))
  );
  await assertFails(
    getDoc(doc(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks', '2025_02_01_p000'))
  );
  await assertFails(
    getDocs(
      query(
        collection(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks'),
        where('ownerId', '==', TRADER1_UID)
      )
    )
  );
  await assertFails(
    updateDoc(doc(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV'), {
      uploadComplete: false,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(deleteDoc(doc(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV')));
  await assertFails(
    deleteDoc(doc(adminDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV', 'chunks', '2025_02_01_p000'))
  );

  // 8. Other traders, unverified, and unauthenticated users are all denied
  await assertFails(getDoc(doc(trader2Db, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV')));
  await assertFails(getDoc(doc(unverifiedDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV')));
  await assertFails(getDoc(doc(unauthDb, 'users', TRADER1_UID, 'datasets', 'EURUSD_PRIV')));
});

test('Emulator: Private user dataset multi-chunk roundtrip (>11,000 ticks) and clean chunk + manifest deletion', async () => {
  const trader1Db = traderCtx(TRADER1_UID, 't1@example.com', true).firestore();

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID), {
      uid: TRADER1_UID,
      email: 't1@example.com',
      displayName: 'Trader One',
      role: 'user',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  const dayStart = Date.UTC(2025, 2, 5, 0, 0, 0);
  const ticks: TickRecord[] = [];
  for (let i = 0; i < 11_100; i++) {
    ticks.push({
      timestampUtc: dayStart + i * 1000,
      symbol: 'XAUUSD_PRIV',
      bid: 2850.1 + (i % 15) * 0.01,
      ask: 2850.3 + (i % 15) * 0.01,
      volume: 1.25,
      flags: 'BID_ASK',
      quoteProvenance: 'authentic_bid_ask',
      source: 'Private Broker Export',
      qualityStatus: 'valid',
    });
  }

  const { chunks, indexEntries } = chunkTicksColumnar({
    symbol: 'XAUUSD_PRIV',
    source: 'Private Broker Export',
    ticks,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
  });
  assert.equal(chunks.length, 3);

  await assertSucceeds(
    setDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD_PRIV'), {
      ownerId: TRADER1_UID,
      symbol: 'XAUUSD_PRIV',
      dataset: {
        symbol: 'XAUUSD_PRIV',
        provider: 'Private Broker Export',
        provenanceType: 'uploaded',
        quoteProvenance: 'authentic_bid_ask',
        storageScope: 'cloud_persisted',
      },
      chunkCount: chunks.length,
      totalTicks: ticks.length,
      fromUtc: ticks[0].timestampUtc,
      toUtc: ticks[ticks.length - 1].timestampUtc,
      chunkIndex: indexEntries,
      fingerprint: 'fp-xau-11100',
      uploadComplete: true,
      committedChunks: chunks.length,
      plannedChunks: chunks.length,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  const batch = writeBatch(trader1Db);
  for (const ch of chunks) {
    batch.set(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD_PRIV', 'chunks', ch.chunkId), {
      ownerId: TRADER1_UID,
      symbol: ch.symbol,
      chunkId: ch.chunkId,
      source: ch.source,
      quoteProvenance: ch.quoteProvenance,
      flags: ch.flags,
      fromUtc: ch.fromUtc,
      toUtc: ch.toUtc,
      count: ch.count,
      t: ch.t,
      b: ch.b,
      a: ch.a,
      v: ch.v,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  await assertSucceeds(batch.commit());

  // Cross-session retrieval on the same owner account restores all 11,100 ticks losslessly
  const chunkSnap = await assertSucceeds(
    getDocs(
      query(
        collection(trader1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD_PRIV', 'chunks'),
        where('ownerId', '==', TRADER1_UID)
      )
    )
  );
  assert.equal(chunkSnap.size, 3);
  const unpacked: TickRecord[] = [];
  for (const d of chunkSnap.docs) {
    unpacked.push(...unpackColumnarChunk(d.data() as MarketArchiveChunkRecord));
  }
  unpacked.sort((a, b) => a.timestampUtc - b.timestampUtc);
  assert.equal(unpacked.length, 11_100);
  assert.equal(unpacked[0].quoteProvenance, 'authentic_bid_ask');
  assert.equal(unpacked[11_099].timestampUtc, ticks[11_099].timestampUtc);

  // Clean deletion removes all chunks and parent manifest
  const delBatch = writeBatch(trader1Db);
  for (const d of chunkSnap.docs) {
    delBatch.delete(d.ref);
  }
  delBatch.delete(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD_PRIV'));
  await assertSucceeds(delBatch.commit());

  const afterDelManifest = await assertSucceeds(
    getDoc(doc(trader1Db, 'users', TRADER1_UID, 'datasets', 'XAUUSD_PRIV'))
  );
  assert.equal(afterDelManifest.exists(), false);
});


