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
import { buildAxisValuesFromConfig, buildGenericAxesConfig } from './genericOptimiser';
import {
  CHECKPOINT_SCHEMA_VERSION,
  DEFAULT_TIME_BUDGET_MS,
  MIN_TIME_BUDGET_MS,
  canResumeCheckpoint,
  computeBigIntCombinationSpace,
  computeConfigSpaceHash,
  createTestRunId,
  decodeMixedRadixCandidate,
  extractBestRunsByCriteria,
  finalizeCheckpoint,
  formatDurationMs,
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
import {
  chunkOptimisationForCloud,
  compactOptimisationForCloud,
  reassembleOptimisationFromCloud,
} from './tickArchive';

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

test('Regression guard: legacy fixed-run caps, runCap inputs, and OptimisationView are retired from UI', () => {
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
    assert.equal(
      content.includes('TESTING_LOOP_SAFETY_CAP'),
      false,
      `${file} must not enforce TESTING_LOOP_SAFETY_CAP`
    );
    assert.equal(
      content.includes('ws-budget'),
      false,
      `${file} must not expose legacy ws-budget run-count input`
    );
  }

  const interactiveWs = fs.readFileSync(
    path.join(srcRoot, 'components', 'InteractiveWorkspaceView.tsx'),
    'utf8'
  );
  assert.equal(
    interactiveWs.includes('DEFAULT_TIME_BUDGET_MS'),
    false,
    'InteractiveWorkspaceView.tsx must not prefill DEFAULT_TIME_BUDGET_MS (user must define period length)'
  );
  assert.equal(
    interactiveWs.includes('Run Testing Loop (${formatDurationMs'),
    false,
    'Primary CTA button must not stamp a hardcoded duration onto Run Testing Loop'
  );
});

test('validateTestingLoopConfiguration validates time budget, bounds, full >60 axis values, and unclamped space', () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const axes = buildGenericAxesConfig(pine, 'standard');

  // Empty enabled axes rejected
  const disabledAxes = axes.map((a) => ({ ...a, enabled: false }));
  const emptyCheck = validateTestingLoopConfiguration(pine, disabledAxes, 'slow_complete', DEFAULT_TIME_BUDGET_MS);
  assert.equal(emptyCheck.valid, false);
  assert.match(emptyCheck.error || '', /empty/i);

  // Disabled single-config mode succeeds even with no swept axes
  const singleCheck = validateTestingLoopConfiguration(pine, disabledAxes, 'disabled', MIN_TIME_BUDGET_MS);
  assert.equal(singleCheck.valid, true);
  assert.equal(singleCheck.totalConfigurationSpace, 1);

  // Time budget < 1 second rejected
  const zeroTimeCheck = validateTestingLoopConfiguration(pine, axes, 'slow_complete', 0);
  assert.equal(zeroTimeCheck.valid, false);
  assert.match(zeroTimeCheck.error || '', /1 second/i);

  const subSecondCheck = validateTestingLoopConfiguration(pine, axes, 'genetic', 500);
  assert.equal(subSecondCheck.valid, false);
  assert.match(subSecondCheck.error || '', /1 second/i);

  // Inverted bounds rejected
  const invertedAxes: GenericAxisConfig[] = axes.map((a, idx) =>
    idx === 0 && a.type !== 'bool' && a.type !== 'string'
      ? { ...a, enabled: true, start: 50, end: 10 }
      : a
  );
  const invertedCheck = validateTestingLoopConfiguration(pine, invertedAxes, 'slow_complete', 60_000);
  assert.equal(invertedCheck.valid, false);
  assert.match(invertedCheck.error || '', /end/i);

  // Step <= 0 rejected
  const zeroStepAxes: GenericAxisConfig[] = axes.map((a, idx) =>
    idx === 0 && a.type !== 'bool' && a.type !== 'string'
      ? { ...a, enabled: true, start: 5, end: 15, step: 0 }
      : a
  );
  const stepCheck = validateTestingLoopConfiguration(pine, zeroStepAxes, 'slow_complete', 60_000);
  assert.equal(stepCheck.valid, false);
  assert.match(stepCheck.error || '', /step > 0/i);

  // Uncompiled strategy rejected
  const brokenStrat = { ...pine, compiledValid: false };
  const brokenCheck = validateTestingLoopConfiguration(brokenStrat, axes, 'genetic', 60_000);
  assert.equal(brokenCheck.valid, false);

  // No 60-step cap on axes and no 10,000,000 clamp on space calculation
  const numericParam = axes.find((a) => a.type === 'int' || a.type === 'float');
  assert.ok(numericParam);
  const largeAxisValues = buildAxisValuesFromConfig({
    ...numericParam,
    enabled: true,
    start: 1,
    step: 1,
    end: 250,
  });
  assert.equal(largeAxisValues.length, 250);

  const deepAxes = buildGenericAxesConfig(pine, 'deep');
  const largeCheck = validateTestingLoopConfiguration(pine, deepAxes, 'genetic', 24 * 60 * 60_000);
  assert.equal(largeCheck.valid, true);
  assert.ok(largeCheck.totalConfigurationSpace > 50_000);
});

