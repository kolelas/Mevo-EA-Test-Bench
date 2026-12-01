import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calcEMA,
  calcRSI,
  calcSMA,
  calcBollingerBands,
  crossover,
} from './indicators';
import {
  aggregateTicksToBars,
  generateHistoricalTicks,
  parseCsvTicks,
  validateAndNormalizeTicks,
} from './marketData';
import { parsePineScript } from './pineRuntime';
import { generateMt5TesterIni, parseMql5Source, parseMt5HtmlReport } from './mt5Bridge';
import {
  exportReportCsv,
  exportReportHtml,
  generateMonteCarloCombinations,
  generateParameterCombinations,
  runBacktest,
  runOptimisationGrid,
  runOptimisationSearch,
} from './backtestEngine';
import { runMonteCarloSimulation } from './monteCarlo';
import {
  applyGeminiDirectivesToAxes,
  normalizeGeminiPlanResponse,
} from './geminiDirector';
import {
  buildCumulativeProfitSeries,
  extractSignificantTradeEvents,
} from './equityEvents';
import {
  buildDefaultParamsRecord,
  generateMt5SetFile,
  parseImportedStrategyFile,
} from './strategyImport';
import {
  buildFullMt5ReportFromBacktest,
  buildNonTechnicalSummary,
  EXACT_MT5_UPLOADED_REPORT,
} from './mt5ReportSummary';
import {
  axesConfigToOptimisationAxes,
  buildGenericAxesConfig,
  estimateTotalCombinationSpace,
  sanitizeParamsToStrategy,
  setAllTunableAxesEnabled,
} from './genericOptimiser';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';

test('SMA and EMA calculate accurately on numeric series', () => {
  const sma = calcSMA([10, 20, 30, 40, 50], 3);
  assert.deepEqual(sma, [null, null, 20, 30, 40]);

  const ema = calcEMA([10, 20, 30, 40, 50], 3);
  assert.equal(ema[0], null);
  assert.equal(ema[1], null);
  assert.equal(ema[2], 20); // SMA seed
  assert.equal(ema[3], 30); // (40 - 20) * 0.5 + 20 = 30
  assert.equal(ema[4], 40);
});

test('RSI stays bounded between 0 and 100 and crossover detects crossings', () => {
  const series = [100, 102, 101, 104, 107, 106, 109, 112, 111, 115, 118];
  const rsi = calcRSI(series, 5);
  for (const v of rsi) {
    if (v !== null) {
      assert.ok(v >= 0 && v <= 100);
    }
  }
  const fast = [1, 2, 4];
  const slow = [3, 3, 3];
  assert.equal(crossover(fast, slow, 2), true);
  assert.equal(crossover(fast, slow, 1), false);
});

test('Bollinger bands satisfy upper > middle > lower', () => {
  const vals = [10, 11, 12, 11, 13, 14, 12, 15, 16, 14];
  const bb = calcBollingerBands(vals, 5, 2);
  for (let i = 4; i < vals.length; i++) {
    assert.ok(bb.upper[i]! > bb.middle[i]!);
    assert.ok(bb.middle[i]! > bb.lower[i]!);
  }
});

test('Tick validation filters duplicates, bad quotes, and detects gaps', () => {
  const base = Date.parse('2026-09-01T00:00:00Z');
  const raw = [
    { timestampUtc: base, symbol: 'EURUSD', bid: 1.1, ask: 1.1002, volume: 2, flags: 'BID_ASK', source: 'Test' },
    { timestampUtc: base, symbol: 'EURUSD', bid: 1.1, ask: 1.1002, volume: 2, flags: 'BID_ASK', source: 'Test' }, // dup
    { timestampUtc: base + 1000, symbol: 'EURUSD', bid: 1.1005, ask: 1.1001, volume: 1, flags: 'BID_ASK', source: 'Test' }, // ask < bid
    { timestampUtc: base + 900_000, symbol: 'EURUSD', bid: 1.101, ask: 1.1012, volume: 3, flags: 'BID_ASK', source: 'Test' }, // gap > 10m
  ];
  const summary = validateAndNormalizeTicks(raw, 600_000);
  assert.equal(summary.duplicatesRemoved, 1);
  assert.equal(summary.badQuotesRemoved, 1);
  assert.equal(summary.gapsDetected, 1);
  assert.equal(summary.ticks.length, 2);
  assert.equal(summary.ticks[1].qualityStatus, 'gap_detected');
});

test('CSV tick parser ingests and normalizes comma-separated tick records', () => {
  const csv = [
    'timestamp,bid,ask,last,volume',
    '2026-09-01T00:00:00Z,1.08500,1.08508,1.08500,4.5',
    '2026-09-01T00:00:15Z,1.08510,1.08519,1.08510,2.0',
  ].join('\n');
  const parsed = parseCsvTicks(csv, 'EURUSD', 'CustomCSV');
  assert.equal(parsed.validCount, 2);
  assert.equal(parsed.ticks[0].source, 'CustomCSV');
});

test('Tick aggregation produces exact OHLC bars', () => {
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-05');
  const barsM15 = aggregateTicksToBars(ticks, 'M15');
  const barsH1 = aggregateTicksToBars(ticks, 'H1');
  assert.ok(barsM15.length > barsH1.length);
  for (const b of barsH1) {
    assert.ok(b.high >= b.open && b.high >= b.close);
    assert.ok(b.low <= b.open && b.low <= b.close);
    assert.ok(b.tickCount > 0);
  }
});

