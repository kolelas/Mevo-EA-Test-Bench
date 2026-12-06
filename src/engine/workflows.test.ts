import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  BacktestConfig,
  DatasetInfo,
  StrategyDefinition,
  TickRecord,
} from '../types/quant';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';
import { generateHistoricalTicks, parseCsvTicks } from './marketData';
import { runBacktest, runOptimisationSearch, exportReportCsv } from './backtestEngine';
import {
  buildDefaultParamsRecord,
  generateMt5SetFile,
  parseImportedStrategyFile,
  resetStrategyParamsToDefaults,
} from './strategyImport';
import {
  doesOptimisationMatchContext,
  exportOptimisationCsv,
  exportOptimisationJson,
  exportReportJson,
  validateBacktestInputs,
} from './reportExports';
import { buildMt5NotPerformedResult } from './mt5Adapter';
import {
  buildFullMt5ReportFromBacktest,
  buildNonTechnicalSummary,
} from './mt5ReportSummary';
import { buildGenericAxesConfig, axesConfigToOptimisationAxes } from './genericOptimiser';
import { resolveAuthorizedSection } from './accessControl';
import { readSectionFromSearch, syncBrowserSectionHistory } from './navigation';
import { createE2eFixtureUser, isE2eAuthFixtureAllowed } from '../utils/e2eAuthFixture';

function buildTestConfig(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  overrides: Partial<BacktestConfig> = {}
): BacktestConfig {
  return {
    strategyId: strategy.id,
    strategyName: strategy.name,
    engine: strategy.engine,
    symbol: dataset.symbol,
    provider: dataset.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: dataset.avgSpreadPips,
    slippagePips: 0.2,
    simulationMode: 'precision_tick',
    modellingMode: 'real_ticks',
    allowApproximateMt5Research: false,
    params: buildDefaultParamsRecord(strategy),
    ...overrides,
  };
}

test('Strategy Lab workflow: imports Pine, flags broken MQL5, and exports edited .set parameters', () => {
  const validPine = [
    '//@version=5',
    'strategy("Lab Momentum Flow", overlay=true)',
    'fastLen = input.int(9, "Fast Period", minval=2, maxval=50, step=1)',
    'slowLen = input.int(26, "Slow Period", minval=10, maxval=100, step=2)',
    'fastEma = ta.ema(close, fastLen)',
    'slowEma = ta.ema(close, slowLen)',
    'if ta.crossover(fastEma, slowEma)',
    '    strategy.entry("Long", strategy.long)',
    'if ta.crossunder(fastEma, slowEma)',
    '    strategy.close("Long")',
  ].join('\n');

  const importedPine = parseImportedStrategyFile('lab_momentum.pine', validPine);
  assert.equal(importedPine.engine, 'pine');
  assert.equal(importedPine.compiledValid, true);
  assert.equal(importedPine.params.length, 2);

  const editedCfg = buildTestConfig(importedPine, PRESET_DATASETS[0], {
    params: { ...buildDefaultParamsRecord(importedPine), fastLen: 14 },
  });
  const setOutput = generateMt5SetFile(importedPine, editedCfg, null);
  assert.ok(setOutput.includes('Lab Momentum Flow'));
  assert.ok(setOutput.includes('fastLen=14||9||'));
  assert.ok(setOutput.includes('Symbol: EURUSD | Timeframe: H1'));

  const brokenMq5 = [
    '#property strict',
    'input int FastPeriod = 10;',
    'void BrokenHandler() { int x = 1; }',
  ].join('\n');
  const importedBroken = parseImportedStrategyFile('broken_ea.mq5', brokenMq5);
  assert.equal(importedBroken.engine, 'mt5');
  assert.equal(importedBroken.compiledValid, false);

  const synthTicks = generateHistoricalTicks(PRESET_DATASETS[0], '2026-09-01', '2026-09-05');
  const invalidRun = validateBacktestInputs(
    importedBroken,
    PRESET_DATASETS[0],
    synthTicks,
    buildTestConfig(importedBroken, PRESET_DATASETS[0])
  );
  assert.equal(invalidRun.valid, false);
  assert.match(invalidRun.error || '', /compile error/i);
});

