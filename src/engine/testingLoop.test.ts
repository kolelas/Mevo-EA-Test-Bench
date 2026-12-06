import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BacktestConfig, DatasetInfo, GenericAxisConfig, StrategyDefinition, TickRecord } from '../types/quant';
import { MEVO_APP_VERSION } from '../types/quant';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';
import { generateHistoricalTicks } from './marketData';
import { runOptimisationSearchAsync } from './backtestEngine';
import { buildDefaultParamsRecord, resetStrategyParamsToDefaults } from './strategyImport';
import { buildGenericAxesConfig } from './genericOptimiser';
import {
  CHECKPOINT_SCHEMA_VERSION,
  TESTING_LOOP_SAFETY_CAP,
  canResumeCheckpoint,
  computeBigIntCombinationSpace,
  computeConfigSpaceHash,
  createTestRunId,
  decodeMixedRadixCandidate,
  finalizeCheckpoint,
  resolveAlgorithmSearchMode,
  resolveLoopTerminalStatus,
  validateAndMigrateCheckpoint,
  validateTestingLoopConfiguration,
} from './testingLoop';
import {
  buildCheckpointStorageKey,
  buildLegacyCheckpointStorageKey,
  clearLocalOptimisationCheckpoint,
  loadLocalOptimisationCheckpoint,
  saveLocalOptimisationCheckpoint,
  type StorageLike,
  type WorkspaceLoopSettingsSnapshot,
} from '../utils/testingLoopCheckpointStore';
import { compactOptimisationForCloud } from './tickArchive';

function buildConfig(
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
    dateTo: '2026-09-07',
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

test('Regression guard: legacy 2,000+ fixed-run controls and OptimisationView are retired from UI', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');
  assert.equal(fs.existsSync(path.join(srcRoot, 'components', 'OptimisationView.tsx')), false);

  const uiFiles = [
    path.join(srcRoot, 'App.tsx'),
    path.join(srcRoot, 'components', 'DashboardView.tsx'),
    path.join(srcRoot, 'components', 'WorkspaceView.tsx'),
    path.join(srcRoot, 'components', 'InteractiveWorkspaceView.tsx'),
  ];

  for (const file of uiFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes('PASS_BUDGET_PRESETS'), false, `${file} must not define PASS_BUDGET_PRESETS`);
    assert.equal(content.includes('2,000+'), false, `${file} must not reference legacy 2,000+ labels`);
    assert.equal(
      content.includes('onRunMultiThousandTests'),
      false,
      `${file} must not reference onRunMultiThousandTests`
    );
    assert.equal(
      content.includes('OptimisationView'),
      false,
      `${file} must not import or render legacy OptimisationView`
    );
  }
});

test('validateTestingLoopConfiguration enforces compiled strategy, valid bounds, non-empty space, and safety cap', () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const axes = buildGenericAxesConfig(pine, 'standard');

  // Empty enabled axes rejected
  const disabledAxes = axes.map((a) => ({ ...a, enabled: false }));
  const emptyCheck = validateTestingLoopConfiguration(pine, disabledAxes, 'slow_complete', 100);
  assert.equal(emptyCheck.valid, false);
  assert.match(emptyCheck.error || '', /empty/i);

  // Disabled single-config mode succeeds even with no swept axes
  const singleCheck = validateTestingLoopConfiguration(pine, disabledAxes, 'disabled', 1);
  assert.equal(singleCheck.valid, true);
  assert.equal(singleCheck.totalConfigurationSpace, 1);

  // Inverted bounds rejected
  const invertedAxes: GenericAxisConfig[] = axes.map((a, idx) =>
    idx === 0 && a.type !== 'bool' && a.type !== 'string'
      ? { ...a, enabled: true, start: 50, end: 10 }
      : a
  );
  const invertedCheck = validateTestingLoopConfiguration(pine, invertedAxes, 'slow_complete', 100);
  assert.equal(invertedCheck.valid, false);
  assert.match(invertedCheck.error || '', /end/i);

  // Step <= 0 rejected
  const zeroStepAxes: GenericAxisConfig[] = axes.map((a, idx) =>
    idx === 0 && a.type !== 'bool' && a.type !== 'string'
      ? { ...a, enabled: true, start: 5, end: 15, step: 0 }
      : a
  );
  const stepCheck = validateTestingLoopConfiguration(pine, zeroStepAxes, 'slow_complete', 100);
  assert.equal(stepCheck.valid, false);
  assert.match(stepCheck.error || '', /step > 0/i);

  // Uncompiled strategy rejected
  const brokenStrat = { ...pine, compiledValid: false };
  const brokenCheck = validateTestingLoopConfiguration(brokenStrat, axes, 'genetic', 100);
  assert.equal(brokenCheck.valid, false);

  // Cap bounded by TESTING_LOOP_SAFETY_CAP
  const boundedCheck = validateTestingLoopConfiguration(pine, axes, 'genetic', TESTING_LOOP_SAFETY_CAP * 4);
  assert.equal(boundedCheck.valid, true);
  assert.ok(boundedCheck.effectivePlannedLimit <= TESTING_LOOP_SAFETY_CAP);
});

