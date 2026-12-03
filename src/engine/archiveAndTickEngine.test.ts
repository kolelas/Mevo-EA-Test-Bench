import test from 'node:test';
import assert from 'node:assert/strict';
import { compress as lzmaCompress } from 'lzma1';
import { strToU8, zipSync } from 'fflate';
import {
  chunkTicksColumnar,
  compactBacktestForCloud,
  compactOptimisationForCloud,
  estimateFirestoreChunkBytes,
  MAX_TICKS_PER_ARCHIVE_CHUNK,
  mergeArchiveChunkIndex,
  selectChunksForRange,
  unpackColumnarChunk,
  validateArchiveChunkRecord,
} from './tickArchive';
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
import type { BacktestResult, OptimisationSearchSummary, TickRecord } from '../types/quant';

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

test('tickArchive: compactBacktestForCloud and compactOptimisationForCloud cap oversized arrays', () => {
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

  const summary = {
    runs: new Array(250).fill({ id: 'r', passNumber: 1 }),
    top10ByProfitToDrawdown: new Array(20).fill({ id: 'top', passNumber: 1 }),
  } as unknown as OptimisationSearchSummary;
  const compactedSummary = compactOptimisationForCloud(summary);
  assert.equal(compactedSummary.runs.length, 100);
  assert.equal(compactedSummary.top10ByProfitToDrawdown.length, 10);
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