test('Backtesting workflow: executes on user CSV ticks, rejects empty non-synthetic ticks, and keeps MT5 honest', () => {
  const pineStrat = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );

  // Build deterministic user-uploaded CSV dataset spanning multiple hours for H1 bars
  const csvRows = ['timestamp,bid,ask,last,volume'];
  const baseMs = Date.parse('2026-09-01T00:00:00.000Z');
  for (let i = 0; i < 600; i++) {
    const ts = new Date(baseMs + i * 10 * 60_000).toISOString();
    const wave = Math.sin(i / 8) * 0.0045 + i * 0.00001;
    const bid = (1.1000 + wave).toFixed(5);
    const ask = (1.10015 + wave).toFixed(5);
    csvRows.push(`${ts},${bid},${ask},${bid},5`);
  }

  const parsedCsv = parseCsvTicks(csvRows.join('\n'), 'EURUSD', 'Uploaded CSV: eurusd_hist.csv');
  assert.ok(parsedCsv.ticks.length >= 500);

  const userDataset: DatasetInfo = {
    ...PRESET_DATASETS[0],
    symbol: 'EURUSD',
    provenanceType: 'uploaded',
    quoteProvenance: parsedCsv.quoteProvenance,
    storageScope: 'cloud_persisted',
    isSynthetic: false,
    provider: 'Uploaded CSV: eurusd_hist.csv',
    tickCount: parsedCsv.ticks.length,
    dateFrom: '2026-09-01',
    dateTo: '2026-09-06',
    dataQualityReport: {
      datasetSource: 'Uploaded CSV: eurusd_hist.csv',
      quoteProvenance: parsedCsv.quoteProvenance,
      recordsReceived: parsedCsv.recordsReceived,
      recordsAccepted: parsedCsv.recordsAccepted,
      recordsRejected: parsedCsv.recordsRejected,
      recordsNormalized: parsedCsv.recordsNormalized,
      headerSkipped: parsedCsv.headerSkipped,
      rejectionReasons: parsedCsv.rejectionReasons,
      validationWarnings: parsedCsv.validationWarnings,
      fingerprint: parsedCsv.fingerprint,
      validatedAtUtc: parsedCsv.validatedAtUtc,
    },
  };

  const cfg = buildTestConfig(pineStrat, userDataset, {
    dateFrom: '2026-09-01',
    dateTo: '2026-09-06',
  });

  // Must refuse non-synthetic dataset if ticks are empty (no silent synthetic generation)
  const emptyCheck = validateBacktestInputs(pineStrat, userDataset, [] as TickRecord[], cfg);
  assert.equal(emptyCheck.valid, false);
  assert.match(emptyCheck.error || '', /No real or uploaded ticks found/i);

  // Must also refuse inverted dates, tiny capital, and zero lot size
  assert.equal(
    validateBacktestInputs(pineStrat, userDataset, parsedCsv.ticks, {
      ...cfg,
      dateFrom: '2026-09-10',
      dateTo: '2026-09-01',
    }).valid,
    false
  );
  assert.equal(
    validateBacktestInputs(pineStrat, userDataset, parsedCsv.ticks, {
      ...cfg,
      initialCapital: 50,
    }).valid,
    false
  );
  assert.equal(
    validateBacktestInputs(pineStrat, userDataset, parsedCsv.ticks, {
      ...cfg,
      lotSize: 0,
    }).valid,
    false
  );

  // Valid execution on uploaded CSV ticks
  assert.equal(validateBacktestInputs(pineStrat, userDataset, parsedCsv.ticks, cfg).valid, true);
  const btRes = runBacktest(pineStrat, userDataset, parsedCsv.ticks, cfg);
  assert.equal(btRes.isSyntheticData, false);
  assert.equal(btRes.provenanceType, 'uploaded');
  assert.equal(btRes.executed, true);
  assert.ok(btRes.bars.length > 0);
  assert.ok(Number.isFinite(btRes.analytics.netProfit));

  // Unpaired MT5 execution produces honest not_performed state
  const mt5Strat = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'mt5') || PRESET_STRATEGIES[0]
  );
  const notPerformed = buildMt5NotPerformedResult(
    mt5Strat,
    userDataset,
    parsedCsv.ticks,
    buildTestConfig(mt5Strat, userDataset, { dateFrom: '2026-09-01', dateTo: '2026-09-06' }),
    'Local MT5 terminal not connected'
  );
  assert.equal(notPerformed.executed, false);
  assert.equal(notPerformed.executionBackend, 'mt5_not_performed');
  assert.equal(notPerformed.analytics.totalTrades, 0);
});

