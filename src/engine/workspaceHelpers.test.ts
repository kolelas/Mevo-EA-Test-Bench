import test from 'node:test';
import assert from 'node:assert/strict';
import type { BacktestConfig, DatasetInfo, TickRecord, TradeRecord } from '../types/quant';
import {
  buildWatchlistSparkline,
  computeAttemptQualityScore,
  computeConfigFingerprint,
  computeDailyPnlSeries,
  computeManualComparisonDelta,
  computeWeekdayPerformance,
  filterAndGroupWatchlist,
  splitTicksInSampleOutOfSample,
} from './workspaceHelpers';
import { PRESET_DATASETS } from './presets';

function makeConfig(overrides: Partial<BacktestConfig> = {}): BacktestConfig {
  return {
    strategyId: 'strat-1',
    strategyName: 'Test EA',
    engine: 'pine',
    symbol: 'EURUSD',
    provider: 'Synthetic',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-30',
    initialCapital: 10000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.8,
    slippagePips: 0.2,
    simulationMode: 'precision_tick',
    modellingMode: 'real_ticks',
    params: { fastLen: 9, slowLen: 26 },
    ...overrides,
  };
}

test('computeConfigFingerprint is deterministic across param key order and changes on edits', () => {
  const cfgA = makeConfig({ params: { fastLen: 9, slowLen: 26 } });
  const cfgB = makeConfig({ params: { slowLen: 26, fastLen: 9 } });
  const cfgChanged = makeConfig({ params: { fastLen: 12, slowLen: 26 } });

  assert.equal(computeConfigFingerprint(cfgA, 'strat-1'), computeConfigFingerprint(cfgB, 'strat-1'));
  assert.notEqual(
    computeConfigFingerprint(cfgA, 'strat-1'),
    computeConfigFingerprint(cfgChanged, 'strat-1')
  );
  assert.notEqual(
    computeConfigFingerprint(cfgA, 'strat-1'),
    computeConfigFingerprint(cfgA, 'strat-2')
  );
});

test('computeDailyPnlSeries & computeWeekdayPerformance aggregate closed trade PnL accurately', () => {
  const monTs = Date.parse('2026-10-12T14:00:00.000Z'); // Monday
  const tueTs = Date.parse('2026-10-13T16:00:00.000Z'); // Tuesday
  const trades: TradeRecord[] = [
    {
      id: 't1',
      direction: 'long',
      entryTime: monTs - 3600_000,
      exitTime: monTs,
      entryPrice: 1.1,
      exitPrice: 1.105,
      volume: 0.1,
      sl: null,
      tp: null,
      grossPnl: 120,
      commission: 0.7,
      slippageCost: 0.2,
      spreadCost: 0.8,
      netPnl: 118.3,
      returnPct: 1.18,
      holdingBars: 1,
      holdingMinutes: 60,
      exitReason: 'signal',
      entryBarIndex: 1,
      exitBarIndex: 2,
      comment: '',
    },
    {
      id: 't2',
      direction: 'short',
      entryTime: monTs + 600_000,
      exitTime: monTs + 3600_000,
      entryPrice: 1.105,
      exitPrice: 1.107,
      volume: 0.1,
      sl: null,
      tp: null,
      grossPnl: -40,
      commission: 0.7,
      slippageCost: 0.2,
      spreadCost: 0.8,
      netPnl: -41.7,
      returnPct: -0.42,
      holdingBars: 1,
      holdingMinutes: 50,
      exitReason: 'stop_loss',
      entryBarIndex: 3,
      exitBarIndex: 4,
      comment: '',
    },
    {
      id: 't3',
      direction: 'long',
      entryTime: tueTs - 3600_000,
      exitTime: tueTs,
      entryPrice: 1.104,
      exitPrice: 1.11,
      volume: 0.1,
      sl: null,
      tp: null,
      grossPnl: 200,
      commission: 0.7,
      slippageCost: 0.2,
      spreadCost: 0.8,
      netPnl: 198.3,
      returnPct: 1.98,
      holdingBars: 2,
      holdingMinutes: 60,
      exitReason: 'take_profit',
      entryBarIndex: 10,
      exitBarIndex: 12,
      comment: '',
    },
  ];

  const daily = computeDailyPnlSeries(trades);
  assert.equal(daily.length, 2);
  assert.equal(daily[0].date, '2026-10-12');
  assert.equal(daily[0].netProfit, 76.6);
  assert.equal(daily[0].trades, 2);
  assert.equal(daily[1].date, '2026-10-13');
  assert.equal(daily[1].netProfit, 198.3);

  const weekday = computeWeekdayPerformance(trades);
  assert.equal(weekday.length, 7);
  const mon = weekday.find((d) => d.dayLabel === 'Mon')!;
  const tue = weekday.find((d) => d.dayLabel === 'Tue')!;
  assert.equal(mon.netProfit, 76.6);
  assert.equal(mon.trades, 2);
  assert.equal(tue.netProfit, 198.3);
  assert.equal(tue.trades, 1);
});