test('Time-bounded loop stops cleanly on monotonic deadline (time_expired) and extends cleanly without duplicates', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 2, step: 1, end: 21 } // 20 values
      : idx === 1
        ? { ...a, enabled: true, start: 30, step: 1, end: 59 } // 30 values => 600 combinations
        : { ...a, enabled: false }
  );

  const validation = validateTestingLoopConfiguration(pine, axesCfg, 'slow_complete', 5_000);
  assert.equal(validation.valid, true);
  assert.equal(validation.totalConfigurationSpace, 600);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', validation.axes);
  const runId = createTestRunId('time_test');

  // Deterministic fake clock: advances 1,000 ms each time nowMs() is polled in checkStopSignals / accounting
  let fakeNow = 10_000;
  let calls = 0;
  const fakeClock = () => {
    calls++;
    // Keep t0 stable at 10_000, then advance 600 ms per check so 5,000 ms expires after ~6-8 evaluations
    if (calls > 1) {
      fakeNow += 600;
    }
    return fakeNow;
  };

  const expiredSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 5_000,
    nowMs: fakeClock,
    totalConfigurationSpace: validation.totalConfigurationSpace,
    totalConfigurationSpaceBig: validation.totalConfigurationSpaceBig,
    configSpaceHash: spaceHash,
    testRunId: runId,
  });

  assert.equal(expiredSummary.loopStatus, 'time_expired');
  assert.equal(expiredSummary.spaceExhausted, false);
  assert.equal(expiredSummary.timeBudgetMs, 5_000);
  assert.ok((expiredSummary.elapsedActiveMs ?? 0) >= 5_000);
  assert.ok(expiredSummary.totalExecuted > 0);
  assert.ok(expiredSummary.totalExecuted < 600);
  assert.ok(expiredSummary.checkpoint);
  assert.equal(canResumeCheckpoint(expiredSummary.checkpoint, spaceHash), true);
  assert.match(expiredSummary.terminationReason || '', /time budget expired/i);

  // Extend the expired session by adding +4,000 ms to its elapsedActiveMs
  const priorElapsed = expiredSummary.elapsedActiveMs ?? 5_000;
  let extendClockVal = 50_000;
  let extendCalls = 0;
  const extendedSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: priorElapsed + 4_000,
    nowMs: () => {
      extendCalls++;
      if (extendCalls > 1) {
        extendClockVal += 600;
      }
      return extendClockVal;
    },
    totalConfigurationSpace: validation.totalConfigurationSpace,
    totalConfigurationSpaceBig: validation.totalConfigurationSpaceBig,
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: expiredSummary.checkpoint,
    priorRuns: expiredSummary.runs,
  });

  assert.equal(extendedSummary.loopStatus, 'time_expired');
  assert.ok(extendedSummary.totalExecuted > expiredSummary.totalExecuted);
  assert.ok((extendedSummary.elapsedActiveMs ?? 0) >= priorElapsed + 4_000);
  const fps = new Set(extendedSummary.runs.map((r) => r.configFingerprint));
  assert.equal(fps.size, extendedSummary.runs.length);
});

