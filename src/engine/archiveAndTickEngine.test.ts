import test from 'node:test';
import assert from 'node:assert/strict';
import { compress as lzmaCompress } from 'lzma1';
import { strToU8, zipSync } from 'fflate';
import {
  chunkOptimisationForCloud,
  chunkTicksColumnar,
  compactBacktestForCloud,
  compactOptimisationForCloud,
  estimateFirestoreChunkBytes,
  MAX_TICKS_PER_ARCHIVE_CHUNK,
  mergeArchiveChunkIndex,
  OptimisationArchiveIntegrityError,
  OptimisationArchiveLimitError,
  reassembleOptimisationFromCloud,
  selectChunksForRange,
  stripUndefinedForFirestore,
  unpackColumnarChunk,
  validateArchiveChunkRecord,
} from './tickArchive';
import {
  canonicalJsonStringify,
  computeOptimisationArchiveSha256,
  computeOptimisationChunkSha256,
} from './contentHash';
import { finalizeCheckpoint } from './testingLoop';
import {
  buildBinanceVisionDailyAggTradesUrl,
  buildBinanceVisionMonthlyAggTradesUrl,
  buildDukascopyHourUrl,
  decodeBinanceVisionZip,
  decodeDukascopyBi5,
  decodeDukascopyRawBytes,
  normalizeBinanceTimestampMs,
  parseBinanceVisionAggTradesCsv,
} from './archiveImporters';
import {
  getVisibleNavSections,
  isAdminSection,
  resolveAuthorizedSection,
} from './accessControl';
import {
  buildNormalizedTicksCsv,
  buildNormalizedTicksJsonPayload,
  buildOhlcBarsCsv,
  computeChunkCoverageGaps,
  computeNextArchiveExtensionRange,
  filterAdminArchives,
  filterMarketDatasets,
  filterTicksByDateWindow,
  removeChunkFromIndex,
  validateDateWindow,
} from './archiveManagement';
import { parseCsvTicks } from './marketData';
import {
  deleteUserDatasetEntry,
  loadUserDatasetEntries,
  mergeDatasetsWithUserOverrides,
  saveUserDatasetEntry,
} from '../utils/userDatasetStore';
import { PRESET_DATASETS } from './presets';
import type {
  BacktestResult,
  MarketArchiveSummary,
  OptimisationSearchSummary,
  TickRecord,
} from '../types/quant';

function makeTick(tsUtc: number, bid = 1.085, ask = 1.0852, vol = 1.5): TickRecord {
  return {
    timestampUtc: tsUtc,
    symbol: 'EURUSD',
    bid,
    ask,
    volume: vol,
    flags: 'BID_ASK',
    quoteProvenance: 'authentic_bid_ask',
    source: 'Dukascopy Historical Tick Archive (UTC)',
    qualityStatus: 'valid',
  };
}

test('tickArchive: chunkTicksColumnar partitions multi-month 12,500+ ticks into <= 5,000-tick lossless chunks and merges cleanly', () => {
  const janStart = Date.UTC(2025, 0, 1, 0, 0, 0);
  const febStart = Date.UTC(2025, 1, 1, 0, 0, 0);
  const marStart = Date.UTC(2025, 2, 1, 0, 0, 0);

  const ticks: TickRecord[] = [];
  // 11,200 ticks in Jan (3 chunks: 5000 + 5000 + 1200)
  for (let i = 0; i < 11_200; i++) {
    ticks.push(makeTick(janStart + i * 1000, 1.08 + i * 0.000001, 1.0802 + i * 0.000001, 1 + (i % 5)));
  }
  // 800 ticks in Feb (1 chunk)
  for (let i = 0; i < 800; i++) {
    ticks.push(makeTick(febStart + i * 1000, 1.09, 1.0902, 2));
  }
  // 500 ticks in Mar (1 chunk)
  for (let i = 0; i < 500; i++) {
    ticks.push(makeTick(marStart + i * 1000, 1.1, 1.1003, 3));
  }

  // Shuffle order intentionally to verify chronological sort
  const reversed = [...ticks].reverse();

  const { chunks, indexEntries } = chunkTicksColumnar({
    symbol: 'eurusd',
    source: 'Dukascopy Historical Tick Archive (UTC)',
    ticks: reversed,
    published: true,
  });

  assert.equal(chunks.length, 5);
  assert.equal(indexEntries.length, 5);
  assert.deepEqual(
    chunks.map((c) => c.chunkId),
    ['2025_01_p000', '2025_01_p001', '2025_01_p002', '2025_02_p000', '2025_03_p000']
  );

  let totalRestored = 0;
  for (const chunk of chunks) {
    assert.ok(chunk.count <= MAX_TICKS_PER_ARCHIVE_CHUNK);
    assert.equal(chunk.symbol, 'EURUSD');
    const validation = validateArchiveChunkRecord(chunk);
    assert.equal(validation.valid, true, validation.errors.join(' '));
    const restored = unpackColumnarChunk(chunk);
    assert.equal(restored.length, chunk.count);
    assert.equal(restored[0].quoteProvenance, 'authentic_bid_ask');
    totalRestored += restored.length;
    assert.equal(restored[0].timestampUtc, chunk.fromUtc);
    assert.equal(restored[restored.length - 1].timestampUtc, chunk.toUtc);
  }
  assert.equal(totalRestored, 12_500);

  // Merge with overlapping chunk replacement should not double count
  const updatedFeb = mergeArchiveChunkIndex(indexEntries, [
    { chunkId: '2025_02_p000', fromUtc: febStart, toUtc: febStart + 900_000, count: 900 },
  ]);
  assert.equal(updatedFeb.chunkCount, 5);
  assert.equal(updatedFeb.totalTicks, 12_600);
  assert.equal(updatedFeb.fromUtc, janStart);
  assert.equal(updatedFeb.toUtc, marStart + 499 * 1000);

  // Range pruning returns only chunks overlapping February -> March 2
  const selected = selectChunksForRange(
    updatedFeb.chunkIndex,
    febStart + 100_000,
    marStart + 10_000
  );
  assert.deepEqual(
    selected.map((s) => s.chunkId),
    ['2025_02_p000', '2025_03_p000']
  );
});

