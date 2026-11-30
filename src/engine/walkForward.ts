import {
  BacktestConfig,
  DatasetInfo,
  OptimisationAxis,
  StrategyDefinition,
  TickRecord,
  WalkForwardFoldResult,
  WalkForwardReport,
} from '../types/quant';
import { runBacktest, runOptimisationSearch } from './backtestEngine';
import { TIMEFRAME_MS } from './marketData';
import { sanitizeParamsToStrategy } from './genericOptimiser';

export interface WalkForwardOptions {
  mode: 'anchored' | 'rolling';
  foldCount?: number;
  holdoutPct?: number;
  maxCombinationsPerFold?: number;
}

/**
 * Genuine chronological Walk-Forward Optimization & Validation.
 * - Splits sorted historical ticks chronologically into training/validation folds + untouched holdout slice.
 * - Selects parameters strictly on each fold's training ticks ONLY (zero future information leakage).
 * - Evaluates selected parameters on the untouched out-of-sample test window.
 */
export function runWalkForwardValidation(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  config: BacktestConfig,
  axes: OptimisationAxis[],
  options?: WalkForwardOptions
): WalkForwardReport {
  const mode = options?.mode ?? 'rolling';
  const foldCount = Math.max(2, Math.min(6, Math.round(options?.foldCount ?? 3)));
  const holdoutPct = Math.max(10, Math.min(30, options?.holdoutPct ?? 15));
  const maxCombos = Math.max(12, Math.min(120, options?.maxCombinationsPerFold ?? 40));

  const sortedTicks = [...ticks].sort((a, b) => a.timestampUtc - b.timestampUtc);
  const total = sortedTicks.length;
  const tfMs = TIMEFRAME_MS[config.timeframe];

  if (total < 120) {
    return {
      mode,
      folds: [],
      holdoutFrom: config.dateFrom,
      holdoutTo: config.dateTo,
      holdoutTrades: 0,
      holdoutNetProfit: 0,
      holdoutSharpe: 0,
      combinedOosTrades: 0,
      combinedOosNetProfit: 0,
      combinedOosSharpe: 0,
      combinedOosMaxDrawdownPct: 0,
      parameterStabilityScore: 0,
      zeroLeakageVerified: true,
      methodologyNote: 'Insufficient tick observations for multi-fold chronological walk-forward split.',
    };
  }

  const holdoutStartIdx = Math.floor(total * (1 - holdoutPct / 100));
  const wfTicks = sortedTicks.slice(0, holdoutStartIdx);
  const holdoutTicks = sortedTicks.slice(holdoutStartIdx);

  // Split wfTicks into (foldCount + 1) chronological segments:
  // Fold k trains on segments [0..k] (anchored) or [k..k] (rolling) and tests on segment [k+1]
  const segCount = foldCount + 1;
  const segLen = Math.floor(wfTicks.length / segCount);

  const folds: WalkForwardFoldResult[] = [];
  let zeroLeakageVerified = true;
  const chosenParamSnapshots: Record<string, unknown>[] = [];
  let combinedOosTrades = 0;
  let combinedOosNetProfit = 0;
  let combinedOosMaxDd = 0;
  const oosSharpes: number[] = [];

  for (let k = 0; k < foldCount; k++) {
    const trainStartIdx = mode === 'anchored' ? 0 : k * segLen;
    const trainEndIdx = (k + 1) * segLen - 1;
    const testStartIdx = (k + 1) * segLen;
    const testEndIdx = k === foldCount - 1 ? wfTicks.length - 1 : (k + 2) * segLen - 1;

    const trainSlice = wfTicks.slice(trainStartIdx, trainEndIdx + 1);
    const testSlice = wfTicks.slice(testStartIdx, testEndIdx + 1);
    if (trainSlice.length < 30 || testSlice.length < 20) continue;

    const maxTrainTs = trainSlice[trainSlice.length - 1].timestampUtc;
    const minTestTs = testSlice[0].timestampUtc;
    if (maxTrainTs >= minTestTs) {
      zeroLeakageVerified = false;
    }

    const trainFrom = new Date(trainSlice[0].timestampUtc).toISOString().slice(0, 10);
    const trainTo = new Date(maxTrainTs).toISOString().slice(0, 10);
    const testFrom = new Date(minTestTs).toISOString().slice(0, 10);
    const testTo = new Date(testSlice[testSlice.length - 1].timestampUtc).toISOString().slice(0, 10);

    const optSummary = runOptimisationSearch(
      strategy,
      dataset,
      trainSlice,
      {
        ...config,
        dateFrom: trainFrom,
        dateTo: trainTo,
      },
      {
        axes,
        algorithm: 'monte_carlo',
        criterion: 'complex_max',
        stopOnProfitable: false,
        minNetProfit: -1_000_000,
        minWinningTrades: 1,
        maxCombinations: maxCombos,
        seed: 9100 + k * 37,
      }
    );

    const bestTrain = optSummary.runs[0];
    const selectedParams = bestTrain
      ? sanitizeParamsToStrategy(strategy, bestTrain.params)
      : sanitizeParamsToStrategy(strategy, config.params);
    chosenParamSnapshots.push(selectedParams);

    const oosRes = runBacktest(strategy, dataset, testSlice, {
      ...config,
      dateFrom: testFrom,
      dateTo: testTo,
      params: selectedParams,
    });

    combinedOosTrades += oosRes.analytics.totalTrades;
    combinedOosNetProfit += oosRes.analytics.netProfit;
    if (oosRes.analytics.maxDrawdownPct > combinedOosMaxDd) {
      combinedOosMaxDd = oosRes.analytics.maxDrawdownPct;
    }
    oosSharpes.push(oosRes.analytics.sharpeRatio);

    folds.push({
      foldIndex: k + 1,
      trainFrom,
      trainTo,
      testFrom,
      testTo,
      trainBars: Math.max(1, Math.round((maxTrainTs - trainSlice[0].timestampUtc) / tfMs)),
      testBars: oosRes.bars.length,
      selectedParams,
      trainNetProfit: Number((bestTrain?.netProfit ?? 0).toFixed(2)),
      trainSharpe: Number((bestTrain?.sharpeRatio ?? 0).toFixed(2)),
      testTrades: oosRes.analytics.totalTrades,
      testNetProfit: Number(oosRes.analytics.netProfit.toFixed(2)),
      testSharpe: Number(oosRes.analytics.sharpeRatio.toFixed(2)),
      testMaxDrawdownPct: Number(oosRes.analytics.maxDrawdownPct.toFixed(2)),
    });
  }

  // Evaluate untouched final holdout period using final fold's selected parameters
  const finalParams =
    folds.length > 0
      ? folds[folds.length - 1].selectedParams
      : sanitizeParamsToStrategy(strategy, config.params);
  const holdoutFrom = new Date(holdoutTicks[0].timestampUtc).toISOString().slice(0, 10);
  const holdoutTo = new Date(holdoutTicks[holdoutTicks.length - 1].timestampUtc)
    .toISOString()
    .slice(0, 10);

  const holdoutRes = runBacktest(strategy, dataset, holdoutTicks, {
    ...config,
    dateFrom: holdoutFrom,
    dateTo: holdoutTo,
    params: finalParams,
  });

  // Parameter stability: fraction of numeric params within +/-35% across adjacent folds
  let stabilityScore = 100;
  if (chosenParamSnapshots.length >= 2) {
    let checks = 0;
    let stable = 0;
    const keys = Object.keys(chosenParamSnapshots[0]);
    for (let i = 1; i < chosenParamSnapshots.length; i++) {
      for (const key of keys) {
        const prev = chosenParamSnapshots[i - 1][key];
        const curr = chosenParamSnapshots[i][key];
        if (typeof prev === 'number' && typeof curr === 'number') {
          checks++;
          const denom = Math.max(1e-6, Math.abs(prev));
          if (Math.abs(curr - prev) / denom <= 0.35) stable++;
        }
      }
    }
    if (checks > 0) stabilityScore = Number(((stable / checks) * 100).toFixed(1));
  }

  const combinedOosSharpe =
    oosSharpes.length > 0
      ? Number((oosSharpes.reduce((a, b) => a + b, 0) / oosSharpes.length).toFixed(2))
      : 0;

  return {
    mode,
    folds,
    holdoutFrom,
    holdoutTo,
    holdoutTrades: holdoutRes.analytics.totalTrades,
    holdoutNetProfit: Number(holdoutRes.analytics.netProfit.toFixed(2)),
    holdoutSharpe: Number(holdoutRes.analytics.sharpeRatio.toFixed(2)),
    combinedOosTrades,
    combinedOosNetProfit: Number(combinedOosNetProfit.toFixed(2)),
    combinedOosSharpe,
    combinedOosMaxDrawdownPct: Number(combinedOosMaxDd.toFixed(2)),
    parameterStabilityScore: stabilityScore,
    zeroLeakageVerified,
    methodologyNote: `${mode === 'anchored' ? 'Anchored' : 'Rolling'} chronological walk-forward across ${folds.length} validation folds plus an untouched ${holdoutPct}% final holdout period. Each fold optimizes strictly on past training ticks (trainMaxTs < testMinTs).`,
  };
}