test('Pine Script parser extracts parameters and catches syntax errors', () => {
  const pine = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const ok = parsePineScript(pine.code);
  assert.equal(ok.valid, true);
  assert.ok(ok.params.length >= 6);

  const broken = parsePineScript('//@version=5\nfastLen = input.int(12, "Fast"\n');
  assert.equal(broken.valid, false);
  assert.ok(broken.diagnostics.some((d) => d.severity === 'error'));
});

test('MQL5 parser extracts inputs, checks DLL safety, generates .ini, and parses HTML report', () => {
  const ea = PRESET_STRATEGIES.find((s) => s.id === 'mt5-breakout-ea')!;
  const parsed = parseMql5Source(ea.code);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.usesDll, false);
  assert.ok(parsed.params.some((p) => p.key === 'InpBreakoutBars'));

  const dllEa = parseMql5Source('#import "kernel32.dll"\nvoid OnTick() {}');
  assert.equal(dllEa.usesDll, true);

  const ini = generateMt5TesterIni({
    strategyId: ea.id,
    strategyName: ea.name,
    engine: 'mt5',
    symbol: 'EURUSD',
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-10-01',
    initialCapital: 10000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.5,
    slippagePips: 0.2,
    simulationMode: 'precision_tick',
    params: { InpBreakoutBars: 20 },
  });
  assert.ok(ini.includes('Model=4'));
  assert.ok(ini.includes('Symbol=EURUSD'));

  const htmlSample = `<table>
    <tr><td>Total Net Profit</td><td>44.85</td></tr>
    <tr><td>2026.09.10 10:00:00</td><td>11</td><td>EURUSD</td><td>buy</td><td>in</td><td>0.10</td><td>1.08150</td><td>10</td><td>-0.35</td><td>0.00</td><td>0.00</td><td>Entry</td></tr>
    <tr><td>2026.09.10 12:00:00</td><td>12</td><td>EURUSD</td><td>sell</td><td>out</td><td>0.10</td><td>1.08600</td><td>10</td><td>-0.35</td><td>0.00</td><td>45.55</td><td>TP</td></tr>
  </table>`;
  const report = parseMt5HtmlReport(htmlSample);
  assert.equal(report.summary['Total Net Profit'], '44.85');
  assert.equal(report.validation.valid, true);
  assert.equal(report.validation.pairedTrades, 1);
  assert.equal(report.trades.length, 1);
  assert.equal(report.trades[0].entryPrice, 1.0815);
  assert.equal(report.trades[0].holdingMinutes, 120);
  assert.equal(report.trades[0].netPnl, 44.85);

  const orphanSample = `<table><tr><td>Total Net Profit</td><td>44.85</td></tr><tr><td>2026.09.10 12:00:00</td><td>12</td><td>EURUSD</td><td>sell</td><td>out</td><td>0.10</td><td>1.08600</td><td>10</td><td>-0.35</td><td>0.00</td><td>45.20</td><td>TP</td></tr></table>`;
  const orphanReport = parseMt5HtmlReport(orphanSample);
  assert.equal(orphanReport.validation.valid, false);
  assert.equal(orphanReport.validation.unmatchedCloseDeals, 1);
});

test('Backtest engine executes Quick OHLC and Precision Tick modes and exports CSV/HTML', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-25');
  const params = Object.fromEntries(strategy.params.map((p) => [p.key, p.value]));

  const baseConfig = {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-09-25',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc' as const,
    params,
  };

  const quickRes = runBacktest(strategy, dataset, ticks, baseConfig);
  const tickRes = runBacktest(strategy, dataset, ticks, {
    ...baseConfig,
    simulationMode: 'precision_tick',
  });

  assert.ok(quickRes.bars.length > 50);
  assert.ok(quickRes.trades.length > 0);
  assert.ok(tickRes.trades.length > 0);
  assert.equal(quickRes.equityCurve.length, quickRes.bars.length);
  assert.ok(Number.isFinite(quickRes.analytics.sharpeRatio));
  assert.ok(quickRes.analytics.maxDrawdownPct >= 0);

  const csv = exportReportCsv(quickRes);
  assert.ok(csv.startsWith('Trade ID,Direction,'));
  const html = exportReportHtml(tickRes);
  assert.ok(html.includes('Every tick based on real ticks'));

  const optRuns = runOptimisationGrid(
    strategy,
    dataset,
    ticks,
    baseConfig,
    { key: 'fastLen', values: [8, 12] },
    { key: 'slowLen', values: [22, 28] }
  );
  assert.equal(optRuns.length, 4);
});

test('Combinatorial optimisation runs 200+ combinations and supports stopOnProfitable', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-10-10');
  const params = Object.fromEntries(strategy.params.map((p) => [p.key, p.value]));

  const baseConfig = {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc' as const,
    params,
  };

  const axes = [
    { key: 'fastLen', values: [6, 8, 10, 12, 14, 16, 18] },
    { key: 'slowLen', values: [22, 26, 30, 34, 38, 42] },
    { key: 'slAtrMult', values: [1.2, 1.6, 2.0, 2.4, 2.8] },
  ];

  const combos = generateParameterCombinations(axes, params, 500);
  assert.equal(combos.length, 210);

  const fullSummary = runOptimisationSearch(strategy, dataset, ticks, baseConfig, {
    axes,
    stopOnProfitable: false,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 500,
  });

  assert.equal(fullSummary.totalPlanned, 210);
  assert.equal(fullSummary.totalExecuted, 210);
  assert.ok(fullSummary.profitableCount > 0);
  assert.ok(fullSummary.runs[0].bestTradePnl > 0);

  const earlySummary = runOptimisationSearch(strategy, dataset, ticks, baseConfig, {
    axes,
    stopOnProfitable: true,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 500,
  });

  assert.equal(earlySummary.foundProfitable, true);
  assert.equal(earlySummary.stoppedEarly, true);
  assert.ok(earlySummary.totalExecuted < 210);
  assert.ok(earlySummary.runs.some((r) => r.netProfit >= 1 && r.winningTrades >= 1));
});