test('tickArchive: daily partitioning prevents intra-month overwrite collisions and preserves trade provenance + last prices', () => {
  const day1 = Date.UTC(2025, 0, 2, 12, 0, 0);
  const day2 = Date.UTC(2025, 0, 3, 12, 0, 0);
  const tradeTicks: TickRecord[] = [
    {
      timestampUtc: day1,
      symbol: 'BTCUSDT',
      bid: 94999,
      ask: 95001,
      last: 95000,
      volume: 0.4,
      flags: 'TRADE',
      quoteProvenance: 'executed_trade_estimated_spread',
      source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
      qualityStatus: 'valid',
    },
    // Exact duplicate must be deduplicated cleanly prior to slicing
    {
      timestampUtc: day1,
      symbol: 'BTCUSDT',
      bid: 94999,
      ask: 95001,
      last: 95000,
      volume: 0.4,
      flags: 'TRADE',
      quoteProvenance: 'executed_trade_estimated_spread',
      source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
      qualityStatus: 'valid',
    },
    {
      timestampUtc: day2,
      symbol: 'BTCUSDT',
      bid: 95999,
      ask: 96001,
      last: 96000,
      volume: 0.8,
      flags: 'TRADE',
      quoteProvenance: 'executed_trade_estimated_spread',
      source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
      qualityStatus: 'valid',
    },
  ];

  const { chunks } = chunkTicksColumnar({
    symbol: 'BTCUSDT',
    source: 'Binance Vision aggTrades (BTCUSDT, Trade-Derived L1 Spread)',
    ticks: tradeTicks,
    published: true,
    partitionBy: 'day',
    quoteProvenance: 'executed_trade_estimated_spread',
    flags: 'TRADE',
    includeLastPrices: true,
    maxChunkBytes: 512_000,
  });

  assert.deepEqual(
    chunks.map((c) => c.chunkId),
    ['2025_01_02_p000', '2025_01_03_p000']
  );
  assert.equal(chunks[0].count, 1);
  assert.equal(chunks[0].quoteProvenance, 'executed_trade_estimated_spread');
  assert.equal(chunks[0].flags, 'TRADE');
  assert.deepEqual(chunks[0].l, [95000]);

  const restored = unpackColumnarChunk(chunks[0]);
  assert.equal(restored[0].quoteProvenance, 'executed_trade_estimated_spread');
  assert.equal(restored[0].flags, 'TRADE');
  assert.equal(restored[0].last, 95000);
  assert.ok(estimateFirestoreChunkBytes(chunks[0]) < 10_000);

  // validateArchiveChunkRecord rejects corrupted chunks cleanly
  const badChunk = { ...chunks[0], a: [94000] }; // mismatched length & crossed spread
  const badRes = validateArchiveChunkRecord(badChunk);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.length > 0);
});

test('tickArchive: compactBacktestForCloud bounds preview docs and compactOptimisationForCloud refuses silent truncation', () => {
  const manyPoints = Array.from({ length: 2000 }, (_, i) => ({
    time: 1_700_000_000_000 + i * 3600_000,
    balance: 10_000 + i,
    equity: 10_000 + i,
    drawdownPct: 0.5,
    drawdownAbs: 50,
  }));
  const sampleResult = {
    id: 'bt-1',
    equityCurve: manyPoints,
    trades: new Array(700).fill({ id: 't' }),
    bars: new Array(900).fill({ time: 1 }),
    indicators: [{ id: 'ind1', label: 'EMA', pane: 'overlay', color: '#fff', values: new Array(900).fill(1.1) }],
  } as unknown as BacktestResult;

  const compacted = compactBacktestForCloud(sampleResult);
  assert.equal(compacted.equityCurve.length, 350);
  assert.equal(compacted.trades.length, 400);
  assert.equal(compacted.bars.length, 300);
  assert.equal(compacted.indicators[0].values.length, 300);
  assert.equal(compacted.equityCurve[349].time, manyPoints[1999].time);

  // Small optimisation summary preserves all 250 entries without truncating to 100
  const summary = {
    runs: Array.from({ length: 250 }, (_, i) => ({ id: `r_${i}`, passNumber: i + 1 })),
    top10ByProfitToDrawdown: Array.from({ length: 10 }, (_, i) => ({ id: `top_${i}`, passNumber: i + 1 })),
  } as unknown as OptimisationSearchSummary;
  const losslessSummary = compactOptimisationForCloud(summary);
  assert.equal(losslessSummary.runs.length, 250);

  // When exceeding single-doc limit, compactOptimisationForCloud throws an actionable limit error instead of silently dropping entries
  assert.throws(
    () => compactOptimisationForCloud(summary, 512),
    OptimisationArchiveLimitError
  );
});

