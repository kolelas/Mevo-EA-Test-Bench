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
  TESTING_LOOP_SAFETY_CAP,
  canResumeCheckpoint,
  computeConfigSpaceHash,
  createTestRunId,
  resolveLoopTerminalStatus,
  validateTestingLoopConfiguration,
} from './testingLoop';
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