test('Cumulative profit series and significant trade events extract accurately for D3 chart', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-25');
  const params = Object.fromEntries(strategy.params.map((p) => [p.key, p.value]));

  const res = runBacktest(strategy, dataset, ticks, {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-25',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params,
  });

  const series = buildCumulativeProfitSeries(res.equityCurve, 10_000);
  assert.equal(series.length, res.equityCurve.length);
  for (let i = 0; i < series.length; i++) {
    assert.ok(Math.abs(series[i].cumulativeProfit - (res.equityCurve[i].equity - 10_000)) < 1e-6);
    assert.ok(Math.abs(series[i].cumulativeProfitPct - ((res.equityCurve[i].equity - 10_000) / 10_000) * 100) < 1e-6);
  }

  const keyEvents = extractSignificantTradeEvents(res.trades, res.equityCurve, 10_000, 'key');
  assert.ok(keyEvents.length > 0 && keyEvents.length <= 9);
  for (let i = 1; i < keyEvents.length; i++) {
    assert.ok(keyEvents[i].time >= keyEvents[i - 1].time);
  }
  if (res.trades.some((t) => t.netPnl > 0)) {
    assert.ok(keyEvents.some((e) => e.category === 'largest_win'));
  }
  if (res.trades.some((t) => t.netPnl < 0)) {
    assert.ok(keyEvents.some((e) => e.category === 'largest_loss'));
  }

  const allEvents = extractSignificantTradeEvents(res.trades, res.equityCurve, 10_000, 'all');
  assert.equal(allEvents.length, res.trades.length);
});

test('EA import extracts strictly default inputs and generates authentic .set files', () => {
  const mqlCode = [
    '#property version "2.10"',
    '#property description "Alpha Scalper EA"',
    'input int InpFastEMA = 8; // Fast EMA',
    'input double InpRiskPct = 1.2; // Risk Percent',
    'input bool InpUseFilter = false; // Filter Flag',
    'input string InpTag = "ALPHA"; // Order Tag',
    'int OnInit() { return(INIT_SUCCEEDED); }',
    'void OnTick() {}',
  ].join('\n');

  const importedMt5 = parseImportedStrategyFile('AlphaScalper.mq5', mqlCode);
  assert.equal(importedMt5.engine, 'mt5');
  assert.equal(importedMt5.params.length, 4);
  const mt5Defaults = buildDefaultParamsRecord(importedMt5);
  assert.deepEqual(Object.keys(mt5Defaults), ['InpFastEMA', 'InpRiskPct', 'InpUseFilter', 'InpTag']);
  assert.equal(mt5Defaults.InpFastEMA, 8);
  assert.equal(mt5Defaults.InpRiskPct, 1.2);
  assert.equal(mt5Defaults.InpUseFilter, false);
  assert.equal(mt5Defaults.InpTag, 'ALPHA');

  const pineCode = [
    '//@version=6',
    'strategy("Minimal Pine Cross", overlay=true)',
    'lenA = input.int(15, "Length A")',
    'lenB = input.int(45, "Length B")',
    'if ta.crossover(ta.ema(close, lenA), ta.ema(close, lenB))',
    '    strategy.entry("L", strategy.long)',
  ].join('\n');

  const importedPine = parseImportedStrategyFile('MinimalCross.pine', pineCode);
  assert.equal(importedPine.engine, 'pine');
  assert.equal(importedPine.params.length, 2);
  const pineDefaults = buildDefaultParamsRecord(importedPine);
  assert.deepEqual(pineDefaults, { lenA: 15, lenB: 45 });
  assert.equal('fastLen' in pineDefaults, false);

  const setText = generateMt5SetFile(importedMt5, {
    strategyId: importedMt5.id,
    strategyName: importedMt5.name,
    engine: 'mt5',
    symbol: 'EURUSD',
    provider: 'Dukascopy',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-10-10',
    initialCapital: 10000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params: { ...mt5Defaults, InpFastEMA: 11 },
  });

  assert.ok(setText.includes('InpFastEMA=11||8||'));
  assert.ok(setText.includes('InpRiskPct=1.2||1.2||'));
  assert.ok(setText.includes('InpUseFilter=false||false||0||true||N'));
  assert.ok(setText.includes('InpTag=ALPHA'));
  assert.ok(!setText.includes('fastLen='));
});