test('tickArchive: canonicalJsonStringify + chunkOptimisationForCloud retain >100 runs and >4,000 fingerprints losslessly with SHA-256 verification', () => {
  assert.equal(
    canonicalJsonStringify({ b: 2, a: { z: -0, y: undefined, x: 1 } }),
    canonicalJsonStringify({ a: { x: 1, z: 0 }, b: 2 })
  );

  const totalRuns = 450;
  const totalFps = 8_350;
  const runs = Array.from({ length: totalRuns }, (_, i) => ({
    id: `OPT-${String(i + 1).padStart(4, '0')}`,
    passNumber: i + 1,
    params: { fast: 10 + (i % 5), slow: 20 + (i % 7) },
    netProfit: 100 + i,
    netProfitPct: 1 + i * 0.01,
    maxDrawdown: 50,
    maxDrawdownPct: 0.5,
    profitToDrawdownRatio: (100 + i) / 50,
    profitFactor: 1.5,
    winRate: 55,
    sharpeRatio: 1.1,
    deflatedSharpeRatio: 0.85,
    recoveryFactor: 2,
    expectedPayoff: 10,
    complexScore: 12,
    criterionScore: 100 + i,
    totalTrades: 20,
    winningTrades: 11,
    bestTradePnl: 30,
    isOverfitWarning: false,
    configFingerprint: `fp_${i}`,
  }));
  const testedFingerprints = Array.from({ length: totalFps }, (_, i) => `fp_${i}`);

  const checkpoint = finalizeCheckpoint({
    testRunId: 'loop_chunk_test',
    strategyId: 'strat_chunk',
    symbol: 'EURUSD',
    timeframe: 'H1',
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    configSpaceHash: 'spc_chunk1',
    totalConfigurationSpace: 25_000,
    remainingCombinations: 25_000 - totalFps,
    testedFingerprints,
    cursorIndex: totalFps,
    cursorIndexBig: String(totalFps),
    status: 'paused',
    terminationReason: 'Paused by user',
    updatedAtUtc: '2026-01-01T00:00:00.000Z',
  });

  const fullSummary = {
    runs,
    top10ByProfitToDrawdown: runs.slice(0, 10),
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: totalRuns,
    totalExecuted: totalRuns,
    profitableCount: totalRuns,
    stoppedEarly: true,
    foundProfitable: true,
    elapsedMs: 500,
    testRunId: 'loop_chunk_test',
    strategyId: 'strat_chunk',
    symbol: 'EURUSD',
    timeframe: 'H1',
    totalConfigurationSpace: 25_000,
    remainingCombinations: 25_000 - totalFps,
    checkpoint,
  } as OptimisationSearchSummary;

  const { manifestSummary, chunks, archiveFingerprint } = chunkOptimisationForCloud(fullSummary);
  assert.match(archiveFingerprint, /^sha256_[0-9a-f]{64}$/);
  assert.equal(manifestSummary.archiveVersion, 2);
  assert.equal(manifestSummary.archiveTotalRuns, totalRuns);
  assert.equal(manifestSummary.archiveTotalFingerprints, totalFps);
  // Manifest itself does not hold duplicate copies of the full runs/fingerprints arrays
  assert.equal(manifestSummary.runs.length, 0);
  assert.equal(manifestSummary.checkpoint?.testedFingerprints.length, 0);

  // 450 runs -> 3 chunks (200 + 200 + 50); 8,350 fps -> 3 chunks (4,000 + 4,000 + 350)
  assert.deepEqual(
    chunks.map((c) => c.chunkId),
    ['runs_p000', 'runs_p001', 'runs_p002', 'fp_p000', 'fp_p001', 'fp_p002']
  );
  assert.equal(manifestSummary.archiveChunkManifest?.length, 6);
  assert.equal(manifestSummary.archiveChunkManifest?.[0].startOffset, 0);
  assert.equal(manifestSummary.archiveChunkManifest?.[0].endOffset, 200);
  assert.equal(manifestSummary.archiveChunkManifest?.[2].startOffset, 400);
  assert.equal(manifestSummary.archiveChunkManifest?.[2].endOffset, 450);
  assert.equal(manifestSummary.archiveChunkManifest?.[5].startOffset, 8000);
  assert.equal(manifestSummary.archiveChunkManifest?.[5].endOffset, 8350);

  const restored = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks,
    expectedChunkIds: chunks.map((c) => c.chunkId),
    archiveFingerprint,
    archiveComplete: true,
    strict: true,
  });
  assert.equal(restored.complete, true);
  assert.equal(restored.verified, true);
  assert.equal(restored.verificationStatus, 'verified');
  assert.deepEqual(restored.missingChunkIds, []);
  assert.equal(restored.summary.runs.length, totalRuns);
  assert.equal(restored.summary.runs[0].id, 'OPT-0001');
  assert.equal(restored.summary.runs[totalRuns - 1].id, `OPT-${String(totalRuns).padStart(4, '0')}`);
  assert.equal(restored.summary.checkpoint?.testedFingerprints.length, totalFps);
  assert.equal(restored.summary.checkpoint?.testedFingerprints[0], 'fp_0');
  assert.equal(restored.summary.checkpoint?.testedFingerprints[totalFps - 1], `fp_${totalFps - 1}`);
  assert.equal(restored.summary.checkpoint?.integrityHash, checkpoint.integrityHash);

  // Storage limit exceeded throws actionable OptimisationArchiveLimitError instead of truncating
  assert.throws(
    () => chunkOptimisationForCloud(fullSummary, { maxChunks: 4 }),
    OptimisationArchiveLimitError
  );
});