test('Testing Loop supports cooperative Pause -> Resume preserving elapsedActiveMs and settling as exhausted', async () => {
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

  const validation = validateTestingLoopConfiguration(pine, axesCfg, 'slow_complete', 30_000);
  assert.equal(validation.valid, true);
  assert.equal(validation.totalConfigurationSpace, 12);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', validation.axes);
  const runId = createTestRunId('pause_resume');

  // 1) Pause cleanly after 3 candidates evaluated with deterministic elapsed clock
  let gridChecks = 0;
  let fakeNow1 = 1_000;
  const pausedSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 30_000,
    nowMs: () => {
      fakeNow1 += 250;
      return fakeNow1;
    },
    totalConfigurationSpace: 12,
    configSpaceHash: spaceHash,
    testRunId: runId,
    shouldPause: () => {
      gridChecks++;
      return gridChecks > 3;
    },
  });

  assert.equal(pausedSummary.loopStatus, 'paused');
  assert.equal(pausedSummary.totalExecuted, 3);
  assert.equal(pausedSummary.remainingCombinations, 9);
  assert.ok((pausedSummary.elapsedActiveMs ?? 0) > 0);
  assert.ok(pausedSummary.checkpoint);
  assert.equal(canResumeCheckpoint(pausedSummary.checkpoint, spaceHash), true);
  assert.equal(canResumeCheckpoint(pausedSummary.checkpoint, 'wrong_hash'), false);

  const compacted = compactOptimisationForCloud(pausedSummary);
  assert.ok(compacted.checkpoint);
  assert.equal(compacted.checkpoint?.testedFingerprints.length, 3);

  // 2) Resume within remaining time budget -> exhausts all 12 combinations cleanly
  let fakeNow2 = 5_000;
  const exhaustedSummary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 30_000,
    nowMs: () => {
      fakeNow2 += 100;
      return fakeNow2;
    },
    totalConfigurationSpace: 12,
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: compacted.checkpoint,
    priorRuns: compacted.runs,
  });

  assert.equal(exhaustedSummary.loopStatus, 'exhausted');
  assert.equal(exhaustedSummary.spaceExhausted, true);
  assert.equal(exhaustedSummary.totalExecuted, 12);
  assert.equal(exhaustedSummary.remainingCombinations, 0);
  assert.ok((exhaustedSummary.elapsedActiveMs ?? 0) > (pausedSummary.elapsedActiveMs ?? 0));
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