test('Testing Loop supports cooperative Pause -> Resume without duplicate fingerprints and separates completed vs exhausted', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 5, step: 2, end: 11 } // 4 values: 5, 7, 9, 11
      : idx === 1
        ? { ...a, enabled: true, start: 20, step: 5, end: 30 } // 3 values: 20, 25, 30
        : { ...a, enabled: false }
  );

  const validation = validateTestingLoopConfiguration(pine, axesCfg, 'slow_complete', 100);
  assert.equal(validation.valid, true);
  assert.equal(validation.totalConfigurationSpace, 12);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', validation.axes);
  const runId = createTestRunId('test');

  // 1) Start Grid loop and cooperatively pause cleanly after 3 candidates evaluated
  let gridChecks = 0;
  const pausedSummary = await runOptimisationSearchAsync(
    pine,
    dataset,
    ticks,
    cfg,
    {
      axes: validation.axes,
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: -10_000,
      minWinningTrades: 0,
      maxCombinations: 12,
      totalConfigurationSpace: 12,
      configSpaceHash: spaceHash,
      testRunId: runId,
      shouldPause: () => {
        gridChecks++;
        return gridChecks > 3;
      },
    }
  );

  assert.equal(pausedSummary.loopStatus, 'paused');
  assert.equal(pausedSummary.totalExecuted, 3);
  assert.equal(pausedSummary.remainingCombinations, 9);
  assert.ok(pausedSummary.checkpoint);
  assert.equal(canResumeCheckpoint(pausedSummary.checkpoint, spaceHash), true);
  assert.equal(canResumeCheckpoint(pausedSummary.checkpoint, 'wrong_hash'), false);

  // Verify cloud compaction preserves checkpoint safely
  const compacted = compactOptimisationForCloud(pausedSummary);
  assert.ok(compacted.checkpoint);
  assert.equal(compacted.checkpoint?.testedFingerprints.length, 3);

  // 2) Resume with cap of 4 -> tests 4 new candidates (cumulative 7), stops cleanly as 'completed' with 5 remaining
  const capSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 4,
    totalConfigurationSpace: 12,
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: compacted.checkpoint,
    priorRuns: compacted.runs,
  });

  assert.equal(capSummary.loopStatus, 'completed');
  assert.equal(capSummary.totalExecuted, 7);
  assert.equal(capSummary.remainingCombinations, 5);
  assert.equal(capSummary.testRunId, runId);

  // 3) Continue remaining -> reaches 12/12 and settles cleanly as 'exhausted' with zero duplicate fingerprints
  const exhaustedSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 20,
    totalConfigurationSpace: 12,
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: capSummary.checkpoint,
    priorRuns: capSummary.runs,
  });

  assert.equal(exhaustedSummary.loopStatus, 'exhausted');
  assert.equal(exhaustedSummary.totalExecuted, 12);
  assert.equal(exhaustedSummary.remainingCombinations, 0);
  assert.equal(exhaustedSummary.appVersion, MEVO_APP_VERSION);

  const uniqueFingerprints = new Set(exhaustedSummary.runs.map((r) => r.configFingerprint));
  assert.equal(uniqueFingerprints.size, 12);
  for (const r of exhaustedSummary.runs) {
    assert.ok(r.configId);
    assert.ok(r.configFingerprint);
    assert.ok(r.datasetId);
    assert.ok(r.datasetVersion);
    assert.equal(r.testRunId, runId);
    assert.ok(r.executedAtUtc);
    assert.equal(r.status, 'completed');
    assert.equal(r.appVersion, MEVO_APP_VERSION);
  }
});

