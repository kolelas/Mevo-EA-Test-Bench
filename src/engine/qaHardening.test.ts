import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calcATR,
  calcBollingerBands,
  calcDMI,
  calcEMA,
  calcRSI,
  calcSMA,
  calcStochastic,
  calcSuperTrend,
} from './indicators';
import {
  buildDataQualitySummary,
  generateHistoricalTicks,
  parseCsvTicks,
  validateAndNormalizeTicks,
} from './marketData';
import {
  computeBacktestAnalytics,
  exportReportCsv,
  exportReportHtml,
  runBacktest,
} from './backtestEngine';
import { createIndicatorCache, evaluateMql5StrategyBars } from './mt5Bridge';
import { auditPineCompatibility, evaluatePineStrategyBars, parsePineScript } from './pineRuntime';
import { buildFullMt5ReportFromBacktest } from './mt5ReportSummary';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';
import { buildDefaultParamsRecord, parseImportedStrategyFile } from './strategyImport';
import { BacktestConfig, BacktestResult, EquityPoint, TradeRecord } from '../types/quant';

function makeTrade(overrides: Partial<TradeRecord> = {}): TradeRecord {
  const entry = Date.parse('2026-09-01T10:00:00Z');
  const exit = Date.parse('2026-09-01T12:00:00Z');
  return {
    id: 'T-001',
    direction: 'long',
    entryTime: entry,
    exitTime: exit,
    entryPrice: 1.1,
    exitPrice: 1.105,
    volume: 0.1,
    sl: 1.095,
    tp: 1.11,
    grossPnl: 50,
    commission: 0.7,
    slippageCost: 0.2,
    spreadCost: 0.4,
    swapCost: 0,
    netPnl: 49.3,
    returnPct: 0.493,
    holdingBars: 2,
    holdingMinutes: 120,
    exitReason: 'take_profit',
    entryBarIndex: 1,
    exitBarIndex: 3,
    comment: 'Test',
    ...overrides,
  };
}

test('Data Integrity: headerless ISO-8601 CSV preserves row 0, rejects corrupt quotes/timestamps, normalizes out-of-order/seconds rows, and fingerprints deterministically', () => {
  // Headerless ISO-8601 CSV must NOT skip row 0 even though timestamp has 'T' and 'Z'
  const headerlessIso = [
    '2026-09-01T00:00:00Z,1.08500,1.08510,1.08500,3.5',
    '2026-09-01T00:01:00Z,1.08520,1.08530,1.08520,4.0',
  ].join('\n');
  const isoRes = parseCsvTicks(headerlessIso, 'EURUSD', 'Headerless ISO Feed');
  assert.equal(isoRes.headerSkipped, false);
  assert.equal(isoRes.recordsReceived, 2);
  assert.equal(isoRes.recordsAccepted, 2);
  assert.equal(isoRes.recordsRejected, 0);
  assert.equal(isoRes.ticks[0].timestampUtc, Date.parse('2026-09-01T00:00:00Z'));

  // Dirty multi-defect CSV: header, out-of-order Unix seconds row, missing last & negative volume, duplicate, crossed spread, invalid quote, malformed row, bad timestamp
  const dirtyCsv = [
    'timestamp,bid,ask,last,volume',
    '1788220860,1.0852,1.0854,, -2', // Unix seconds + missing last + negative volume (normalized -> +2m gap below)
    '1788220800,1.0850,1.0852,1.0850,2.5', // earlier timestamp (out of order -> normalized sort)
    '1788220800,1.0850,1.0852,1.0850,2.5', // exact duplicate -> rejected
    '1788220920,1.0860,1.0855,1.0860,1.0', // crossed spread (ask < bid) -> rejected
    '1788220980,-1.0850,1.0852,1.0850,1.0', // negative bid -> rejected
    'bad_ts,1.0850,1.0852,1.0850,1.0', // invalid timestamp -> rejected
    'only_two_cols,1.0850', // malformed row -> rejected
  ].join('\n');

  const dirtyRes = parseCsvTicks(dirtyCsv, 'EURUSD', 'Dirty Broker CSV');
  assert.equal(dirtyRes.headerSkipped, true);
  assert.equal(dirtyRes.recordsReceived, 7);
  assert.equal(dirtyRes.recordsAccepted, 2);
  assert.equal(dirtyRes.recordsRejected, 5);
  assert.ok(dirtyRes.recordsNormalized >= 2);
  assert.deepEqual(dirtyRes.rejectionReasons, {
    malformedRow: 1,
    invalidTimestamp: 1,
    invalidQuote: 1,
    crossedSpread: 1,
    duplicate: 1,
  });
  assert.ok(dirtyRes.validationWarnings.length >= 5);
  assert.equal(dirtyRes.ticks[0].timestampUtc, 1788220800 * 1000);
  assert.equal(dirtyRes.ticks[1].timestampUtc, 1788220860 * 1000);
  assert.equal(dirtyRes.ticks[1].last, 1.0852);
  assert.equal(dirtyRes.ticks[1].volume, 1.0);
  assert.match(dirtyRes.fingerprint, /^[0-9a-f]{64}$/);

  const summaryA = buildDataQualitySummary(dirtyRes);
  // Equivalent ordered valid ticks yield identical deterministic fingerprint
  const equivClean = validateAndNormalizeTicks(
    [
      {
        timestampUtc: 1788220800 * 1000,
        symbol: 'EURUSD',
        bid: 1.085,
        ask: 1.0852,
        last: 1.085,
        volume: 2.5,
        flags: 'CSV_UPLOADED_BID_ASK',
        source: 'Dirty Broker CSV',
      },
      {
        timestampUtc: 1788220860 * 1000,
        symbol: 'EURUSD',
        bid: 1.0852,
        ask: 1.0854,
        last: 1.0852,
        volume: 1.0,
        flags: 'CSV_UPLOADED_BID_ASK',
        source: 'Dirty Broker CSV',
      },
    ],
    15 * 60_000
  );
  assert.equal(summaryA.fingerprint, equivClean.fingerprint);
});

