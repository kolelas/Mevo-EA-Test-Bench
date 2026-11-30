import {
  MonteCarloHistogramBin,
  MonteCarloMode,
  MonteCarloPercentilePoint,
  MonteCarloResult,
  MonteCarloSimulationOptions,
  TradeRecord,
} from '../types/quant';

function seededPrng(seed: number): () => number {
  let s = seed >>> 0 || 2463534242;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

function quantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const pos = (sortedAsc.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac;
}

function buildHistogram(values: number[], binCount: number, isPct = false): MonteCarloHistogramBin[] {
  if (values.length === 0) return [];
  let min = values[0];
  let max = values[0];
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = Math.max(isPct ? 0.5 : 10, max - min);
  const binWidth = span / binCount;
  const counts = new Array(binCount).fill(0);

  for (const v of values) {
    const idx = Math.min(binCount - 1, Math.max(0, Math.floor((v - min) / binWidth)));
    counts[idx]++;
  }

  return counts.map((count, i) => {
    const bMin = min + i * binWidth;
    const bMax = bMin + binWidth;
    const mid = (bMin + bMax) / 2;
    const label = isPct
      ? `${mid.toFixed(1)}%`
      : mid >= 0
        ? `+$${Math.round(mid)}`
        : `-$${Math.abs(Math.round(mid))}`;
    return {
      label,
      min: Number(bMin.toFixed(2)),
      max: Number(bMax.toFixed(2)),
      count,
      pct: Number(((count / values.length) * 100).toFixed(1)),
    };
  });
}

function computePathStats(
  pnls: number[],
  initialCapital: number,
  sampleIndices: number[]
): {
  netProfit: number;
  maxDrawdownPct: number;
  sampledEquity: number[];
} {
  let equity = initialCapital;
  let peak = initialCapital;
  let maxDdPct = 0;

  const curve: number[] = new Array(pnls.length + 1);
  curve[0] = initialCapital;

  for (let i = 0; i < pnls.length; i++) {
    equity += pnls[i];
    if (equity < 0) equity = 0;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    curve[i + 1] = equity;
  }

  const sampledEquity = sampleIndices.map((idx) => Number(curve[idx].toFixed(2)));
  return {
    netProfit: equity - initialCapital,
    maxDrawdownPct: maxDdPct,
    sampledEquity,
  };
}

/**
 * Pure TypeScript Monte Carlo Risk & Robustness Simulator.
 * Executes N randomized equity paths across realized trades using:
 * - 'bootstrap': Resampling realized trades with replacement (statistical profit/DD bounds)
 * - 'permutation': Fisher-Yates trade sequence shuffling (path-dependent drawdown risk)
 * - 'execution_stress': Bootstrap + random slippage/spread shock + missed-fill skips
 */
export function runMonteCarloSimulation(
  trades: Pick<TradeRecord, 'netPnl'>[],
  initialCapital: number,
  options?: Partial<MonteCarloSimulationOptions>
): MonteCarloResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const mode: MonteCarloMode = options?.mode ?? 'bootstrap';
  const iterations = Math.max(50, Math.min(10_000, Math.round(options?.iterations ?? 1000)));
  const ruinThresholdPct = Math.max(1, Math.min(95, options?.ruinThresholdPct ?? 25));
  const stressNoisePct = Math.max(0, Math.min(100, options?.stressNoisePct ?? 25));
  const skipProbabilityPct = Math.max(0, Math.min(35, options?.skipProbabilityPct ?? 6));
  const seed = options?.seed ?? 133742;

  const pnls = trades.map((t) => (Number.isFinite(t.netPnl) ? t.netPnl : 0));
  const n = pnls.length;

  // Sample up to 32 points along the trade timeline so fan charts remain crisp & fast
  const stepSlots = Math.min(32, Math.max(2, n));
  const sampleIndices: number[] = [];
  for (let s = 0; s <= stepSlots; s++) {
    const idx = n === 0 ? 0 : Math.round((s / stepSlots) * n);
    sampleIndices.push(idx);
  }

  if (n === 0) {
    return {
      mode,
      iterations,
      tradeCount: 0,
      initialCapital,
      ruinThresholdPct,
      baselineNetProfit: 0,
      baselineMaxDrawdownPct: 0,
      meanNetProfit: 0,
      medianNetProfit: 0,
      p5NetProfit: 0,
      p95NetProfit: 0,
      minNetProfit: 0,
      maxNetProfit: 0,
      medianMaxDrawdownPct: 0,
      p95MaxDrawdownPct: 0,
      p99MaxDrawdownPct: 0,
      worstMaxDrawdownPct: 0,
      profitProbabilityPct: 0,
      riskOfRuinPct: 0,
      medianReturnToDdRatio: 0,
      percentileBands: [
        {
          step: 0,
          p5: initialCapital,
          p25: initialCapital,
          p50: initialCapital,
          p75: initialCapital,
          p95: initialCapital,
          baseline: initialCapital,
        },
      ],
      sampledPaths: [[initialCapital]],
      profitHistogram: [],
      drawdownHistogram: [],
      elapsedMs: 1,
    };
  }

  const baselineStats = computePathStats(pnls, initialCapital, sampleIndices);
  const avgAbsPnl =
    pnls.reduce((acc, v) => acc + Math.abs(v), 0) / Math.max(1, pnls.length);

  const rng = seededPrng(seed + iterations * 31 + n * 17);
  const finalProfits: number[] = new Array(iterations);
  const maxDds: number[] = new Array(iterations);

  // Matrix for per-step percentile calculation [slotIdx][iterIdx]
  const slotColumns: number[][] = Array.from({ length: sampleIndices.length }, () =>
    new Array(iterations)
  );
  const sampledPaths: number[][] = [];
  const maxRenderPaths = 36;
  const pathStride = Math.max(1, Math.floor(iterations / maxRenderPaths));

  let profitableRuns = 0;
  let ruinedRuns = 0;
  const workArr = new Array<number>(n);

  for (let iter = 0; iter < iterations; iter++) {
    if (mode === 'permutation') {
      for (let i = 0; i < n; i++) workArr[i] = pnls[i];
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = workArr[i];
        workArr[i] = workArr[j];
        workArr[j] = tmp;
      }
    } else if (mode === 'execution_stress') {
      const skipProb = skipProbabilityPct / 100;
      const noiseScale = (stressNoisePct / 100) * avgAbsPnl;
      for (let i = 0; i < n; i++) {
        if (rng() < skipProb) {
          workArr[i] = 0;
        } else {
          const base = pnls[Math.floor(rng() * n)];
          // Slightly adverse skew on execution stress (spread widening + slippage)
          const shock = (rng() * 2 - 1.15) * noiseScale;
          workArr[i] = base + shock;
        }
      }
    } else {
      // Standard bootstrap resampling with replacement
      for (let i = 0; i < n; i++) {
        workArr[i] = pnls[Math.floor(rng() * n)];
      }
    }

    const stats = computePathStats(workArr, initialCapital, sampleIndices);
    finalProfits[iter] = stats.netProfit;
    maxDds[iter] = stats.maxDrawdownPct;

    if (stats.netProfit > 0) profitableRuns++;
    if (stats.maxDrawdownPct >= ruinThresholdPct) ruinedRuns++;

    for (let s = 0; s < sampleIndices.length; s++) {
      slotColumns[s][iter] = stats.sampledEquity[s];
    }

    if (sampledPaths.length < maxRenderPaths && iter % pathStride === 0) {
      sampledPaths.push(stats.sampledEquity);
    }
  }

  const sortedProfits = [...finalProfits].sort((a, b) => a - b);
  const sortedDds = [...maxDds].sort((a, b) => a - b);

  const sumProfits = finalProfits.reduce((acc, v) => acc + v, 0);
  const meanNetProfit = sumProfits / iterations;
  const medianNetProfit = quantile(sortedProfits, 0.5);
  const p5NetProfit = quantile(sortedProfits, 0.05);
  const p95NetProfit = quantile(sortedProfits, 0.95);
  const minNetProfit = sortedProfits[0];
  const maxNetProfit = sortedProfits[sortedProfits.length - 1];

  const medianMaxDrawdownPct = quantile(sortedDds, 0.5);
  const p95MaxDrawdownPct = quantile(sortedDds, 0.95);
  const p99MaxDrawdownPct = quantile(sortedDds, 0.99);
  const worstMaxDrawdownPct = sortedDds[sortedDds.length - 1];

  const profitProbabilityPct = (profitableRuns / iterations) * 100;
  const riskOfRuinPct = (ruinedRuns / iterations) * 100;

  const medianDdUsd = (medianMaxDrawdownPct / 100) * initialCapital;
  const medianReturnToDdRatio =
    medianDdUsd > 0 ? medianNetProfit / medianDdUsd : medianNetProfit > 0 ? 10 : 0;

  const percentileBands: MonteCarloPercentilePoint[] = sampleIndices.map((step, s) => {
    const sortedCol = slotColumns[s].sort((a, b) => a - b);
    return {
      step,
      p5: Number(quantile(sortedCol, 0.05).toFixed(2)),
      p25: Number(quantile(sortedCol, 0.25).toFixed(2)),
      p50: Number(quantile(sortedCol, 0.5).toFixed(2)),
      p75: Number(quantile(sortedCol, 0.75).toFixed(2)),
      p95: Number(quantile(sortedCol, 0.95).toFixed(2)),
      baseline: baselineStats.sampledEquity[s],
    };
  });

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    mode,
    iterations,
    tradeCount: n,
    initialCapital,
    ruinThresholdPct,
    baselineNetProfit: Number(baselineStats.netProfit.toFixed(2)),
    baselineMaxDrawdownPct: Number(baselineStats.maxDrawdownPct.toFixed(2)),
    meanNetProfit: Number(meanNetProfit.toFixed(2)),
    medianNetProfit: Number(medianNetProfit.toFixed(2)),
    p5NetProfit: Number(p5NetProfit.toFixed(2)),
    p95NetProfit: Number(p95NetProfit.toFixed(2)),
    minNetProfit: Number(minNetProfit.toFixed(2)),
    maxNetProfit: Number(maxNetProfit.toFixed(2)),
    medianMaxDrawdownPct: Number(medianMaxDrawdownPct.toFixed(2)),
    p95MaxDrawdownPct: Number(p95MaxDrawdownPct.toFixed(2)),
    p99MaxDrawdownPct: Number(p99MaxDrawdownPct.toFixed(2)),
    worstMaxDrawdownPct: Number(worstMaxDrawdownPct.toFixed(2)),
    profitProbabilityPct: Number(profitProbabilityPct.toFixed(1)),
    riskOfRuinPct: Number(riskOfRuinPct.toFixed(1)),
    medianReturnToDdRatio: Number(medianReturnToDdRatio.toFixed(2)),
    percentileBands,
    sampledPaths,
    profitHistogram: buildHistogram(finalProfits, 10, false),
    drawdownHistogram: buildHistogram(maxDds, 8, true),
    elapsedMs: Math.max(1, Math.round(t1 - t0)),
  };
}