test('Heuristic algorithms (genetic, monte_carlo) exhaust small finite spaces cleanly without duplicates and reject empty non-synthetic ticks', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const synthDataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(synthDataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, synthDataset);

  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 5, step: 5, end: 10 } // 2 values: 5, 10
      : idx === 1
        ? { ...a, enabled: true, start: 20, step: 5, end: 30 } // 3 values: 20, 25, 30 => 6 combos
        : { ...a, enabled: false }
  );

  for (const alg of ['genetic', 'monte_carlo'] as const) {
    assert.equal(resolveAlgorithmSearchMode(alg), 'heuristic');
    const validation = validateTestingLoopConfiguration(pine, axesCfg, alg, 60_000);
    assert.equal(validation.valid, true);
    assert.equal(validation.totalConfigurationSpace, 6);
    const spaceHash = computeConfigSpaceHash(pine.id, cfg, alg, validation.axes);

    const summary = await runOptimisationSearchAsync(pine, synthDataset, ticks, cfg, {
      axes: validation.axes,
      algorithm: alg,
      criterion: 'profit_to_drawdown_max',
      stopOnProfitable: false,
      minNetProfit: -10_000,
      minWinningTrades: 0,
      timeBudgetMs: 60_000,
      totalConfigurationSpace: validation.totalConfigurationSpace,
      totalConfigurationSpaceBig: validation.totalConfigurationSpaceBig,
      configSpaceHash: spaceHash,
    });

    assert.equal(summary.searchMode, 'heuristic');
    assert.equal(summary.loopStatus, 'exhausted');
    assert.equal(summary.spaceExhausted, true);
    assert.equal(summary.totalExecuted, 6);
    assert.equal(summary.remainingCombinations, 0);
    assert.equal(new Set(summary.runs.map((r) => r.configFingerprint)).size, 6);
  }

  // Genetic Pause -> Resume under time budget without duplicate fingerprints
  const genValidation = validateTestingLoopConfiguration(pine, axesCfg, 'genetic', 60_000);
  const genHash = computeConfigSpaceHash(pine.id, cfg, 'genetic', genValidation.axes);
  let genChecks = 0;
  const pausedGenetic = await runOptimisationSearchAsync(pine, synthDataset, ticks, cfg, {
    axes: genValidation.axes,
    algorithm: 'genetic',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 60_000,
    totalConfigurationSpace: genValidation.totalConfigurationSpace,
    configSpaceHash: genHash,
    shouldPause: () => {
      genChecks++;
      return genChecks > 3;
    },
  });
  assert.equal(pausedGenetic.loopStatus, 'paused');
  assert.equal(pausedGenetic.totalExecuted, 3);

  const resumedGenetic = await runOptimisationSearchAsync(pine, synthDataset, ticks, cfg, {
    axes: genValidation.axes,
    algorithm: 'genetic',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 60_000,
    totalConfigurationSpace: genValidation.totalConfigurationSpace,
    configSpaceHash: genHash,
    testRunId: pausedGenetic.testRunId,
    resumeCheckpoint: pausedGenetic.checkpoint,
    priorRuns: pausedGenetic.runs,
  });

  assert.equal(resumedGenetic.loopStatus, 'exhausted');
  assert.equal(resumedGenetic.runs.length, 6);
  assert.equal(new Set(resumedGenetic.runs.map((r) => r.configFingerprint)).size, 6);

  // Empty non-synthetic ticks must fail honestly
  const nonSynth: DatasetInfo = {
    ...synthDataset,
    isSynthetic: false,
    provenanceType: 'uploaded',
    provider: 'Uploaded CSV: test.csv',
  };
  const failedSummary = await runOptimisationSearchAsync(pine, nonSynth, [] as TickRecord[], cfg, {
    axes: genValidation.axes,
    algorithm: 'slow_complete',
    criterion: 'complex_max',
    stopOnProfitable: false,
    minNetProfit: 0,
    minWinningTrades: 0,
    timeBudgetMs: 60_000,
    totalConfigurationSpace: genValidation.totalConfigurationSpace,
    configSpaceHash: genHash,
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
      exhaustivelyTraversed: true,
    }).status,
    'exhausted'
  );
  assert.equal(
    resolveLoopTerminalStatus({
      testedCount: 4,
      totalConfigurationSpace: 10,
      paused: false,
      cancelled: false,
      failed: false,
      timeExpired: true,
      elapsedActiveMs: 10_000,
      timeBudgetMs: 10_000,
    }).status,
    'time_expired'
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
  assert.equal(formatDurationMs(65_000), '01:05');
  assert.equal(formatDurationMs(3_665_000), '1:01:05');
});