test('Testing Loop Genetic mode resumes cleanly without duplicate fingerprints and rejects empty non-synthetic ticks', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const synthDataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(synthDataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, synthDataset);

  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 6, step: 2, end: 14 }
      : idx === 1
        ? { ...a, enabled: true, start: 18, step: 4, end: 30 }
        : { ...a, enabled: false }
  );
  const validation = validateTestingLoopConfiguration(pine, axesCfg, 'genetic', 20);
  assert.equal(validation.valid, true);
  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'genetic', validation.axes);

  let geneticChecks = 0;
  const pausedGenetic = await runOptimisationSearchAsync(
    pine,
    synthDataset,
    ticks,
    cfg,
    {
      axes: validation.axes,
      algorithm: 'genetic',
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: -10_000,
      minWinningTrades: 0,
      maxCombinations: 12,
      totalConfigurationSpace: validation.totalConfigurationSpace,
      configSpaceHash: spaceHash,
      shouldPause: () => {
        geneticChecks++;
        return geneticChecks > 5;
      },
    }
  );
  assert.equal(pausedGenetic.loopStatus, 'paused');
  assert.equal(pausedGenetic.totalExecuted, 5);

  const resumedGenetic = await runOptimisationSearchAsync(pine, synthDataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'genetic',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 5,
    totalConfigurationSpace: validation.totalConfigurationSpace,
    configSpaceHash: spaceHash,
    testRunId: pausedGenetic.testRunId,
    resumeCheckpoint: pausedGenetic.checkpoint,
    priorRuns: pausedGenetic.runs,
  });

  const uniqueFp = new Set(resumedGenetic.runs.map((r) => r.configFingerprint));
  assert.equal(resumedGenetic.runs.length, 10);
  assert.equal(uniqueFp.size, 10);

  // Empty non-synthetic ticks must fail honestly (no synthetic fallback)
  const nonSynth: DatasetInfo = {
    ...synthDataset,
    isSynthetic: false,
    provenanceType: 'uploaded',
    provider: 'Uploaded CSV: test.csv',
  };
  const failedSummary = await runOptimisationSearchAsync(pine, nonSynth, [] as TickRecord[], cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 0,
    minWinningTrades: 0,
    maxCombinations: 5,
    totalConfigurationSpace: validation.totalConfigurationSpace,
    configSpaceHash: spaceHash,
  });
  assert.equal(failedSummary.loopStatus, 'failed');
  assert.equal(failedSummary.totalExecuted, 0);

  // Terminal status truth table
  assert.equal(
    resolveLoopTerminalStatus({
      testedCount: 10,
      totalConfigurationSpace: 10,
      paused: false,
      cancelled: false,
      failed: false,
    }).status,
    'exhausted'
  );
  assert.equal(
    resolveLoopTerminalStatus({
      testedCount: 6,
      totalConfigurationSpace: 10,
      paused: false,
      cancelled: true,
      failed: false,
    }).status,
    'cancelled'
  );
});

test('Continue Remaining executes fresh batches cleanly on >50,000 configuration spaces', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  const deepAxes = buildGenericAxesConfig(pine, 'deep');
  const validation = validateTestingLoopConfiguration(pine, deepAxes, 'slow_complete', 4);
  assert.equal(validation.valid, true);
  assert.ok(validation.totalConfigurationSpace > 50_000);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', validation.axes);
  const runId = createTestRunId('large');

  const batch1 = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 4,
    totalConfigurationSpace: validation.totalConfigurationSpace,
    configSpaceHash: spaceHash,
    testRunId: runId,
  });

  assert.equal(batch1.loopStatus, 'completed');
  assert.equal(batch1.totalExecuted, 4);

  const batch2 = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 4,
    totalConfigurationSpace: validation.totalConfigurationSpace,
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: batch1.checkpoint,
    priorRuns: batch1.runs,
  });

  assert.equal(batch2.loopStatus, 'completed');
  assert.equal(batch2.totalExecuted, 8);
  const fps = new Set(batch2.runs.map((r) => r.configFingerprint));
  assert.equal(fps.size, 8);
});