test('Indicators harden against NaN/Infinity poisoning and invalid periods', () => {
  const poisoned = [10, 11, NaN, 12, 13, 14, 15, Infinity, 16, 17, 18];
  const sma = calcSMA(poisoned, 3);
  assert.equal(sma[2], null);
  assert.equal(sma[3], null);
  assert.equal(sma[4], null);
  assert.equal(sma[5], 13); // [12, 13, 14] cleanly recovers
  assert.equal(sma[6], 14);
  assert.equal(sma[7], null);
  assert.equal(sma[10], 17); // [16, 17, 18] cleanly recovers

  const ema = calcEMA(poisoned, 2);
  assert.equal(ema[2], null);
  assert.equal(ema[3], null);
  assert.equal(ema[4], 12.5); // re-seeded cleanly from [12, 13]
  assert.equal(ema[10], (16 + 17) / 2 * (1 - 2 / 3) + 18 * (2 / 3));

  const rsi = calcRSI([100, 102, NaN, 101, 103, 105, 107, 106, 108], 3);
  assert.equal(rsi[2], null);
  assert.ok(rsi[6] !== null && Number.isFinite(rsi[6]) && rsi[6]! >= 0 && rsi[6]! <= 100);
  assert.ok(rsi[8] !== null && Number.isFinite(rsi[8]));

  const atr = calcATR(
    [10, 11, NaN, 12, 13, 14, 15],
    [9, 9.5, 9, 10, 11, 12, 13],
    [9.5, 10.5, NaN, 11.5, 12.5, 13.5, 14.5],
    2
  );
  assert.equal(atr[2], null);
  assert.ok(atr[5] !== null && Number.isFinite(atr[5]) && atr[5]! > 0);

  const bb = calcBollingerBands(poisoned, 3, 2);
  assert.equal(bb.upper[2], null);
  assert.ok(bb.upper[5] !== null && Number.isFinite(bb.upper[5]!));

  // Zero / negative / NaN periods never throw or divide by zero
  assert.deepEqual(calcSMA([1, 2, 3], 0), [null, null, null]);
  assert.deepEqual(calcEMA([1, 2, 3], -2), [null, null, null]);
  assert.deepEqual(calcRSI([1, 2, 3, 4], NaN), [null, null, null, null]);
});