test('tickArchive: SHA-256 verification rejects missing, duplicated, reordered, and corrupted chunks and marks legacy unverified', () => {
  const runs = Array.from({ length: 220 }, (_, i) => ({
    id: `OPT-${String(i + 1).padStart(4, '0')}`,
    passNumber: i + 1,
    params: { fast: 10 + (i % 5) },
    netProfit: 100 + i,
    netProfitPct: 1,
    maxDrawdown: 50,
    maxDrawdownPct: 0.5,
    profitToDrawdownRatio: 2,
    profitFactor: 1.5,
    winRate: 55,
    sharpeRatio: 1.1,
    recoveryFactor: 2,
    expectedPayoff: 10,
    complexScore: 12,
    criterionScore: 100 + i,
    totalTrades: 20,
    winningTrades: 11,
    bestTradePnl: 30,
    configFingerprint: `fp_${i}`,
  }));
  const testedFingerprints = Array.from({ length: 4_150 }, (_, i) => `fp_${i}`);
  const summary = {
    runs,
    top10ByProfitToDrawdown: runs.slice(0, 10),
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: 220,
    totalExecuted: 220,
    profitableCount: 220,
    stoppedEarly: true,
    foundProfitable: true,
    elapsedMs: 250,
    testRunId: 'loop_sec_test',
    strategyId: 'strat_sec',
    symbol: 'EURUSD',
    timeframe: 'H1',
    checkpoint: finalizeCheckpoint({
      testRunId: 'loop_sec_test',
      strategyId: 'strat_sec',
      symbol: 'EURUSD',
      timeframe: 'H1',
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      configSpaceHash: 'spc_sec',
      totalConfigurationSpace: 5_000,
      remainingCombinations: 850,
      testedFingerprints,
      cursorIndex: 4_150,
      cursorIndexBig: '4150',
      status: 'paused',
      updatedAtUtc: '2026-01-01T00:00:00.000Z',
    }),
  } as OptimisationSearchSummary;

  const { manifestSummary, chunks, archiveFingerprint } = chunkOptimisationForCloud(summary);
  const expectedIds = chunks.map((c) => c.chunkId);

  // 1) Missing chunk
  const missing = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks: chunks.slice(0, 3),
    expectedChunkIds: expectedIds,
    archiveFingerprint,
    archiveComplete: true,
  });
  assert.equal(missing.complete, false);
  assert.equal(missing.verified, false);
  assert.equal(missing.verificationStatus, 'corrupt');
  assert.deepEqual(missing.missingChunkIds, ['fp_p001']);
  assert.equal(missing.summary.runs.length, 0);
  assert.throws(
    () =>
      reassembleOptimisationFromCloud({
        manifestSummary,
        chunks: chunks.slice(0, 3),
        expectedChunkIds: expectedIds,
        archiveFingerprint,
        strict: true,
      }),
    OptimisationArchiveIntegrityError
  );

  // 2) Duplicated chunk
  const duplicated = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks: [...chunks, { ...chunks[0] }],
    expectedChunkIds: expectedIds,
    archiveFingerprint,
  });
  assert.equal(duplicated.verified, false);
  assert.equal(duplicated.verificationStatus, 'corrupt');
  assert.deepEqual(duplicated.duplicateChunkIds, ['runs_p000']);

  // 3) Reordered chunks / chunkIndex tampering
  const swappedChunks = chunks.map((ch, idx) =>
    idx === 0 ? { ...ch, chunkIndex: 1 } : idx === 1 ? { ...ch, chunkIndex: 0 } : ch
  );
  const reordered = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks: swappedChunks,
    expectedChunkIds: expectedIds,
    archiveFingerprint,
  });
  assert.equal(reordered.verified, false);
  assert.equal(reordered.verificationStatus, 'corrupt');
  assert.ok(reordered.reorderedChunkIds.length >= 2);

  // 4) Corrupted internal chunk content (1 run netProfit altered + 1 middle fingerprint altered)
  const tamperedRunChunks = chunks.map((ch) =>
    ch.chunkId === 'runs_p001'
      ? {
          ...ch,
          runs: ch.runs!.map((r, idx) => (idx === 5 ? { ...r, netProfit: r.netProfit + 999 } : r)),
        }
      : ch
  );
  const tamperedRunRes = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks: tamperedRunChunks,
    expectedChunkIds: expectedIds,
    archiveFingerprint,
  });
  assert.equal(tamperedRunRes.verified, false);
  assert.equal(tamperedRunRes.verificationStatus, 'corrupt');
  assert.deepEqual(tamperedRunRes.corruptedChunkIds, ['runs_p001']);

  const tamperedFpChunks = chunks.map((ch) =>
    ch.chunkId === 'fp_p000'
      ? {
          ...ch,
          fingerprints: ch.fingerprints!.map((f, idx) => (idx === 1500 ? 'fp_tampered' : f)),
        }
      : ch
  );
  const tamperedFpRes = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks: tamperedFpChunks,
    expectedChunkIds: expectedIds,
    archiveFingerprint,
  });
  assert.equal(tamperedFpRes.verified, false);
  assert.equal(tamperedFpRes.verificationStatus, 'corrupt');
  assert.deepEqual(tamperedFpRes.corruptedChunkIds, ['fp_p000']);

  // 5) Corrupted manifest metadata without updating digest
  const tamperedMeta = { ...manifestSummary, totalExecuted: 9999 };
  const tamperedMetaRes = reassembleOptimisationFromCloud({
    manifestSummary: tamperedMeta,
    chunks,
    expectedChunkIds: expectedIds,
    archiveFingerprint,
  });
  assert.equal(tamperedMetaRes.verified, false);
  assert.equal(tamperedMetaRes.verificationStatus, 'corrupt');
  assert.match(tamperedMetaRes.error || '', /digest mismatch/i);

  // Verify low-level SHA helper sensitivity
  const baseChunkSha = computeOptimisationChunkSha256({
    chunkId: 'runs_p000',
    chunkIndex: 0,
    chunkType: 'runs',
    count: 1,
    runs: [runs[0]],
  });
  const modArchiveSha = computeOptimisationArchiveSha256({
    archiveVersion: 2,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: 1,
    totalExecuted: 1,
    totalRuns: 1,
    totalFingerprints: 1,
    chunkManifest: [
      {
        chunkId: 'runs_p000',
        chunkIndex: 0,
        chunkType: 'runs',
        startOffset: 0,
        endOffset: 1,
        count: 1,
        contentSha256: baseChunkSha,
      },
    ],
  });
  assert.match(modArchiveSha, /^sha256_[0-9a-f]{64}$/);

  // 6) Legacy unverified archive compatibility without falsely marking verified
  const legacyManifest = {
    ...manifestSummary,
    archiveFingerprint: 'optarch_legacy1',
  };
  delete legacyManifest.archiveVersion;
  delete legacyManifest.archiveChunkManifest;
  delete legacyManifest.archiveVerified;
  delete legacyManifest.archiveVerificationStatus;

  const legacyChunks = chunks.map(({ startOffset: _s, endOffset: _e, contentSha256: _h, ...rest }) => rest);
  const legacyRestored = reassembleOptimisationFromCloud({
    manifestSummary: legacyManifest,
    chunks: legacyChunks,
    expectedChunkIds: expectedIds,
    archiveFingerprint: 'optarch_legacy1',
    archiveComplete: true,
  });
  assert.equal(legacyRestored.complete, true);
  assert.equal(legacyRestored.verified, false);
  assert.equal(legacyRestored.verificationStatus, 'unverified_legacy');
  assert.equal(legacyRestored.summary.archiveVerified, false);
  assert.equal(legacyRestored.summary.runs.length, 220);
});