test('Optimisation & Dashboard workflow: records full traceability metadata and scopes context cleanly', () => {
  const pineStrat = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-08');
  const cfg = buildTestConfig(pineStrat, dataset, {
    dateFrom: '2026-09-01',
    dateTo: '2026-09-08',
  });

  const axesCfg = buildGenericAxesConfig(pineStrat);
  const axes = axesConfigToOptimisationAxes(axesCfg).slice(0, 2).map((a) => ({
    ...a,
    values: a.values.slice(0, 2),
  }));

  const optSummary = runOptimisationSearch(pineStrat, dataset, ticks, cfg, {
    axes,
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 0,
    minWinningTrades: 0,
    maxCombinations: 4,
  });

  assert.equal(optSummary.strategyId, pineStrat.id);
  assert.equal(optSummary.strategyName, pineStrat.name);
  assert.equal(optSummary.symbol, dataset.symbol);
  assert.equal(optSummary.timeframe, cfg.timeframe);
  assert.equal(optSummary.dateFrom, cfg.dateFrom);
  assert.equal(optSummary.dateTo, cfg.dateTo);
  assert.equal(optSummary.provider, dataset.provider);
  assert.equal(optSummary.provenanceType, dataset.provenanceType);
  assert.equal(optSummary.isSyntheticData, dataset.isSynthetic);
  assert.ok(optSummary.createdAt);

  assert.equal(
    doesOptimisationMatchContext(optSummary, pineStrat.id, 'EURUSD', 'H1'),
    true
  );
  assert.equal(
    doesOptimisationMatchContext(optSummary, 'other-strategy', 'EURUSD', 'H1'),
    false
  );
  assert.equal(
    doesOptimisationMatchContext(optSummary, pineStrat.id, 'GBPUSD', 'H1'),
    false
  );
  assert.equal(
    doesOptimisationMatchContext(optSummary, pineStrat.id, 'EURUSD', 'D1'),
    false
  );
});

test('Analytics & Exports workflow: reports zero recoveryFactor on zero drawdown and preserves CSV/JSON provenance', () => {
  const pineStrat = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-10');
  const cfg = buildTestConfig(pineStrat, dataset, {
    dateFrom: '2026-09-01',
    dateTo: '2026-09-10',
  });
  const res = runBacktest(pineStrat, dataset, ticks, cfg);

  // Inject zero-drawdown clone to verify recoveryFactor is honestly 0 (never hardcoded 5 or 10)
  const zeroDdRes = {
    ...res,
    analytics: {
      ...res.analytics,
      maxDrawdown: 0,
      maxDrawdownPct: 0,
    },
  };
  const mt5Report = buildFullMt5ReportFromBacktest(zeroDdRes);
  assert.equal(mt5Report.recoveryFactor, 0);
  const plainSummary = buildNonTechnicalSummary(mt5Report);
  assert.ok(plainSummary.cards.length > 0);

  // CSV compatibility + extended provenance + formula safety
  const injectedTrade = {
    ...(res.trades[0] || {
      id: '=CMD|calc',
      direction: 'buy' as const,
      entryTime: Date.parse('2026-09-02T00:00:00Z'),
      exitTime: Date.parse('2026-09-02T04:00:00Z'),
      entryPrice: 1.1,
      exitPrice: 1.102,
      volume: 0.1,
      sl: 1.095,
      tp: 1.105,
      commission: 0.7,
      slippageCost: 0.2,
      spreadCost: 1.1,
      swapCost: -0.15,
      grossPnl: 20,
      netPnl: 18.95,
      returnPct: 0.19,
      exitReason: 'take_profit' as const,
    }),
    id: '=HYPERLINK("http://evil")',
  };
  const csv = exportReportCsv({ ...res, trades: [injectedTrade] });
  const lines = csv.split('\n');
  assert.ok(lines[0].startsWith('Trade ID,Direction,Entry Time (UTC),Exit Time (UTC)'));
  assert.ok(lines[0].includes('Spread Cost,Swap Cost,Strategy,Symbol,Timeframe,Date From,Date To,Provider,Provenance,Synthetic Data,Dataset Fingerprint'));
  assert.ok(lines[1].startsWith('"\'=HYPERLINK'));
  assert.ok(lines[1].includes(dataset.symbol));

  // JSON Backtest report provenance
  const jsonPayload = JSON.parse(exportReportJson(res)) as {
    datasetProvenance: { symbol: string; provider: string; isSyntheticData: boolean };
    analytics: { totalTrades: number };
  };
  assert.equal(jsonPayload.datasetProvenance.symbol, dataset.symbol);
  assert.equal(jsonPayload.datasetProvenance.provider, dataset.provider);
  assert.equal(jsonPayload.datasetProvenance.isSyntheticData, dataset.isSynthetic);
  assert.equal(jsonPayload.analytics.totalTrades, res.analytics.totalTrades);

  // Traced Optimisation CSV & JSON exports
  const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(pineStrat))
    .slice(0, 1)
    .map((a) => ({ ...a, values: a.values.slice(0, 2) }));
  const opt = runOptimisationSearch(pineStrat, dataset, ticks, cfg, {
    axes,
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 0,
    minWinningTrades: 0,
    maxCombinations: 2,
  });
  const sweptKeys = axes.map((a) => a.key);
  const optCsv = exportOptimisationCsv(opt, opt.runs, sweptKeys);
  const optLines = optCsv.split('\n');
  assert.ok(optLines[0].includes('dataset_fingerprint'));
  assert.ok(optLines[0].includes('test_run_id,loop_status,run_status,app_version,dataset_id,dataset_version'));
  assert.ok(optLines[0].includes('config_id,config_fingerprint'));
  assert.ok(optLines[0].includes('strategy,symbol,timeframe'));
  assert.ok(optLines[1].includes(pineStrat.name));

  const optJson = JSON.parse(exportOptimisationJson(opt)) as {
    traceability: { strategyId: string; symbol: string; timeframe: string; testRunId: string; loopStatus: string };
    runs: unknown[];
  };
  assert.equal(optJson.traceability.strategyId, pineStrat.id);
  assert.equal(optJson.traceability.symbol, dataset.symbol);
  assert.ok(optJson.traceability.testRunId);
  assert.ok(optJson.traceability.loopStatus);
  assert.equal(optJson.runs.length, opt.runs.length);
});