test('Statistical & MT5 Report edge cases: empty/zero-loss/zero-DD metricValidity flags & epoch-0/NaN entryTime guard', () => {
  // Empty trades + 1 bar equity
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const flatEq: EquityPoint[] = [
    { time: baseTs, balance: 10_000, equity: 10_000, drawdownAbs: 0, drawdownPct: 0 },
  ];
  const emptyStats = computeBacktestAnalytics([], flatEq, 10_000, [], '');
  assert.equal(emptyStats.totalTrades, 0);
  assert.equal(emptyStats.metricValidity?.profitFactorDefined, false);
  assert.equal(emptyStats.metricValidity?.sharpeDefined, false);
  assert.equal(emptyStats.metricValidity?.sortinoDefined, false);
  assert.equal(emptyStats.metricValidity?.calmarDefined, false);
  assert.equal(emptyStats.metricValidity?.recoveryFactorDefined, false);
  assert.ok((emptyStats.metricValidity?.undefinedReasons.length ?? 0) >= 5);

  // Zero gross loss & zero drawdown: defined flags must mark undefined while numeric fields stay finite
  const allWinTrades = [makeTrade({ id: 'W1', netPnl: 150 }), makeTrade({ id: 'W2', netPnl: 200 })];
  const winEq: EquityPoint[] = Array.from({ length: 6 }, (_, i) => ({
    time: baseTs + i * 3600_000,
    balance: 10_000 + i * 50,
    equity: 10_000 + i * 50,
    drawdownAbs: 0,
    drawdownPct: 0,
  }));
  const winStats = computeBacktestAnalytics(allWinTrades, winEq, 10_000, [], '', 'H1', false);
  assert.equal(winStats.metricValidity?.profitFactorDefined, false);
  assert.equal(winStats.metricValidity?.sortinoDefined, false);
  assert.equal(winStats.metricValidity?.calmarDefined, false);
  assert.equal(winStats.metricValidity?.recoveryFactorDefined, false);
  assert.ok(Number.isFinite(winStats.profitFactor));
  assert.ok(Number.isFinite(winStats.sharpeRatio));

  // mt5ReportSummary must NOT crash on entryTime: NaN or leak entryTime: 0 into Hour 0 UTC bucket
  const ds = PRESET_DATASETS[0];
  const badEntryTrades: TradeRecord[] = [
    makeTrade({ id: 'MT5-UNMATCHED-1', entryTime: 0, netPnl: -40 }),
    makeTrade({ id: 'MT5-NAN-2', entryTime: Number.NaN, netPnl: 80 }),
    makeTrade({ id: 'MT5-VALID-3', entryTime: Date.parse('2026-09-02T14:00:00Z'), netPnl: 120 }),
  ];
  const mockResult: BacktestResult = {
    id: 'MT5-TEST-SUMMARY',
    createdAt: new Date().toISOString(),
    config: {
      strategyId: 's1',
      strategyName: 'Epoch Guard EA',
      engine: 'mt5',
      symbol: ds.symbol,
      provider: ds.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-05',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 0,
      spreadPips: 0.4,
      slippagePips: 0,
      simulationMode: 'precision_tick',
      params: {},
    },
    engineVersion: 'MT5 Test',
    executionBackend: 'mt5_terminal',
    executed: true,
    provenanceType: 'downloaded',
    isSyntheticData: false,
    dataQuality: {
      provider: ds.provider,
      totalTicksProcessed: 100,
      validTicksPct: 100,
      gapsDetected: 0,
      duplicatesRemoved: 0,
      isIncomplete: false,
    },
    bars: [],
    trades: badEntryTrades,
    equityCurve: winEq,
    indicators: [],
    analytics: computeBacktestAnalytics(badEntryTrades, winEq, 10_000, [], ''),
    executionTimeMs: 1,
    logs: [],
  };

  const fullMt5 = buildFullMt5ReportFromBacktest(mockResult);
  assert.equal(fullMt5.byHour[0].entries, 0, 'Unmatched epoch-0 entryTime must not leak into Hour 0');
  assert.equal(fullMt5.byHour[14].entries, 1, 'Valid 14:00 UTC trade must bucket into Hour 14');
});