test('archiveImporters: decodeDukascopyRawBytes & decodeDukascopyBi5 decompress binary 20-byte big-endian ticks losslessly', () => {
  const hourStart = Date.UTC(2025, 0, 2, 14, 0, 0);
  const raw = new Uint8Array(40);
  const dv = new DataView(raw.buffer);

  // Record 0: +250ms, ask=1.09542, bid=1.09530, askVol=2.5, bidVol=1.5
  dv.setUint32(0, 250, false);
  dv.setInt32(4, 109542, false);
  dv.setInt32(8, 109530, false);
  dv.setFloat32(12, 2.5, false);
  dv.setFloat32(16, 1.5, false);

  // Record 1: +1500ms, ask=1.09550, bid=1.09540, askVol=1.0, bidVol=3.0
  dv.setUint32(20, 1500, false);
  dv.setInt32(24, 109550, false);
  dv.setInt32(28, 109540, false);
  dv.setFloat32(32, 1.0, false);
  dv.setFloat32(36, 3.0, false);

  const direct = decodeDukascopyRawBytes({
    symbol: 'EURUSD',
    hourStartUtcMs: hourStart,
    pointValue: 100_000,
    bytes: raw,
  });
  assert.equal(direct.length, 2);
  assert.equal(direct[0].timestampUtc, hourStart + 250);
  assert.equal(direct[0].bid, 1.0953);
  assert.equal(direct[0].ask, 1.09542);
  assert.equal(direct[0].volume, 4);

  // Compress with lzma1 just like Dukascopy .bi5 and decode via decodeDukascopyBi5
  const compressed = lzmaCompress(raw, 5);
  const bi5Summary = decodeDukascopyBi5({
    symbol: 'EURUSD',
    hourStartUtcMs: hourStart,
    pointValue: 100_000,
    bi5Buffer: compressed,
  });
  assert.equal(bi5Summary.recordsAccepted, 2);
  assert.equal(bi5Summary.ticks[1].timestampUtc, hourStart + 1500);
  assert.equal(bi5Summary.ticks[1].bid, 1.0954);
  assert.equal(bi5Summary.ticks[1].ask, 1.0955);

  // URL builders
  assert.equal(
    buildDukascopyHourUrl('EURUSD', new Date(Date.UTC(2025, 0, 2, 14, 0, 0))),
    'https://datafeed.dukascopy.com/datafeed/EURUSD/2025/00/02/14h_ticks.bi5'
  );
});