test('Time-bounded search executes >100 evaluations continuously, populates Best Inputs criteria, and chunks >5,200 fingerprints losslessly', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  // 12 * 12 = 144 > 100 valid configurations (no 100-run truncation)
  const axesCfg = buildGenericAxesConfig(pine, 'standard').map((a, idx) =>
    idx === 0
      ? { ...a, enabled: true, start: 2, step: 1, end: 13 }
      : idx === 1
        ? { ...a, enabled: true, start: 20, step: 1, end: 31 }
        : { ...a, enabled: false }
  );

  const validation = validateTestingLoopConfiguration(pine, axesCfg, 'slow_complete', 120_000);
  assert.equal(validation.valid, true);
  assert.equal(validation.totalConfigurationSpace, 144);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', validation.axes);
  const summary = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: validation.axes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 120_000,
    totalConfigurationSpace: 144,
    totalConfigurationSpaceBig: '144',
    configSpaceHash: spaceHash,
  });

  assert.equal(summary.loopStatus, 'exhausted');
  assert.equal(summary.totalExecuted, 144);
  assert.equal(summary.runs.length, 144);
  assert.ok(summary.bestByCriteria);
  assert.ok(summary.bestByCriteria.bestProfitFactor);
  assert.ok(summary.bestByCriteria.bestBalance);
  assert.ok(summary.bestByCriteria.lowestDrawdown);
  assert.ok(summary.bestByCriteria.bestNetProfit);

  const recomputedBest = extractBestRunsByCriteria(summary.runs, cfg.initialCapital);
  assert.equal(
    summary.bestByCriteria.bestProfitFactor?.configFingerprint,
    recomputedBest.bestProfitFactor?.configFingerprint
  );
  assert.equal(
    summary.bestByCriteria.lowestDrawdown?.configFingerprint,
    recomputedBest.lowestDrawdown?.configFingerprint
  );

  // Cloud chunking + reassembly preserves >5,200 fingerprints (>4,000 legacy cap) losslessly
  const manyFingerprints = Array.from({ length: 5_250 }, (_, i) => `fp_${i.toString(36)}`);
  const largeSummary = {
    ...summary,
    checkpoint: finalizeCheckpoint({
      ...summary.checkpoint!,
      testedFingerprints: manyFingerprints,
      totalConfigurationSpace: 10_000,
      totalConfigurationSpaceBig: '10000',
      remainingCombinations: 4_750,
    }),
  };
  const { manifestSummary, chunks, archiveFingerprint } = chunkOptimisationForCloud(largeSummary);
  assert.ok(chunks.length >= 2);
  const reassembled = reassembleOptimisationFromCloud({
    manifestSummary,
    chunks,
    expectedChunkIds: chunks.map((c) => c.chunkId),
    archiveFingerprint,
    archiveComplete: true,
    strict: true,
  });
  assert.equal(reassembled.verified, true);
  assert.equal(reassembled.summary?.runs.length, 144);
  assert.equal(reassembled.summary?.checkpoint?.testedFingerprints.length, 5_250);
});

test('BigInt mixed-radix streaming continues cleanly across the 50,000 threshold without duplicates or skips', async () => {
  const pine = resetStrategyParamsToDefaults(
    PRESET_STRATEGIES.find((s) => s.engine === 'pine') || PRESET_STRATEGIES[1]
  );
  const dataset = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(dataset, '2026-09-01', '2026-09-07');
  const cfg = buildConfig(pine, dataset);

  const numericParams = pine.params.filter((p) => p.type === 'int' || p.type === 'float');
  assert.ok(numericParams.length >= 2);
  const largeAxes = [
    { key: numericParams[0].key, values: Array.from({ length: 10 }, (_, i) => i + 2) },
    { key: numericParams[1].key, values: Array.from({ length: 5600 }, (_, i) => i + 20) },
  ];
  const totalBig = computeBigIntCombinationSpace(largeAxes);
  assert.equal(totalBig, 56_000n);

  const spaceHash = computeConfigSpaceHash(pine.id, cfg, 'slow_complete', largeAxes);
  const runId = createTestRunId('over50k');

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
    fallbackCursorBig: '49997',
    timeBudgetMs: 60_000,
    elapsedActiveMs: 1_200,
    status: 'paused',
    terminationReason: 'Paused near 50k threshold',
    updatedAtUtc: new Date().toISOString(),
  });

  // Pause after evaluating 6 fresh configurations past the 50,000 boundary
  let checks = 0;
  const batchBeyond50k = await runOptimisationSearchAsync(pine, dataset, ticks, cfg, {
    axes: largeAxes,
    algorithm: 'slow_complete',
    criterion: 'profit_to_drawdown_max',
    stopOnProfitable: false,
    minNetProfit: -10_000,
    minWinningTrades: 0,
    timeBudgetMs: 60_000,
    totalConfigurationSpace: 56_000,
    totalConfigurationSpaceBig: '56000',
    configSpaceHash: spaceHash,
    testRunId: runId,
    resumeCheckpoint: seedCheckpoint,
    priorRuns: [],
    shouldPause: () => {
      checks++;
      return checks > 6;
    },
  });

  assert.equal(batchBeyond50k.loopStatus, 'paused');
  assert.equal(batchBeyond50k.totalExecuted, 6);
  assert.equal(batchBeyond50k.checkpoint?.cursorIndex, 50_003);
  assert.equal(batchBeyond50k.checkpoint?.cursorIndexBig, '50003');
  assert.equal(batchBeyond50k.remainingCombinations, 5_997);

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