test('All four MT5 Modelling modes execute cleanly and map to INI and .set models', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-20');
  const params = Object.fromEntries(strategy.params.map((p) => [p.key, p.value]));

  const modes: { mode: 'real_ticks' | 'every_tick' | 'ohlc_1m' | 'open_prices'; code: number; label: string }[] = [
    { mode: 'real_ticks', code: 4, label: 'Every tick based on real ticks' },
    { mode: 'every_tick', code: 0, label: 'Every tick' },
    { mode: 'ohlc_1m', code: 1, label: '1 minute OHLC' },
    { mode: 'open_prices', code: 2, label: 'Open prices only' },
  ];

  for (const m of modes) {
    const cfg = {
      strategyId: strategy.id,
      strategyName: strategy.name,
      engine: strategy.engine,
      symbol: dataset.symbol,
      provider: dataset.provider,
      timeframe: 'H1' as const,
      dateFrom: '2026-09-01',
      dateTo: '2026-09-20',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: 0.4,
      slippagePips: 0.2,
      simulationMode: (m.mode === 'real_ticks' || m.mode === 'every_tick'
        ? 'precision_tick'
        : 'quick_ohlc') as 'precision_tick' | 'quick_ohlc',
      modellingMode: m.mode,
      params,
    };

    const res = runBacktest(strategy, dataset, ticks, cfg);
    assert.ok(res.bars.length > 30);
    assert.ok(res.logs.some((l) => l.message.includes(m.label)));

    const ini = generateMt5TesterIni(cfg, 'genetic', 'complex_max');
    assert.ok(ini.includes(`Model=${m.code}`));
    assert.ok(ini.includes('Optimization=2'));
    assert.ok(ini.includes('OptimizationCriterion=6'));

    const setText = generateMt5SetFile(strategy, cfg, res);
    assert.ok(setText.includes(`Modelling: ${m.label} (Model=${m.code})`));
  }
});

test('Fast genetic based algorithm evolves multiple generations without duplicate passes', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-10-10');
  const params = Object.fromEntries(strategy.params.map((p) => [p.key, p.value]));

  const baseConfig = {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'precision_tick' as const,
    modellingMode: 'real_ticks' as const,
    params,
  };

  const axes = [
    { key: 'fastLen', values: [5, 7, 9, 11, 13, 15, 17, 19] },
    { key: 'slowLen', values: [22, 26, 30, 34, 38, 42, 46, 50] },
    { key: 'slAtrMult', values: [1.0, 1.4, 1.8, 2.2, 2.6, 3.0] },
  ];

  const geneticSummary = runOptimisationSearch(strategy, dataset, ticks, baseConfig, {
    axes,
    algorithm: 'genetic',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 60,
  });

  assert.equal(geneticSummary.algorithm, 'genetic');
  assert.equal(geneticSummary.criterion, 'complex_max');
  assert.equal(geneticSummary.totalExecuted, 60);
  assert.ok((geneticSummary.generationsCompleted ?? 0) >= 2);
  assert.ok(geneticSummary.runs[0].criterionScore >= geneticSummary.runs[geneticSummary.runs.length - 1].criterionScore);

  const uniqueKeys = new Set(
    geneticSummary.runs.map((r) => `${r.params.fastLen}:${r.params.slowLen}:${r.params.slAtrMult}`)
  );
  assert.equal(uniqueKeys.size, 60);
});

test('Uploaded MT5 report snapshot and non-technical summary match exact test figures', () => {
  assert.equal(EXACT_MT5_UPLOADED_REPORT.historyQualityPct, 99);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.bars, 5343);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.ticks, 59684150);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.initialDeposit, 10000);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.netProfit, 6081.63);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.totalTrades, 767);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.totalDeals, 1534);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.equityDdMaxPct, 23.62);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.profitFactor, 1.24);
  assert.equal(EXACT_MT5_UPLOADED_REPORT.sharpeRatio, 6.44);

  const summary = buildNonTechnicalSummary(EXACT_MT5_UPLOADED_REPORT);
  assert.equal(summary.endingBalance, 16081.63);
  assert.equal(summary.riskRating, 'Moderate');
  assert.equal(summary.bestDay.label, 'Wed');
  assert.equal(summary.worstDay.label, 'Tue');
  assert.ok(summary.cards.length === 4);
  assert.ok(summary.watchOuts.some((w) => w.includes('31-trade losing streak')));

  const strat = PRESET_STRATEGIES[0];
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-25');
  const res = runBacktest(strat, ds, ticks, {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-25',
    initialCapital: 10000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'precision_tick',
    modellingMode: 'real_ticks',
    params: Object.fromEntries(strat.params.map((p) => [p.key, p.value])),
  });
  const dynReport = buildFullMt5ReportFromBacktest(res);
  assert.equal(dynReport.totalTrades, res.analytics.totalTrades);
  assert.ok(Number.isFinite(dynReport.lrCorrelation));
  assert.equal(dynReport.byHour.length, 24);
  assert.equal(dynReport.byWeekday.length, 7);
  assert.equal(dynReport.byMonth.length, 12);
});