test('archiveImporters: Binance Vision CSV & ZIP handle both 13-digit ms and 16-digit us epochs accurately', () => {
  assert.equal(normalizeBinanceTimestampMs(1704153600123), 1704153600123);
  assert.equal(normalizeBinanceTimestampMs(1735689600123456), 1735689600123);

  const csv = [
    'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker',
    '1001,95000.00,0.25,1,2,1704153600123,false',
    '1002,95100.00,0.50,3,4,1735689600456789,true',
  ].join('\n');

  const csvSummary = parseBinanceVisionAggTradesCsv({
    symbol: 'BTCUSDT',
    csvText: csv,
    nominalSpreadPips: 2,
    pipSize: 1,
  });
  assert.equal(csvSummary.headerSkipped, true);
  assert.equal(csvSummary.recordsAccepted, 2);
  assert.equal(csvSummary.ticks[0].timestampUtc, 1704153600123);
  assert.equal(csvSummary.ticks[0].bid, 94999);
  assert.equal(csvSummary.ticks[0].ask, 95001);
  assert.equal(csvSummary.ticks[1].timestampUtc, 1735689600456);

  const zipBytes = zipSync({ 'BTCUSDT-aggTrades-2025-01-01.csv': strToU8(csv) });
  const zipSummary = decodeBinanceVisionZip({
    symbol: 'BTCUSDT',
    zipBuffer: zipBytes,
    nominalSpreadPips: 2,
    pipSize: 1,
  });
  assert.equal(zipSummary.recordsAccepted, 2);

  assert.equal(
    buildBinanceVisionDailyAggTradesUrl('BTCUSDT', '2025-01-02'),
    'https://data.binance.vision/data/spot/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-2025-01-02.zip'
  );
  assert.equal(
    buildBinanceVisionMonthlyAggTradesUrl('ETHUSDT', '2025-01'),
    'https://data.binance.vision/data/spot/monthly/aggTrades/ETHUSDT/ETHUSDT-aggTrades-2025-01.zip'
  );
});