test('Checkpoint v2 validates integrity hashes, auto-migrates v1 and legacy runCap snapshots, and detects tampering/future versions', () => {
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
    runs: [
      {
        id: 'OPT-0001',
        passNumber: 1,
        params: { fast: 10 },
        netProfit: 120,
        netProfitPct: 1.2,
        maxDrawdown: 30,
        maxDrawdownPct: 0.3,
        profitToDrawdownRatio: 4,
        profitFactor: 1.8,
        winRate: 60,
        sharpeRatio: 1.2,
        deflatedSharpeRatio: 0.9,
        recoveryFactor: 4,
        expectedPayoff: 12,
        complexScore: 10,
        criterionScore: 4,
        totalTrades: 10,
        winningTrades: 6,
        bestTradePnl: 40,
        isOverfitWarning: false,
        configFingerprint: 'cfg_1',
      },
    ],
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

  // Legacy settings containing old `runCap` auto-migrate to `timeBudgetMs`
  v2Raw.summary.checkpoint.integrityHash = migrated.summary!.checkpoint!.integrityHash;
  v2Raw.settings = {
    optAlgorithm: 'slow_complete',
    optCriterion: 'profit_to_drawdown_max',
    scaleMode: 'standard',
    runCap: 150,
    minNetProfit: 0,
    minWinningTrades: 1,
    sampleSplitPct: 70,
    genericAxes: [],
    timeframe: 'H1',
  };
  mem.set(buildCheckpointStorageKey('user1', 'strat_1'), JSON.stringify(v2Raw));
  const migratedSettings = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(migratedSettings.status, 'valid');
  assert.equal(migratedSettings.settings?.timeBudgetMs, DEFAULT_TIME_BUDGET_MS);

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

  // Save + restore WorkspaceLoopSettingsSnapshot cleanly with timeBudgetMs
  clearLocalOptimisationCheckpoint('user1', 'strat_1', store);
  const settings: WorkspaceLoopSettingsSnapshot = {
    optAlgorithm: 'slow_complete',
    optCriterion: 'profit_to_drawdown_max',
    scaleMode: 'deep',
    timeBudgetMs: 1_800_000,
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
  assert.equal(loaded.settings?.timeBudgetMs, 1_800_000);

  // Explicit unset duration (timeBudgetMs: 0) stays 0 instead of reverting to 10m default
  const unsetSaved = saveLocalOptimisationCheckpoint('user1', 'strat_1', null, store, {
    ...settings,
    timeBudgetMs: 0,
  });
  assert.equal(unsetSaved.ok, true);
  const unsetLoaded = loadLocalOptimisationCheckpoint('user1', 'strat_1', store);
  assert.equal(unsetLoaded.status, 'valid');
  assert.equal(unsetLoaded.settings?.timeBudgetMs, 0);
});