test('Generic optimiser isolates strictly to active EA inputs and runs 1,200+ combinations', () => {
  const customMq5 = `
//+------------------------------------------------------------------+
//|                                            ApexGenericEA.mq5     |
//+------------------------------------------------------------------+
input int    AlphaPeriod     = 10;   // Alpha fast window
input int    BetaPeriod      = 30;   // Beta slow window
input double StopAtrFactor   = 1.5;  // Stop ATR multiplier
input double TargetAtrFactor = 2.6;  // Target ATR multiplier
input bool   Bidirectional   = true; // Allow short entries
input int    MagicNumber     = 778899;

void OnTick() {}
`;
  const customEa = parseImportedStrategyFile('ApexGenericEA.mq5', customMq5);
  assert.equal(customEa.engine, 'mt5');
  assert.deepEqual(
    customEa.params.map((p) => p.key),
    ['AlphaPeriod', 'BetaPeriod', 'StopAtrFactor', 'TargetAtrFactor', 'Bidirectional', 'MagicNumber']
  );

  // sanitizeParamsToStrategy must strip any foreign parameter keys outside the active EA
  const sanitized = sanitizeParamsToStrategy(customEa, {
    AlphaPeriod: 12,
    ForeignFastEMA: 999,
    ExternalSignal: true,
    OtherScriptParam: 'leak',
  });
  assert.deepEqual(
    Object.keys(sanitized).sort(),
    ['AlphaPeriod', 'BetaPeriod', 'Bidirectional', 'MagicNumber', 'StopAtrFactor', 'TargetAtrFactor'].sort()
  );
  assert.equal(sanitized.AlphaPeriod, 12);
  assert.equal((sanitized as Record<string, unknown>).ForeignFastEMA, undefined);
  assert.equal((sanitized as Record<string, unknown>).ExternalSignal, undefined);

  const axesConfig = buildGenericAxesConfig(customEa, 'deep');
  // MagicNumber should default to disabled while signal parameters remain enabled
  const magicAxis = axesConfig.find((a) => a.key === 'MagicNumber');
  assert.equal(magicAxis?.enabled, false);
  const axes = axesConfigToOptimisationAxes(axesConfig);
  const totalSpace = estimateTotalCombinationSpace(axes);
  assert.ok(totalSpace >= 1200, `Expected Cartesian space >= 1200, got ${totalSpace}`);

  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-12');
  const baseConfig = {
    strategyId: customEa.id,
    strategyName: customEa.name,
    engine: customEa.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-09-12',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'precision_tick' as const,
    modellingMode: 'real_ticks' as const,
    params: {
      ...buildDefaultParamsRecord(customEa),
      ForeignLeakKey: 42,
    },
  };

  const summary = runOptimisationSearch(customEa, dataset, ticks, baseConfig, {
    axes,
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 1200,
  });

  assert.equal(summary.totalExecuted, 1200);
  assert.equal(summary.runs.length, 1200);

  const eaKeys = new Set(customEa.params.map((p) => p.key));
  const distinctTradesCounts = new Set<number>();
  for (const run of summary.runs.slice(0, 50)) {
    assert.deepEqual(Object.keys(run.params).sort(), Array.from(eaKeys).sort());
    assert.equal((run.params as Record<string, unknown>).ForeignLeakKey, undefined);
    distinctTradesCounts.add(run.totalTrades);
  }
  assert.ok(distinctTradesCounts.size > 1, 'Custom EA parameter sweeps should drive varying trade behavior');

  const exportedSet = generateMt5SetFile(customEa, baseConfig, null, summary.runs[0].params);
  assert.ok(exportedSet.includes('AlphaPeriod='));
  assert.ok(!exportedSet.includes('ForeignLeakKey='));
});

test('Full sweep tests all possible combinations without stopping early and ranks Top 10 by Profit-to-Drawdown ratio', () => {
  const strategy = PRESET_STRATEGIES[0];
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-20');
  const params = buildDefaultParamsRecord(strategy);
  const baseConfig = {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-09-20',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'precision_tick' as const,
    modellingMode: 'real_ticks' as const,
    params,
  };

  // 5 x 5 x 3 = 75 total Cartesian combinations (all valid since fast <= 16 < slow >= 22)
  const axes = [
    { key: 'fastLen', values: [6, 8, 10, 12, 16] },
    { key: 'slowLen', values: [22, 26, 30, 36, 42] },
    { key: 'tpAtrMult', values: [1.8, 2.6, 3.4] },
  ];

  const summary = runOptimisationSearch(strategy, dataset, ticks, baseConfig, {
    axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 1000,
  });

  // Must not stop early on profitable match; must test all 75 combinations
  assert.equal(summary.stoppedEarly, false);
  assert.equal(summary.totalPlanned, 75);
  assert.equal(summary.totalExecuted, 75);
  assert.ok(summary.profitableCount > 1, 'Multiple profitable matches should be found and counted');

  // Top 10 must contain exactly 10 runs ordered best Profit-to-Drawdown -> least of Top 10
  assert.equal(summary.top10ByProfitToDrawdown.length, 10);
  for (let i = 1; i < summary.top10ByProfitToDrawdown.length; i++) {
    const prev = summary.top10ByProfitToDrawdown[i - 1];
    const curr = summary.top10ByProfitToDrawdown[i];
    assert.ok(
      prev.profitToDrawdownRatio >= curr.profitToDrawdownRatio,
      `Expected rank #${i} (${prev.profitToDrawdownRatio}) >= rank #${i + 1} (${curr.profitToDrawdownRatio})`
    );
  }
});