test('Simulation isolation: repeated runs are bit-identical, inputs are unmutated, and IndicatorCache invalidates on bar change', () => {
  const ds = PRESET_DATASETS[0];
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-10');
  const ticksSnapshot = JSON.stringify(ticks);
  const config: BacktestConfig = {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params: buildDefaultParamsRecord(strat),
  };
  const cfgSnapshot = JSON.stringify(config);

  const run1 = runBacktest(strat, ds, ticks, config);
  const run2 = runBacktest(strat, ds, ticks, config);

  assert.equal(JSON.stringify(ticks), ticksSnapshot, 'Input ticks must not be mutated');
  assert.equal(JSON.stringify(config), cfgSnapshot, 'Input config must not be mutated');
  assert.equal(run1.trades.length, run2.trades.length);
  assert.equal(run1.analytics.netProfit, run2.analytics.netProfit);
  assert.equal(run1.analytics.sharpeRatio, run2.analytics.sharpeRatio);
  assert.equal(run1.dataQuality.summary?.fingerprint, run2.dataQuality.summary?.fingerprint);

  // IndicatorCache invalidation test across differing bar series
  const mt5Strat = PRESET_STRATEGIES.find((s) => s.engine === 'mt5')!;
  const mt5Params = buildDefaultParamsRecord(mt5Strat);
  const cache = createIndicatorCache();
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const barsUp = Array.from({ length: 40 }, (_, i) => ({
    time: baseTs + i * 3600_000,
    open: 1.1 + i * 0.001,
    high: 1.101 + i * 0.001,
    low: 1.099 + i * 0.001,
    close: 1.1005 + i * 0.001,
  }));
  const barsDown = Array.from({ length: 40 }, (_, i) => ({
    time: baseTs + i * 3600_000,
    open: 1.2 - i * 0.002,
    high: 1.201 - i * 0.002,
    low: 1.199 - i * 0.002,
    close: 1.1995 - i * 0.002,
  }));

  const evalUpCached = evaluateMql5StrategyBars(mt5Strat.code, barsUp, mt5Params, cache);
  const evalDownCached = evaluateMql5StrategyBars(mt5Strat.code, barsDown, mt5Params, cache);
  const evalDownFresh = evaluateMql5StrategyBars(mt5Strat.code, barsDown, mt5Params);

  assert.notEqual(
    JSON.stringify(evalUpCached.indicators),
    JSON.stringify(evalDownCached.indicators),
    'Cache must invalidate when bar series changes'
  );
  assert.deepEqual(evalDownCached.indicators, evalDownFresh.indicators);
  assert.deepEqual(evalDownCached.signals, evalDownFresh.signals);
});

test('Export hardening: exportReportCsv neutralizes formula prefixes & exportReportHtml escapes XSS payloads', () => {
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const eq: EquityPoint[] = [
    { time: baseTs, balance: 10_000, equity: 10_000, drawdownAbs: 0, drawdownPct: 0 },
  ];
  const maliciousTrade = makeTrade({
    id: '=cmd|\' /C calc\'!A0',
    netPnl: -12.34,
    exitReason: 'signal',
  });
  const secondTrade = makeTrade({
    id: '+SUM(1,1)<img src=x onerror=alert(1)>',
    netPnl: 25.0,
  });

  const maliciousResult: BacktestResult = {
    id: 'SEC-TEST',
    createdAt: new Date().toISOString(),
    config: {
      strategyId: 'sec',
      strategyName: '<script>alert("xss")</script>',
      engine: 'pine',
      symbol: 'EUR"USD',
      provider: '<b>BadProvider</b>',
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-02',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 0,
      spreadPips: 0.4,
      slippagePips: 0,
      simulationMode: 'quick_ohlc',
      params: {},
    },
    engineVersion: '<svg onload=alert(1)>',
    executionBackend: 'pine_deterministic',
    executed: true,
    provenanceType: 'uploaded',
    isSyntheticData: false,
    dataQuality: {
      provider: '<img src=x onerror=alert(2)>',
      totalTicksProcessed: 10,
      validTicksPct: 100,
      gapsDetected: 0,
      duplicatesRemoved: 0,
      isIncomplete: false,
    },
    bars: [],
    trades: [maliciousTrade, secondTrade],
    equityCurve: eq,
    indicators: [],
    analytics: computeBacktestAnalytics([maliciousTrade, secondTrade], eq, 10_000, [], ''),
    executionTimeMs: 1,
    logs: [],
  };

  const csv = exportReportCsv(maliciousResult);
  const lines = csv.split('\n');
  assert.ok(lines[1].startsWith("'=cmd|"), `Expected formula neutralization in CSV ID cell: ${lines[1]}`);
  assert.ok(lines[2].startsWith('"\'+SUM(1,1)'), `Expected '+' neutralization + RFC 4180 quoting in CSV ID cell: ${lines[2]}`);
  assert.ok(lines[1].includes(',-12.34,'), 'Numeric signed PnL remains pure numeric value');

  const html = exportReportHtml(maliciousResult);
  assert.ok(!html.includes('<script>alert("xss")</script>'), 'Raw <script> tag must be escaped');
  assert.ok(!html.includes('<svg onload=alert(1)>'), 'Raw <svg> tag must be escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(2)>'), 'Raw <img> tag must be escaped');
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
});