test('Navigation & access isolation workflow: restores history state and blocks admin routes for standard users', () => {
  const pushed: string[] = [];
  const replaced: string[] = [];
  const fakeWindow = {
    location: { href: 'http://localhost:3000/?section=dashboard' },
    history: {
      pushState: (_d: unknown, _u: string, url?: string | URL | null) => {
        if (url) {
          pushed.push(String(url));
          fakeWindow.location.href = `http://localhost:3000${String(url)}`;
        }
      },
      replaceState: (_d: unknown, _u: string, url?: string | URL | null) => {
        if (url) {
          replaced.push(String(url));
          fakeWindow.location.href = `http://localhost:3000${String(url)}`;
        }
      },
    },
  };

  assert.equal(resolveAuthorizedSection('admin-archive', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('supervisor', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('roadmap', false), 'dashboard');
  assert.equal(resolveAuthorizedSection('admin-archive', true), 'admin-archive');

  const navNonAdmin = syncBrowserSectionHistory('admin-archive', false, 'replace', fakeWindow);
  assert.equal(navNonAdmin.section, 'dashboard');

  const navWorkspace = syncBrowserSectionHistory('workspace', false, 'push', fakeWindow);
  assert.equal(navWorkspace.section, 'workspace');
  assert.equal(navWorkspace.changed, true);
  assert.equal(readSectionFromSearch(new URL(fakeWindow.location.href).search), 'workspace');

  const navAdmin = syncBrowserSectionHistory('admin-archive', true, 'push', fakeWindow);
  assert.equal(navAdmin.section, 'admin-archive');
  assert.ok(pushed.some((u) => u.includes('section=admin-archive')));
  assert.equal(readSectionFromSearch('?section=optimisation'), 'optimisation');
});

test('E2E Auth Fixture guard: active strictly in dev + localhost + explicit flag, never in production', () => {
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: false,
      mode: 'development',
      hostname: '127.0.0.1',
    }),
    true
  );
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: false,
      mode: 'development',
      hostname: 'localhost',
    }),
    true
  );

  // Must NEVER activate in production builds or production mode
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: true,
      mode: 'development',
      hostname: '127.0.0.1',
    }),
    false
  );
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: false,
      mode: 'production',
      hostname: 'localhost',
    }),
    false
  );

  // Must NEVER activate on non-loopback hosts or without flag === '1'
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: false,
      mode: 'development',
      hostname: 'mevo-quant-lab.web.app',
    }),
    false
  );
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: '1',
      isProd: false,
      mode: 'development',
      hostname: '192.168.1.20',
    }),
    false
  );
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: undefined,
      isProd: false,
      mode: 'development',
      hostname: 'localhost',
    }),
    false
  );
  assert.equal(
    isE2eAuthFixtureAllowed({
      flagValue: 'true',
      isProd: false,
      mode: 'development',
      hostname: 'localhost',
    }),
    false
  );

  const fixture = createE2eFixtureUser();
  assert.equal(fixture.firebaseUser.uid, 'e2e_trader_1');
  assert.equal(fixture.profile.role, 'user');
});