test('Full 11-month horizon tick generation covers Jan 2026 through Nov 2026 without truncation', () => {
  const xau = PRESET_DATASETS.find((d) => d.symbol === 'XAUUSD')!;
  const ticks = generateHistoricalTicks(xau, '2026-01-01', '2026-11-27');
  assert.ok(ticks.length >= 20000);

  const firstMonth = new Date(ticks[0].timestampUtc).getUTCMonth(); // 0 = Jan
  const lastMonth = new Date(ticks[ticks.length - 1].timestampUtc).getUTCMonth(); // 10 = Nov
  assert.equal(firstMonth, 0);
  assert.equal(lastMonth, 10);

  const barsH1 = aggregateTicksToBars(ticks, 'H1');
  const monthsSeen = new Set(barsH1.map((b) => new Date(b.time).getUTCMonth()));
  assert.equal(monthsSeen.size, 11, 'All 11 months Jan..Nov 2026 must contain H1 bars');
  assert.ok(barsH1.length > 4000, `Expected >4000 H1 bars across 11 months, got ${barsH1.length}`);
});

test('97-input Grid Bot simulates multi-layer basket drawdown and completes 2,000 combinations across Jan-Nov 2026', () => {
  const lines = [
    '//+------------------------------------------------------------------+',
    '//|                                         TitanGoldGrid_97.mq5     |',
    '//+------------------------------------------------------------------+',
    '#property version "6.10"',
    '#property description "Multi-Layer XAUUSD Grid & Martingale EA"',
    'input int    GridStepPoints   = 350;   // Grid step in points',
    'input int    MaxGridOrders    = 6;     // Max grid layers',
    'input double LotMultiplier    = 1.45;  // Grid lot multiplier',
    'input int    BasketTakeProfit = 450;   // Basket TP points',
    'input int    BasketStopLoss   = 1800;  // Basket SL points',
    'input int    FastEmaPeriod    = 12;    // Trend EMA fast',
    'input int    SlowEmaPeriod    = 36;    // Trend EMA slow',
    'input bool   UseTrendFilter   = false; // Directional filter',
    'input bool   AllowBuy         = true;  // Enable long grid',
    'input bool   AllowSell        = true;  // Enable short grid',
  ];
  for (let i = 1; i <= 87; i++) {
    lines.push(`input int    UiHudSetting${i}    = ${100 + i}; // Display / alert setting ${i}`);
  }
  lines.push('void OnTick() {}');

  const gridEa = parseImportedStrategyFile('TitanGoldGrid_97.mq5', lines.join('\n'));
  assert.equal(gridEa.params.length, 97);

  const xau = PRESET_DATASETS.find((d) => d.symbol === 'XAUUSD')!;
  const ticks = generateHistoricalTicks(xau, '2026-01-01', '2026-11-27');
  const defaults = buildDefaultParamsRecord(gridEa);

  const baseConfig = {
    strategyId: gridEa.id,
    strategyName: gridEa.name,
    engine: gridEa.engine,
    symbol: xau.symbol,
    provider: xau.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-01-01',
    dateTo: '2026-11-27',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: xau.avgSpreadPips,
    slippagePips: 0.2,
    simulationMode: 'precision_tick' as const,
    modellingMode: 'real_ticks' as const,
    params: defaults,
  };

  const singleRes = runBacktest(gridEa, xau, ticks, baseConfig);
  assert.ok(singleRes.analytics.totalTrades >= 30, `Expected >= 30 grid trades, got ${singleRes.analytics.totalTrades}`);
  assert.ok(singleRes.analytics.maxDrawdown > 0, 'Grid bot must produce realistic non-zero floating/closed drawdown');

  const genericAxes = buildGenericAxesConfig(gridEa, 'deep');
  const enabledAxes = genericAxes.filter((a) => a.enabled);
  assert.ok(enabledAxes.length >= 4 && enabledAxes.length <= 8, 'Core grid parameters prioritized');
  assert.ok(enabledAxes.some((a) => a.key === 'GridStepPoints'));
  assert.ok(enabledAxes.some((a) => a.key === 'MaxGridOrders'));
  assert.equal(genericAxes.find((a) => a.key === 'UiHudSetting1')?.enabled, false);

  const optAxes = axesConfigToOptimisationAxes(genericAxes);
  const summary = runOptimisationSearch(gridEa, xau, ticks, baseConfig, {
    axes: optAxes,
    algorithm: 'genetic',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: 1,
    minWinningTrades: 1,
    maxCombinations: 2000,
  });

  assert.equal(summary.totalExecuted, 2000);
  assert.equal(summary.stoppedEarly, false);
  assert.equal(summary.top10ByProfitToDrawdown.length, 10);
  const distinctTopOutcomes = new Set(
    summary.top10ByProfitToDrawdown.map((r) => `${r.netProfit.toFixed(2)}:${r.maxDrawdown.toFixed(2)}`)
  );
  assert.equal(distinctTopOutcomes.size, 10, 'Top 10 should represent 10 distinct parameter outcomes');
  for (let i = 1; i < summary.top10ByProfitToDrawdown.length; i++) {
    assert.ok(
      summary.top10ByProfitToDrawdown[i - 1].profitToDrawdownRatio >=
        summary.top10ByProfitToDrawdown[i].profitToDrawdownRatio
    );
  }
});