test('accessControl: non-admin users never receive admin-archive, supervisor, or roadmap tabs or routes', () => {
  const userTabs = getVisibleNavSections(false).map((n) => n.id);
  assert.ok(!userTabs.includes('admin-archive'));
  assert.ok(!userTabs.includes('supervisor'));
  assert.ok(!userTabs.includes('roadmap'));
  assert.deepEqual(userTabs, [
    'dashboard',
    'strategy-lab',
    'workspace',
    'market-data',
    'optimisation',
    'analytics',
  ]);

  const adminTabs = getVisibleNavSections(true).map((n) => n.id);
  assert.ok(adminTabs.includes('admin-archive'));
  assert.ok(adminTabs.includes('supervisor'));
  assert.ok(adminTabs.includes('roadmap'));

  assert.equal(isAdminSection('admin-archive'), true);
  assert.equal(isAdminSection('supervisor'), true);
  assert.equal(isAdminSection('roadmap'), true);
  assert.equal(isAdminSection('workspace'), false);

  assert.equal(resolveAuthorizedSection('admin-archive', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('supervisor', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('roadmap', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('workspace', false), 'workspace');

  assert.equal(resolveAuthorizedSection('admin-archive', true), 'admin-archive');
  assert.equal(resolveAuthorizedSection('supervisor', true), 'supervisor');
  assert.equal(resolveAuthorizedSection('roadmap', true), 'roadmap');
});

test('archiveManagement: computeChunkCoverageGaps and removeChunkFromIndex handle gaps and final-chunk bounds safely', () => {
  const c1 = { chunkId: '2025_01_01_p000', fromUtc: Date.UTC(2025, 0, 1, 0), toUtc: Date.UTC(2025, 0, 1, 10), count: 100 };
  const c2 = { chunkId: '2025_01_01_p001', fromUtc: Date.UTC(2025, 0, 1, 11), toUtc: Date.UTC(2025, 0, 1, 20), count: 150 };
  const c3 = { chunkId: '2025_01_03_p000', fromUtc: Date.UTC(2025, 0, 3, 0), toUtc: Date.UTC(2025, 0, 3, 12), count: 200 };

  const gaps = computeChunkCoverageGaps([c3, c1, c2], 6 * 60 * 60_000);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].afterChunkId, '2025_01_01_p001');
  assert.equal(gaps[0].beforeChunkId, '2025_01_03_p000');
  assert.equal(gaps[0].durationMinutes, 28 * 60);

  const afterRemoveMid = removeChunkFromIndex([c1, c2, c3], '2025_01_01_p001');
  assert.equal(afterRemoveMid.chunkCount, 2);
  assert.equal(afterRemoveMid.totalTicks, 300);
  assert.equal(afterRemoveMid.fromUtc, c1.fromUtc);
  assert.equal(afterRemoveMid.toUtc, c3.toUtc);

  const afterRemoveLast = removeChunkFromIndex([c1], '2025_01_01_p000', {
    fromUtc: c1.fromUtc,
    toUtc: c1.toUtc,
  });
  assert.equal(afterRemoveLast.chunkCount, 0);
  assert.equal(afterRemoveLast.totalTicks, 0);
  assert.ok(afterRemoveLast.fromUtc > 0);
  assert.ok(afterRemoveLast.toUtc >= afterRemoveLast.fromUtc);
});

test('archiveManagement: filtering, extension range, and CSV tick / OHLC bar exports', () => {
  const baseSpec = PRESET_DATASETS[0].instrumentSpec;
  const arcs: MarketArchiveSummary[] = [
    {
      symbol: 'EURUSD',
      provider: 'Dukascopy Historical Feed',
      archiveSource: 'dukascopy',
      provenanceType: 'downloaded',
      quoteProvenance: 'authentic_bid_ask',
      assetClass: 'Forex',
      description: 'FX major',
      published: true,
      avgSpreadPips: 0.6,
      pipSize: 0.0001,
      contractSize: 100_000,
      fromUtc: Date.UTC(2025, 0, 1),
      toUtc: Date.UTC(2025, 0, 10),
      totalTicks: 5000,
      chunkCount: 1,
      chunkIndex: [],
      instrumentSpec: baseSpec,
    },
    {
      symbol: 'BTCUSDT',
      provider: 'Binance Vision aggTrades',
      archiveSource: 'binance_vision',
      provenanceType: 'downloaded',
      quoteProvenance: 'executed_trade_estimated_spread',
      assetClass: 'Crypto',
      description: 'BTC spot',
      published: false,
      avgSpreadPips: 1.5,
      pipSize: 0.01,
      contractSize: 1,
      fromUtc: Date.UTC(2025, 1, 1),
      toUtc: Date.UTC(2025, 1, 2),
      totalTicks: 2000,
      chunkCount: 1,
      chunkIndex: [],
      instrumentSpec: baseSpec,
    },
  ];

  assert.equal(filterAdminArchives(arcs, { visibility: 'published' }).length, 1);
  assert.equal(filterAdminArchives(arcs, { provenance: 'executed_trade_estimated_spread' })[0].symbol, 'BTCUSDT');

  const ext = computeNextArchiveExtensionRange(arcs[1], Date.UTC(2025, 1, 15));
  assert.equal(ext.source, 'binance_vision');
  assert.equal(ext.fromDate, '2025-02-02');
  assert.equal(ext.toDate, '2025-02-15');

  const dsFiltered = filterMarketDatasets(
    PRESET_DATASETS,
    { EURUSD: arcs[0] },
    { provenance: 'shared_archive' }
  );
  assert.deepEqual(
    dsFiltered.map((d) => d.symbol),
    ['EURUSD']
  );

  const ticks = [
    makeTick(Date.UTC(2025, 0, 1, 0, 0), 1.081, 1.0812, 2),
    makeTick(Date.UTC(2025, 0, 1, 0, 20), 1.082, 1.0822, 3),
    makeTick(Date.UTC(2025, 0, 1, 1, 5), 1.084, 1.0842, 4),
  ];
  const tickCsv = buildNormalizedTicksCsv(ticks, 5);
  assert.ok(tickCsv.includes('quote_provenance'));
  assert.ok(tickCsv.includes('authentic_bid_ask'));

  const barsExport = buildOhlcBarsCsv(ticks, 'EURUSD', 'H1', 5);
  assert.equal(barsExport.barCount, 2);
  assert.ok(barsExport.csv.includes('time_utc,symbol,timeframe,open,high,low,close'));
});

test('userDatasetStore: merges cloud archives with user overrides and degrades safely without IndexedDB', async () => {
  const customDs = {
    ...PRESET_DATASETS[0],
    symbol: 'GBPUSD_CUSTOM',
    name: 'GBPUSD_CUSTOM Uploaded Broker Tick Feed',
    provenanceType: 'uploaded' as const,
    quoteProvenance: 'authentic_bid_ask' as const,
    isSynthetic: false,
    tickCount: 2,
  };
  const customTick = makeTick(Date.UTC(2025, 2, 1, 12, 0), 1.26, 1.2602, 1);

  const merged = mergeDatasetsWithUserOverrides({
    presets: PRESET_DATASETS,
    cloudArchives: [],
    userEntries: [
      {
        symbol: 'GBPUSD_CUSTOM',
        dataset: customDs,
        ticks: [customTick],
        updatedAt: 1,
      },
    ],
    archiveToDataset: () => PRESET_DATASETS[0],
  });

  assert.ok(merged.datasets.some((d) => d.symbol === 'GBPUSD_CUSTOM'));
  assert.equal(merged.ticksBySymbol['GBPUSD_CUSTOM']?.length, 1);

  const entriesRes = await loadUserDatasetEntries('user-1');
  assert.equal(entriesRes.ok, false);
  assert.equal(entriesRes.errorCode, 'UNAVAILABLE');
  assert.deepEqual(entriesRes.entries, []);

  const saveRes = await saveUserDatasetEntry('user-1', {
    symbol: 'GBPUSD_CUSTOM',
    dataset: customDs,
    ticks: [customTick],
    updatedAt: 1,
  });
  assert.equal(saveRes.ok, false);
  assert.equal(saveRes.errorCode, 'UNAVAILABLE');

  const delRes = await deleteUserDatasetEntry('user-1', 'GBPUSD_CUSTOM');
  assert.equal(delRes.ok, false);
  assert.equal(delRes.errorCode, 'UNAVAILABLE');
});

test('tickArchive: stripUndefinedForFirestore removes nested undefined keys while preserving nulls and primitives', () => {
  const dirty = {
    a: 1,
    b: undefined,
    nested: {
      ok: true,
      omit: undefined,
      arr: [1, undefined, { x: 'y', z: undefined }],
    },
  };
  const cleaned = stripUndefinedForFirestore(dirty) as Record<string, unknown>;
  assert.equal('b' in cleaned, false);
  const nested = cleaned.nested as Record<string, unknown>;
  assert.equal('omit' in nested, false);
  assert.deepEqual(nested.arr, [1, null, { x: 'y' }]);

  const optDirty = {
    runs: [{ id: 'OPT-0001', passNumber: 1, generation: undefined, params: { Fast: 10, Extra: undefined } }],
    top10ByProfitToDrawdown: [{ id: 'OPT-0001', passNumber: 1, generation: undefined, params: {} }],
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    totalPlanned: 1,
    totalExecuted: 1,
    generationsCompleted: undefined,
    profitableCount: 0,
    stoppedEarly: false,
    foundProfitable: false,
    pboEstimatePct: null,
    elapsedMs: 12,
  } as unknown as OptimisationSearchSummary;

  const compacted = compactOptimisationForCloud(optDirty);
  assert.equal('generationsCompleted' in compacted, false);
  assert.equal('generation' in compacted.runs[0], false);
  assert.equal('Extra' in compacted.runs[0].params, false);
  assert.equal(compacted.pboEstimatePct, null);
});

test('archiveManagement: validateDateWindow, filterTicksByDateWindow, and buildNormalizedTicksJsonPayload preserve window & provenance', () => {
  const invalidFormat = validateDateWindow('2025/01/01', '2025-01-10');
  assert.equal(invalidFormat.valid, false);
  assert.ok(invalidFormat.error?.includes('YYYY-MM-DD'));

  const inverted = validateDateWindow('2025-02-10', '2025-02-01');
  assert.equal(inverted.valid, false);
  assert.ok(inverted.error?.includes('after end date'));

  const valid = validateDateWindow('2025-01-02', '2025-01-03');
  assert.equal(valid.valid, true);

  const t1 = makeTick(Date.UTC(2025, 0, 1, 23, 59), 1.08, 1.0802);
  const t2 = makeTick(Date.UTC(2025, 0, 2, 12, 0), 1.081, 1.0812);
  const t3 = makeTick(Date.UTC(2025, 0, 3, 23, 59), 1.082, 1.0822);
  const t4 = makeTick(Date.UTC(2025, 0, 4, 0, 0), 1.083, 1.0832);

  const inWindow = filterTicksByDateWindow([t1, t2, t3, t4], '2025-01-02', '2025-01-03');
  assert.equal(inWindow.length, 2);
  assert.equal(inWindow[0].timestampUtc, t2.timestampUtc);
  assert.equal(inWindow[1].timestampUtc, t3.timestampUtc);
  assert.deepEqual(filterTicksByDateWindow([], '2025-01-02', '2025-01-03'), []);

  const synthPayload = buildNormalizedTicksJsonPayload({
    dataset: { ...PRESET_DATASETS[0], storageScope: 'synthetic_preset' },
    ticks: inWindow,
    dateFrom: '2025-01-02',
    dateTo: '2025-01-03',
  });
  assert.equal(synthPayload.isEstimatedOrSynthetic, true);
  assert.equal(synthPayload.storageScope, 'synthetic_preset');
  assert.equal(synthPayload.quoteProvenance, 'synthetic_simulator');

  const cloudPayload = buildNormalizedTicksJsonPayload({
    dataset: {
      ...PRESET_DATASETS[0],
      provenanceType: 'uploaded',
      quoteProvenance: 'authentic_bid_ask',
      storageScope: 'cloud_persisted',
      isSynthetic: false,
      provider: 'Broker L1 CSV',
    },
    ticks: inWindow,
    dateFrom: '2025-01-02',
    dateTo: '2025-01-03',
  });
  assert.equal(cloudPayload.isEstimatedOrSynthetic, false);
  assert.equal(cloudPayload.storageScope, 'cloud_persisted');
  assert.equal(cloudPayload.ticks[0].quoteProvenance, 'authentic_bid_ask');
});

test('userDatasetStore & marketData: mergeDatasetsWithUserOverrides promotes cloud_persisted and chunks 11,200-row CSV with duplicates', () => {
  const cloudDs = {
    ...PRESET_DATASETS[0],
    symbol: 'CLOUD_XAU',
    name: 'CLOUD_XAU Personal Archive',
    provenanceType: 'uploaded' as const,
    quoteProvenance: 'authentic_bid_ask' as const,
    storageScope: 'cloud_persisted' as const,
    cloudChunkCount: 3,
    isSynthetic: false,
    tickCount: 11_200,
  };
  const merged = mergeDatasetsWithUserOverrides({
    presets: PRESET_DATASETS,
    cloudArchives: [],
    userEntries: [],
    cloudUserDatasets: [cloudDs],
    archiveToDataset: () => PRESET_DATASETS[0],
  });
  const foundCloud = merged.datasets.find((d) => d.symbol === 'CLOUD_XAU');
  assert.ok(foundCloud);
  assert.equal(foundCloud?.storageScope, 'cloud_persisted');

  const lines = ['timestamp,bid,ask,last,volume'];
  const start = Date.UTC(2025, 0, 2, 0, 0, 0);
  for (let i = 0; i < 11_200; i++) {
    const ts = new Date(start + i * 1000).toISOString();
    lines.push(`${ts},2650.10,2650.30,2650.20,1.5`);
  }
  // Add an intentional duplicate row
  lines.push(`${new Date(start + 1000).toISOString()},2650.10,2650.30,2650.20,1.5`);
  const parsed = parseCsvTicks(lines.join('\n'), 'CLOUD_XAU', 'CSV: big.csv');
  assert.equal(parsed.ticks.length, 11_200);
  assert.equal(parsed.duplicatesRemoved, 1);

  const { chunks } = chunkTicksColumnar({
    symbol: 'CLOUD_XAU',
    source: 'CSV: big.csv',
    ticks: parsed.ticks,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
  });
  assert.ok(chunks.length >= 3);
  assert.equal(
    chunks.reduce((sum, c) => sum + c.count, 0),
    11_200
  );
});