test('BigInt mixed-radix streaming continues cleanly across the 50,000 threshold without duplicates or skips', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  // Build explicit 56,000-config space (10 * 20 * 28 * 10 = 56,000 > 50,000)
  const numericParams = pine.params.filter((p) => p.type === 'int' || p.type === 'float');
  assert.ok(numericParams.length >= 2);
  const largeAxes = [
    { key: numericParams[0].key, values: Array.from({ length: 10 }, (_, i) => i + 2) }, // fast: 2..11
    { key: numericParams[1].key, values: Array.from({ length: 5600 }, (_, i) => i + 20) }, // slow: 20..5619 (always > fast)
  ];
  const totalBig = computeBigIntCombinationSpace(largeAxes);
  assert.equal(totalBig, 56_000n);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', largeAxes);
  const runId = createTestRunId('over50k');

  // Seed checkpoint right before 50,000 boundary (cursorIndexBig = '49997')
  const seedCheckpoint = finalizeCheckpoint({
    testRunId: runId,
    strategyId: pine.id,
    symbol: cfg.symbol,
    timeframe: cfg.timeframe,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    searchMode: 'exhaustive',
    configSpaceHash: spaceHash,
    totalConfigurationSpace: 56_000,
    totalConfigurationSpaceBig: '56000',
    remainingCombinations: 6_003,
    testedFingerprints: [],
    cursorIndex: 49_997,
    cursorIndexBig: '49997',
    status: 'paused',
    terminationReason: 'Paused near 50k threshold',
    updatedAtUtc: new Date().toISOString(),
  });

  const batchBeyond50k = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: largeAxes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    maxCombinations: 6,
    totalConfigurationSpace: 56_000,
    totalConfigurationSpaceBig: '56000',
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: seedCheckpoint,
    priorRuns: [],
  });

  assert.equal(batchBeyond50k.loopStatus, 'completed');
  assert.equal(batchBeyond50k.totalExecuted, 6);
  assert.equal(batchBeyond50k.checkpoint?.cursorIndex, 50_003);
  assert.equal(batchBeyond50k.checkpoint?.cursorIndexBig, '50003');
  assert.equal(batchBeyond50k.remainingCombinations, 55_994);

  const decodedExpected = [49_997n, 49_998n, 49_999n, 50_000n, 50_001n, 50_002n].map((idx) =>
    decodeMixedRadixCandidate(idx, largeAxes, cfg.params)
  );
  const actualPairs = new Set(
    batchBeyond50k.runs.map((r) => `${r.params[numericParams[0].key]}:${r.params[numericParams[1].key]}`)
  );
  for (const exp of decodedExpected) {
    assert.ok(actualPairs.has(`${exp[numericParams[0].key]}:${exp[numericParams[1].key]}`));
  }
  assert.equal(actualPairs.size, 6);
});

test('Heuristic algorithms (genetic, monte_carlo) complete as completed instead of exhausted', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 5, step: 5, end: 10 }
      : idx === 1
        ? { ...a, enabled: true, start: 20, step: 10, end: 30 }
        : { ...a, enabled: false }
  );

  for (const alg of ['genetic', 'monte_carlo'] as const) {
    assert.equal(resolveAlgorithmSearchMode(alg), 'heuristic');
    const validation = validateTestingLoopConfiguration(pine, axesCfg, alg, 10);
    assert.equal(validation.valid, true);
    const spaceHash = computeConfigSpaceHash(pine.id, cfg, alg, validation.axes);

    const summary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
      axes: validation.axes,
      algorithm: alg,
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: -10_000,
      minWinningTrades: 0,
      maxCombinations: 4,
      totalConfigurationSpace: validation.totalConfigurationSpace,
      totalConfigurationSpaceBig: validation.totalConfigurationSpaceBig,
      configSpaceHash: spaceHash,
    });

    assert.equal(summary.searchMode, 'heuristic');
    assert.equal(summary.loopStatus, 'completed');
    assert.notEqual(summary.loopStatus, 'exhausted');
  }
});