test('Selecting ALL inputs on a 97-input EA samples cleanly without NaN or overflow', () => {
  const lines = [
    '#property version "6.10"',
    '#property description "Full 97 Input Grid EA"',
    'input int    GridStepPoints   = 350;',
    'input int    MaxGridOrders    = 6;',
    'input double LotMultiplier    = 1.45;',
    'input int    BasketTakeProfit = 450;',
    'input string EaTag            = "GRID";',
  ];
  for (let i = 1; i <= 92; i++) {
    lines.push(`input int ExtraParam${i} = ${20 + i};`);
  }
  lines.push('void OnTick() {}');

  const gridEa = parseImportedStrategyFile('FullSelect97.mq5', lines.join('\n'));
  const allOn = setAllTunableAxesEnabled(buildGenericAxesConfig(gridEa, 'deep'), true);
  assert.equal(allOn.filter((a) => a.enabled).length, 96);
  assert.equal(allOn.find((a) => a.key === 'EaTag')?.enabled, false);

  const axes = axesConfigToOptimisationAxes(allOn);
  const baseParams = buildDefaultParamsRecord(gridEa);
  const combos = generateParameterCombinations(axes, baseParams, 250);
  assert.equal(combos.length, 250);
  for (const c of combos) {
    for (const [k, v] of Object.entries(c)) {
      if (k === 'EaTag') {
        assert.equal(v, 'GRID');
      } else {
        assert.ok(v !== undefined && !Number.isNaN(v), `Invalid value for ${k}: ${String(v)}`);
      }
    }
  }

  const xau = PRESET_DATASETS.find((d) => d.symbol === 'XAUUSD')!;
  const ticks = generateHistoricalTicks(xau, '2026-09-01', '2026-09-10');
  const summary = runOptimisationSearch(
    gridEa,
    xau,
    ticks,
    {
      strategyId: gridEa.id,
      strategyName: gridEa.name,
      engine: gridEa.engine,
      symbol: xau.symbol,
      provider: xau.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-10',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: xau.avgSpreadPips,
      slippagePips: 0.2,
      simulationMode: 'quick_ohlc',
      modellingMode: 'ohlc_1m',
      params: baseParams,
    },
    {
      axes,
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: 1,
      minWinningTrades: 1,
      maxCombinations: 120,
    }
  );
  assert.equal(summary.totalExecuted, 120);
  assert.equal(summary.top10ByProfitToDrawdown.length, 10);
});

test('runMonteCarloSimulation calculates accurate quantiles across bootstrap, permutation, and execution stress modes', () => {
  const sampleTrades = [
    { netPnl: 120 },
    { netPnl: -45 },
    { netPnl: 95 },
    { netPnl: 160 },
    { netPnl: -70 },
    { netPnl: 110 },
    { netPnl: -30 },
    { netPnl: 140 },
    { netPnl: -60 },
    { netPnl: 85 },
  ];
  const exactTotal = sampleTrades.reduce((acc, t) => acc + t.netPnl, 0);

  const perm = runMonteCarloSimulation(sampleTrades, 10_000, {
    mode: 'permutation',
    iterations: 500,
    drawdownBreachThresholdPct: 20,
    seed: 101,
  });
  assert.equal(perm.iterations, 500);
  assert.equal(perm.tradeCount, sampleTrades.length);
  assert.equal('riskOfRuinPct' in perm, false);
  // Permutation reorders the exact same trades, so final net profit stays invariant
  assert.equal(Math.round(perm.medianNetProfit), exactTotal);
  assert.equal(Math.round(perm.p5NetProfit), exactTotal);
  assert.equal(Math.round(perm.p95NetProfit), exactTotal);
  assert.ok(perm.p95MaxDrawdownPct >= perm.medianMaxDrawdownPct);
  assert.equal(perm.profitProbabilityPct, 100);
  assert.ok(perm.percentileBands.length >= 2);
  assert.ok(perm.sampledPaths.length > 0 && perm.sampledPaths.length <= 36);

  const boot = runMonteCarloSimulation(sampleTrades, 10_000, {
    mode: 'bootstrap',
    iterations: 500,
    drawdownBreachThresholdPct: 15,
    seed: 202,
  });
  assert.ok(boot.p95NetProfit >= boot.medianNetProfit);
  assert.ok(boot.medianNetProfit >= boot.p5NetProfit);
  assert.ok(boot.profitProbabilityPct >= 0 && boot.profitProbabilityPct <= 100);
  assert.ok(boot.drawdownBreachProbabilityPct >= 0 && boot.drawdownBreachProbabilityPct <= 100);
  assert.ok(boot.actualRuinProbabilityPct >= 0 && boot.actualRuinProbabilityPct <= 100);
  assert.equal('riskOfRuinPct' in boot, false);
  assert.equal(boot.profitHistogram.length, 10);

  const stress = runMonteCarloSimulation(sampleTrades, 10_000, {
    mode: 'execution_stress',
    iterations: 500,
    drawdownBreachThresholdPct: 15,
    stressNoisePct: 30,
    skipProbabilityPct: 8,
    seed: 303,
  });
  assert.ok(stress.p95MaxDrawdownPct >= 0);
  assert.ok(stress.medianNetProfit <= boot.medianNetProfit + 150);

  const emptyMc = runMonteCarloSimulation([], 10_000);
  assert.equal(emptyMc.tradeCount, 0);
  assert.equal(emptyMc.percentileBands.length, 1);
  assert.equal('riskOfRuinPct' in emptyMc, false);
});