test('Pine subset supports SuperTrend, Stochastic, and DMI indicators with deterministic causal evaluation', () => {
  const n = 80;
  const highs: number[] = [];
  const lows: number[] = [];
  const closes: number[] = [];
  for (let i = 0; i < n; i++) {
    const wave = Math.sin(i * 0.35) * 0.015 + (i > 40 ? (i - 40) * 0.0008 : -(i * 0.0004));
    const c = 1.1 + wave;
    highs.push(c + 0.0025);
    lows.push(c - 0.0025);
    closes.push(c);
  }

  const st = calcSuperTrend(highs, lows, closes, 10, 2.5);
  assert.equal(st.supertrend.length, n);
  assert.ok(st.direction.slice(15).every((d) => d === 1 || d === -1));

  const stoch = calcStochastic(highs, lows, closes, 14, 3, 3);
  assert.ok(stoch.k.slice(20).every((v) => v !== null && v >= 0 && v <= 100));
  assert.ok(stoch.d.slice(25).every((v) => v !== null && v >= 0 && v <= 100));

  const dmi = calcDMI(highs, lows, closes, 14, 14);
  assert.ok(dmi.adx.slice(35).every((v) => v !== null && v >= 0 && v <= 100));

  const stCode = `//@version=5
strategy("SuperTrend Strategy", overlay=true)
atrPeriod = input.int(10, "ATR Period")
factor = input.float(2.5, "Factor")
[supertrend, direction] = ta.supertrend(factor, atrPeriod)
if ta.crossover(close, supertrend)
    strategy.entry("Long", strategy.long)
`;
  const stochCode = `//@version=5
strategy("Stochastic Reversion", overlay=false)
kLen = input.int(14, "K Len")
dLen = input.int(3, "D Len")
oversold = input.int(30, "Oversold")
overbought = input.int(70, "Overbought")
k = ta.stoch(close, high, low, kLen)
if k < oversold
    strategy.entry("Long", strategy.long)
`;
  const dmiCode = `//@version=5
strategy("DMI Trend", overlay=false)
diLen = input.int(14, "DI Length")
adxLen = input.int(14, "ADX Smoothing")
[plus, minus, adx] = ta.dmi(diLen, adxLen)
if ta.crossover(plus, minus)
    strategy.entry("Long", strategy.long)
`;

  const bars = closes.map((c, i) => ({
    open: c,
    high: highs[i],
    low: lows[i],
    close: c,
  }));

  for (const [label, code, expectedArch] of [
    ['SuperTrend.pine', stCode, 'supertrend'],
    ['Stochastic.pine', stochCode, 'stoch_reversion'],
    ['DMI.pine', dmiCode, 'dmi_trend'],
  ] as const) {
    const audit = auditPineCompatibility(code);
    assert.equal(audit.supported, true, `${label} should be supported`);
    const parsed = parsePineScript(code);
    assert.equal(parsed.archetype, expectedArch);
    const strat = parseImportedStrategyFile(label, code);
    const evaluated = evaluatePineStrategyBars(strat.code, bars, buildDefaultParamsRecord(strat));
    assert.equal(evaluated.supported, true);
    assert.ok(evaluated.indicators.length >= 1);
  }
});