test('Checkpoint v2 validates integrity hashes, auto-migrates v1, detects tampering/future versions, and persists workspace settings', () => {
  const mem = new Map<string, string>();
  const store: StorageLike = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => {
      mem.set(k, v);
    },
    removeItem: (k) => {
      mem.delete(k);
    },
  };

  // Legacy v1 un-versioned checkpoint stored under legacy v1 key
  const v1Summary = {
    runs: [{ id: 'OPT-0001', passNumber: 1, params: { fast: 10 }, netProfit: 120, netProfitPct: 1.2, maxDrawdown: 30, maxDrawdownPct: 0.3, profitToDrawdownRatio: 4, profitFactor: 1.8, winRate: 60, sharpeRatio: 1.2, deflatedSharpeRatio: 0.9, recoveryFactor: 4, expectedPayoff: 12, complexScore: 10, criterionScore: 4, totalTrades: 10, winningTrades: 6, bestTradePnl: 40, isOverfitWarning: false, configFingerprint: 'cfg_1' }],
    top10ByProfitToDrawdown: [],
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    totalPlanned: 10,
    totalExecuted: 1,
    profitableCount: 1,
    stoppedEarly: true,
    foundProfitable: true,
    elapsedMs: 12,
    totalConfigurationSpace: 10,
    remainingCombinations: 9,
    checkpoint: {
      testRunId: 'legacy_1',
      strategyId: 'strat_1',
      symbol: 'EURUSD',
      timeframe: 'H1',
      algorithm: 'slow_complete',
      criterion: 'profit_to_drawdown_max',
      configSpaceHash: 'spc_abc123',
      totalConfigurationSpace: 10,
      remainingCombinations: 9,
      testedFingerprints: ['cfg_1'],
      cursorIndex: 1,
      status: 'paused',
      terminationReason: 'Paused',
      updatedAtUtc: '2026-01-01T00:00:00.000Z',
    },
  };
  mem.set(buildLegacyCheckpointStorageKey('user1', 'strat_1'), JSON.stringify(v1Summary));

  const migrated = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(migrated.status, 'migrated');
  assert.equal(migrated.summary?.checkpoint?.checkpointVersion, CHECKPOINT_SCHEMA_VERSION);
  assert.ok(migrated.summary?.checkpoint?.integrityHash);
  assert.equal(mem.get(buildLegacyCheckpointStorageKey('user1', 'strat_1')), undefined);

  // Tamper hash -> corrupt detection
  const v2Raw = JSON.parse(mem.get(buildCheckpointStorageKey('user1', 'strat_1'))!);
  v2Raw.summary.checkpoint.integrityHash = 'ck2_tampered';
  mem.set(buildCheckpointStorageKey('user1', 'strat_1'), JSON.stringify(v2Raw));
  const tampered = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(tampered.status, 'corrupt');

  // Negative cursor fails validateAndMigrateCheckpoint
  const badCursor = validateAndMigrateCheckpoint({
    ...migrated.summary!.checkpoint!,
    cursorIndex: -5,
  });
  assert.equal(badCursor.valid, false);
  assert.equal(badCursor.status, 'corrupt');

  // Future schema version -> incompatible_version
  v2Raw.envelopeVersion = 99;
  mem.set(buildCheckpointStorageKey('user1', 'strat_1'), JSON.stringify(v2Raw));
  const futureEnv = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(futureEnv.status, 'incompatible_version');

  // Malformed JSON -> corrupt
  mem.set(buildCheckpointStorageKey('user1', 'strat_1'), '{not-valid-json');
  const malformed = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(malformed.status, 'corrupt');

  // Save + restore WorkspaceLoopSettingsSnapshot cleanly
  clearLocalOptimisationCheckpoint('user1', 'strat_1', store);
  const settings: WorkspaceLoopSettingsSnapshot = {
    optAlgorithm: 'slow_complete',
    optCriterion: 'profit_to_drawdown_max',
    scaleMode: 'deep',
    runCap: 15,
    minNetProfit: 10,
    minWinningTrades: 2,
    sampleSplitPct: 70,
    genericAxes: [],
    timeframe: 'M15',
  };
  const saved = saveLocalOptimisationCheckpoint('user1', 'strat_1', migrated.summary, store, settings);
  assert.equal(saved.ok, true);
  const loaded = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(loaded.status, 'valid');
  assert.equal(loaded.settings?.timeframe, 'M15');
  assert.equal(loaded.settings?.runCap, 15);
});