test('generateMonteCarloCombinations & monte_carlo sweep respect EA bounds and rank Top 10 by profit-to-drawdown', () => {
  const ea = PRESET_STRATEGIES[0];
  const baseParams = buildDefaultParamsRecord(ea);
  const axesConfig = setAllTunableAxesEnabled(buildGenericAxesConfig(ea, 'standard'), true);
  const axes = axesConfigToOptimisationAxes(axesConfig);

  const combos = generateMonteCarloCombinations(axes, baseParams, 180, 9911);
  assert.equal(combos.length, 180);
  for (const combo of combos) {
    if (
      typeof combo.fastPeriod === 'number' &&
      typeof combo.slowPeriod === 'number'
    ) {
      assert.ok(combo.fastPeriod < combo.slowPeriod, 'fastPeriod must stay below slowPeriod');
    }
  }

  const xau = PRESET_DATASETS.find((d) => d.symbol === 'XAUUSD')!;
  const ticks = generateHistoricalTicks(xau, '2026-09-01', '2026-09-12');
  const mcSweep = runOptimisationSearch(
    ea,
    xau,
    ticks,
    {
      strategyId: ea.id,
      strategyName: ea.name,
      engine: ea.engine,
      symbol: xau.symbol,
      provider: xau.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-12',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: xau.avgSpreadPips,
      slippagePips: 0.2,
      simulationMode: 'quick_ohlc',
      modellingMode: 'ohlc_1m',
      params: baseParams,
    },
    {
      axes,
      algorithm: 'monte_carlo',
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: 1,
      minWinningTrades: 1,
      maxCombinations: 120,
      seed: 44421,
    }
  );
  assert.equal(mcSweep.algorithm, 'monte_carlo');
  assert.equal(mcSweep.totalExecuted, 120);
  assert.equal(mcSweep.top10ByProfitToDrawdown.length, 10);
  for (let i = 1; i < mcSweep.top10ByProfitToDrawdown.length; i++) {
    assert.ok(
      mcSweep.top10ByProfitToDrawdown[i - 1].profitToDrawdownRatio >=
        mcSweep.top10ByProfitToDrawdown[i].profitToDrawdownRatio
    );
  }
});

test('normalizeGeminiPlanResponse strips foreign keys, clamps ranges, and injects priorityCombinations in gemini_ai mode', () => {
  const ea = PRESET_STRATEGIES[0];
  const baseAxes = buildGenericAxesConfig(ea, 'standard');
  const firstNum = ea.params.find((p) => p.type === 'int' || p.type === 'float')!;
  const secondNum = ea.params.find((p) => (p.type === 'int' || p.type === 'float') && p.key !== firstNum.key)!;

  const plan = normalizeGeminiPlanResponse(ea, {
    strategyDiagnosis: 'Trend momentum EA tuned for XAUUSD H1 volatility.',
    rationale: 'Tighter fast lookback with wider trailing target.',
    axisDirectives: [
      {
        key: firstNum.key,
        enabled: true,
        start: (firstNum.min ?? 1) - 500, // out-of-bounds low -> should clamp
        end: (firstNum.max ?? 200) + 500, // out-of-bounds high -> should clamp
        step: 2,
      },
      {
        key: 'FOREIGN_NON_EXISTENT_INPUT',
        enabled: true,
        start: 1,
        end: 99,
        step: 1,
      },
    ],
    priorityCombinations: [
      {
        label: 'High-Conviction Core',
        values: [
          { key: firstNum.key, numberValue: Number(firstNum.defaultValue) },
          { key: secondNum.key, numberValue: Number(secondNum.defaultValue) },
          { key: 'FOREIGN_NON_EXISTENT_INPUT', numberValue: 999 },
        ],
      },
    ],
  });

  assert.equal(plan.model, 'gemini-4-hydrogen');
  assert.equal(
    plan.axisDirectives.some((d) => d.key === 'FOREIGN_NON_EXISTENT_INPUT'),
    false
  );
  const clampedDir = plan.axisDirectives.find((d) => d.key === firstNum.key)!;
  assert.ok(clampedDir);
  if (firstNum.min !== undefined) assert.ok((clampedDir.start ?? 0) >= firstNum.min);
  if (firstNum.max !== undefined) assert.ok((clampedDir.end ?? 0) <= firstNum.max);

  assert.equal(plan.priorityCombinations.length, 1);
  assert.equal(
    'FOREIGN_NON_EXISTENT_INPUT' in plan.priorityCombinations[0].params,
    false
  );

  const mergedAxes = applyGeminiDirectivesToAxes(baseAxes, plan.axisDirectives);
  assert.equal(mergedAxes.length, baseAxes.length);

  const xau = PRESET_DATASETS.find((d) => d.symbol === 'XAUUSD')!;
  const ticks = generateHistoricalTicks(xau, '2026-09-01', '2026-09-10');
  const aiSummary = runOptimisationSearch(
    ea,
    xau,
    ticks,
    {
      strategyId: ea.id,
      strategyName: ea.name,
      engine: ea.engine,
      symbol: xau.symbol,
      provider: xau.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-10',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: xau.avgSpreadPips,
      slippagePips: 0.2,
      simulationMode: 'quick_ohlc',
      modellingMode: 'ohlc_1m',
      params: buildDefaultParamsRecord(ea),
    },
    {
      axes: axesConfigToOptimisationAxes(mergedAxes),
      algorithm: 'gemini_ai',
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: 1,
      minWinningTrades: 1,
      maxCombinations: 60,
      priorityCombinations: plan.priorityCombinations.map((p) => p.params),
    }
  );
  assert.equal(aiSummary.algorithm, 'gemini_ai');
  assert.equal(aiSummary.totalExecuted, 60);
  assert.equal(aiSummary.top10ByProfitToDrawdown.length, 10);
});