test('splitTicksInSampleOutOfSample partitions chronologically without overlap', () => {
  const base = Date.parse('2026-09-01T00:00:00.000Z');
  const ticks: TickRecord[] = Array.from({ length: 100 }, (_, i) => ({
    timestampUtc: base + i * 60_000,
    symbol: 'EURUSD',
    bid: 1.1,
    ask: 1.1001,
    volume: 1,
    flags: 'BID_ASK',
    source: 'Test',
    qualityStatus: 'valid',
  }));

  const split = splitTicksInSampleOutOfSample(ticks, 68);
  assert.equal(split.inSampleTicks.length, 68);
  assert.equal(split.outOfSampleTicks.length, 32);
  assert.ok(
    split.inSampleTicks[split.inSampleTicks.length - 1].timestampUtc <
      split.outOfSampleTicks[0].timestampUtc
  );
});

test('computeAttemptQualityScore distinguishes strong OOS validation vs failed OOS', () => {
  const baseRun = {
    netProfit: 2400,
    profitFactor: 1.75,
    winRate: 52,
    maxDrawdownPct: 4.5,
    totalTrades: 42,
    profitToDrawdownRatio: 3.1,
  };

  const heldUp = computeAttemptQualityScore(baseRun, {
    executed: true,
    analytics: { netProfit: 840, profitFactor: 1.35, totalTrades: 14 } as any,
  });
  assert.equal(heldUp.tone, 'emerald');
  assert.ok(heldUp.score >= 85);
  assert.match(heldUp.verdict, /Held up out of sample/i);

  const failedOos = computeAttemptQualityScore(baseRun, {
    executed: true,
    analytics: { netProfit: -420, profitFactor: 0.72, totalTrades: 11 } as any,
  });
  assert.equal(failedOos.tone, 'amber');
  assert.ok(failedOos.score <= 55);
  assert.match(failedOos.verdict, /failed OOS/i);
});

test('filterAndGroupWatchlist and buildWatchlistSparkline filter and calculate changes deterministically', () => {
  const datasets: DatasetInfo[] = [
    ...PRESET_DATASETS,
    {
      ...PRESET_DATASETS[0],
      symbol: 'BTCUSD',
      name: 'Bitcoin Archive',
      assetClass: 'Crypto',
      isSynthetic: false,
      storageScope: 'shared_archive',
      provider: 'Binance Vision',
      basePrice: 85000,
    },
  ];

  const archivesOnly = filterAndGroupWatchlist(datasets, '', 'archives');
  assert.equal(archivesOnly.length, 1);
  assert.equal(archivesOnly[0].items[0].symbol, 'BTCUSD');

  const base = Date.parse('2026-09-01T00:00:00.000Z');
  const ticks: TickRecord[] = [
    {
      timestampUtc: base,
      symbol: 'BTCUSD',
      bid: 100,
      ask: 100,
      volume: 1,
      flags: 'BID_ASK',
      source: 'Test',
      qualityStatus: 'valid',
    },
    {
      timestampUtc: base + 60_000,
      symbol: 'BTCUSD',
      bid: 110,
      ask: 110,
      volume: 1,
      flags: 'BID_ASK',
      source: 'Test',
      qualityStatus: 'valid',
    },
  ];
  const spark = buildWatchlistSparkline(datasets[datasets.length - 1], ticks);
  assert.equal(spark.lastPrice, 110);
  assert.equal(spark.isHydrated, true);
  assert.equal(spark.statusLabel, 'Hydrated');
  assert.equal(Number((spark.changePct ?? 0).toFixed(1)), 10);

  // Unhydrated non-synthetic dataset must NOT return fabricated random-walk prices
  const unhydrated = buildWatchlistSparkline(datasets[datasets.length - 1], undefined);
  assert.equal(unhydrated.lastPrice, null);
  assert.equal(unhydrated.changePct, null);
  assert.equal(unhydrated.isHydrated, false);
  assert.equal(unhydrated.statusLabel, 'Needs Sync');
});

test('computeManualComparisonDelta calculates exact deltas and distinct config fingerprints', () => {
  const prevRes = {
    config: makeConfig({ params: { fastLen: 9, slowLen: 26 } }),
    analytics: {
      netProfit: 1200,
      profitFactor: 1.45,
      winRate: 51.5,
      maxDrawdownPct: 6.2,
      totalTrades: 40,
    },
  } as any;
  const currRes = {
    config: makeConfig({ params: { fastLen: 14, slowLen: 30 } }),
    analytics: {
      netProfit: 1850,
      profitFactor: 1.85,
      winRate: 56.0,
      maxDrawdownPct: 4.8,
      totalTrades: 34,
    },
  } as any;

  const delta = computeManualComparisonDelta(currRes, prevRes);
  assert.ok(delta);
  assert.equal(delta.netProfitDelta, 650);
  assert.equal(Number(delta.profitFactorDelta.toFixed(2)), 0.4);
  assert.equal(delta.winRateDelta, 4.5);
  assert.equal(Number(delta.maxDrawdownPctDelta.toFixed(1)), -1.4);
  assert.equal(delta.totalTradesDelta, -6);
  assert.notEqual(delta.prevFingerprint, delta.currFingerprint);
  assert.equal(computeManualComparisonDelta(currRes, null), null);
});
