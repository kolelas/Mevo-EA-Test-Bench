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
 * - Warms up OOS & Holdout indicators strictly from prior historical ticks (< windowStartTs) while
 *   scoring trades & equity strictly inside [windowStartTs, windowEndTs].
 * - Flags status: 'INSUFFICIENT_DATA' with zeroLeakageVerified: false if < 120 ticks or < 2 folds complete.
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

  const validTicks = ticks.filter(
    (t) =>
      Number.isFinite(t.timestampUtc) &&
      t.timestampUtc > 0 &&
      Number.isFinite(t.bid) &&
      Number.isFinite(t.ask) &&
      t.bid > 0 &&
      t.ask >= t.bid
  );
  const sortedTicks = [...validTicks].sort((a, b) => a.timestampUtc - b.timestampUtc);
  const total = sortedTicks.length;
  const tfMs = TIMEFRAME_MS[config.timeframe];

  const firstSortedTs = sortedTicks[0]?.timestampUtc ?? 0;
  const lastSortedTs = sortedTicks[total - 1]?.timestampUtc ?? 0;

  if (total < 120 || lastSortedTs <= firstSortedTs) {
    const startTs = firstSortedTs || Date.parse(config.dateFrom) || 0;
    const endTs = lastSortedTs || Date.parse(config.dateTo) || 0;
    return {
      status: 'INSUFFICIENT_DATA',
      mode,
      folds: [],
      holdoutFrom: config.dateFrom,
      holdoutTo: config.dateTo,
      holdoutStartTs: startTs,
      holdoutEndTs: endTs,
      holdoutTrades: 0,
      holdoutNetProfit: 0,
      holdoutSharpe: 0,
      combinedOosTrades: 0,
      combinedOosNetProfit: 0,
      combinedOosSharpe: 0,
      combinedOosMaxDrawdownPct: 0,
      parameterStabilityScore: 0,
      zeroLeakageVerified: false,
      methodologyNote:
        lastSortedTs <= firstSortedTs && total >= 120
          ? 'INSUFFICIENT_DATA: Input ticks have zero elapsed timestamp span.'
          : 'INSUFFICIENT_DATA: At least 120 chronological tick observations are required for multi-fold walk-forward validation.',
    };
  }

  const holdoutStartIdx = Math.floor(total * (1 - holdoutPct / 100));
  const rawHoldoutTicks = sortedTicks.slice(holdoutStartIdx);
  const holdoutStartBucket = Math.floor(rawHoldoutTicks[0].timestampUtc / tfMs) * tfMs;
  // Exclude ticks sharing the holdout start bar bucket from walk-forward training/testing slices
  const wfTicks = sortedTicks
    .slice(0, holdoutStartIdx)
    .filter((t) => t.timestampUtc < holdoutStartBucket);
  const holdoutTicks = rawHoldoutTicks;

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

    const rawTrainSlice = wfTicks.slice(trainStartIdx, trainEndIdx + 1);
    const testSlice = wfTicks.slice(testStartIdx, testEndIdx + 1);
    if (rawTrainSlice.length < 30 || testSlice.length < 20) continue;

    const testStartTs = testSlice[0].timestampUtc;
    const testEndTs = testSlice[testSlice.length - 1].timestampUtc;
    const testStartBarBucket = Math.floor(testStartTs / tfMs) * tfMs;
    const testEndBarBucket = Math.floor(testEndTs / tfMs) * tfMs;

    // Enforce bar-bucket separation so training never shares a partial bar with the OOS test window
    const trainSlice = rawTrainSlice.filter((t) => t.timestampUtc < testStartBarBucket);
    if (trainSlice.length < 25) continue;

    const trainStartTs = trainSlice[0].timestampUtc;
    const trainEndTs = trainSlice[trainSlice.length - 1].timestampUtc;
    const trainEndBarBucket = Math.floor(trainEndTs / tfMs) * tfMs;

    if (trainEndTs >= testStartTs || trainEndBarBucket >= testStartBarBucket) {
      zeroLeakageVerified = false;
    }

    const trainFrom = new Date(trainStartTs).toISOString().slice(0, 10);
    const trainTo = new Date(trainEndTs).toISOString().slice(0, 10);
    const testFrom = new Date(testStartTs).toISOString().slice(0, 10);
    const testTo = new Date(testEndTs).toISOString().slice(0, 10);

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

    // Causal indicator warmup strictly from prior historical bar buckets (< testStartBarBucket)
    const warmupLookbackStart = Math.max(0, testStartIdx - Math.min(testStartIdx, 600));
    const priorWarmupTicks = wfTicks.slice(warmupLookbackStart, testStartIdx);
    const warmupTicksClean = priorWarmupTicks.filter((t) => t.timestampUtc < testStartBarBucket);
    const combinedOosFeed = [...warmupTicksClean, ...testSlice];
    const warmupBarBuckets = new Set(
      warmupTicksClean.map((t) => Math.floor(t.timestampUtc / tfMs) * tfMs)
    );

    const oosRes = runBacktest(
      strategy,
      dataset,
      combinedOosFeed,
      {
        ...config,
        dateFrom: testFrom,
        dateTo: testTo,
        params: selectedParams,
      },
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      {
        startTs: testStartBarBucket,
        endTs: testEndBarBucket,
      }
    );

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
      trainStartTs,
      trainEndTs,
      testStartTs,
      testEndTs,
      warmupBarsUsed: warmupBarBuckets.size,
      trainBars: Math.max(1, Math.round((trainEndTs - trainStartTs) / tfMs)),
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

  const holdoutStartTs = holdoutTicks[0].timestampUtc;
  const holdoutEndTs = holdoutTicks[holdoutTicks.length - 1].timestampUtc;
  const holdoutFrom = new Date(holdoutStartTs).toISOString().slice(0, 10);
  const holdoutTo = new Date(holdoutEndTs).toISOString().slice(0, 10);

  const status: WalkForwardReport['status'] =
    folds.length >= 2 ? 'OK' : 'INSUFFICIENT_DATA';

  let holdoutTrades = 0;
  let holdoutNetProfit = 0;
  let holdoutSharpe = 0;

  if (status === 'OK') {
    // Evaluate untouched final holdout period using final fold's selected parameters + causal prior warmup
    const finalParams = folds[folds.length - 1].selectedParams;
    const holdoutEndBucket = Math.floor(holdoutEndTs / tfMs) * tfMs;
    const holdoutWarmupSlice = wfTicks
      .slice(Math.max(0, wfTicks.length - 600))
      .filter((t) => t.timestampUtc < holdoutStartBucket);

    const holdoutRes = runBacktest(
      strategy,
      dataset,
      [...holdoutWarmupSlice, ...holdoutTicks],
      {
        ...config,
        dateFrom: holdoutFrom,
        dateTo: holdoutTo,
        params: finalParams,
      },
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      {
        startTs: holdoutStartBucket,
        endTs: holdoutEndBucket,
      }
    );

    holdoutTrades = holdoutRes.analytics.totalTrades;
    holdoutNetProfit = Number(holdoutRes.analytics.netProfit.toFixed(2));
    holdoutSharpe = Number(holdoutRes.analytics.sharpeRatio.toFixed(2));

    const lastFoldEndBucket = Math.floor(folds[folds.length - 1].testEndTs / tfMs) * tfMs;
    if (
      folds[folds.length - 1].testEndTs >= holdoutStartTs ||
      lastFoldEndBucket >= holdoutStartBucket
    ) {
      zeroLeakageVerified = false;
    }
  } else {
    zeroLeakageVerified = false;
  }

  // Parameter stability: fraction of numeric params within +/-35% across adjacent folds
  let stabilityScore = folds.length >= 2 ? 100 : 0;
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
    status,
    mode,
    folds,
    holdoutFrom,
    holdoutTo,
    holdoutStartTs,
    holdoutEndTs,
    holdoutTrades,
    holdoutNetProfit,
    holdoutSharpe,
    combinedOosTrades,
    combinedOosNetProfit: Number(combinedOosNetProfit.toFixed(2)),
    combinedOosSharpe,
    combinedOosMaxDrawdownPct: Number(combinedOosMaxDd.toFixed(2)),
    parameterStabilityScore: stabilityScore,
    zeroLeakageVerified,
    methodologyNote:
      status === 'INSUFFICIENT_DATA'
        ? `INSUFFICIENT_DATA: Only ${folds.length} valid walk-forward fold(s) formed from ${total} ticks.`
        : `${mode === 'anchored' ? 'Anchored' : 'Rolling'} chronological walk-forward across ${folds.length} validation folds plus an untouched ${holdoutPct}% final holdout period. Each fold optimizes strictly on past bar buckets (trainEndBarBucket < testStartBarBucket) and warms up indicators causally on prior bars before scoring OOS trades.`,
  };
}
