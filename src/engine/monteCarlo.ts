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
  minEquity: number;
  sampledEquity: number[];
} {
  let equity = initialCapital;
  let peak = initialCapital;
  let maxDdPct = 0;
  let minEquity = initialCapital;

  const curve: number[] = new Array(pnls.length + 1);
  curve[0] = initialCapital;

  for (let i = 0; i < pnls.length; i++) {
    equity += pnls[i];
    if (equity < 0) equity = 0;
    if (equity < minEquity) minEquity = equity;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    curve[i + 1] = equity;
  }

  const sampledEquity = sampleIndices.map((idx) => Number(curve[idx].toFixed(2)));
  return {
    netProfit: equity - initialCapital,
    maxDrawdownPct: maxDdPct,
    minEquity,
    sampledEquity,
  };
}

/**
 * Quantitative Monte Carlo Risk & Robustness Simulator (Agent 6 specification).
 * Modes:
 * - 'bootstrap': IID trade resampling with replacement
 * - 'block_bootstrap': Circular fixed-length block bootstrap preserving serial trade clustering
 * - 'stationary_bootstrap': Politis-Romano random geometric block length bootstrap
 * - 'permutation': Fisher-Yates trade sequence shuffling
 * - 'execution_stress': Variable spread/slippage stress + missed/delayed fills
 * - 'parameter_uncertainty': Randomized trade-level edge degradation simulating neighboring parameter sensitivity
 * - 'regime_stress': Overweights losing/volatile trades to stress adverse market regimes
 *
 * Explicitly separates drawdown threshold breach probability from actual account ruin (equity <= 10% capital).
 */
export function runMonteCarloSimulation(
  trades: (Pick<TradeRecord, 'netPnl'> & Partial<Pick<TradeRecord, 'spreadCost' | 'slippageCost'>>)[],
  initialCapital: number,
  options?: Partial<MonteCarloSimulationOptions>
): MonteCarloResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const mode: MonteCarloMode = options?.mode ?? 'bootstrap';
  const iterations = Math.max(50, Math.min(10_000, Math.round(options?.iterations ?? 1000)));
  const drawdownBreachThresholdPct = Math.max(
    1,
    Math.min(95, options?.drawdownBreachThresholdPct ?? 25)
  );
  const stressNoisePct = Math.max(0, Math.min(100, options?.stressNoisePct ?? 25));
  const skipProbabilityPct = Math.max(0, Math.min(35, options?.skipProbabilityPct ?? 6));
  const blockLength = Math.max(2, Math.min(20, Math.round(options?.blockLength ?? 4)));
  const spreadMultiplier = Math.max(1, Math.min(5, options?.spreadMultiplier ?? 1.8));
  const seed = options?.seed ?? 133742;

  const safeInitialCapital =
    Number.isFinite(initialCapital) && initialCapital > 0 ? initialCapital : 0;

  const pnls = trades.map((t) => (Number.isFinite(t.netPnl) ? t.netPnl : 0));
  const extraCosts = trades.map((t) => {
    const sp =
      typeof t.spreadCost === 'number' && Number.isFinite(t.spreadCost)
        ? Math.max(0, t.spreadCost)
        : 0;
    const sl =
      typeof t.slippageCost === 'number' && Number.isFinite(t.slippageCost)
        ? Math.max(0, t.slippageCost)
        : 0;
    return sp * (spreadMultiplier - 1) + sl;
  });
  const n = pnls.length;

  const stepSlots = Math.min(32, Math.max(1, n));
  const sampleIndices: number[] = [];
  for (let s = 0; s <= stepSlots; s++) {
    const idx = n === 0 ? 0 : Math.round((s / stepSlots) * n);
    sampleIndices.push(idx);
  }

  const assumptions = [
    `Mode: ${mode} across ${iterations.toLocaleString()} deterministic seeded paths (seed=${seed}).`,
    `Peak-to-Trough Drawdown Breach tracks max path drawdown >= ${drawdownBreachThresholdPct}%; Capital Depletion (actualRuinProbabilityPct) tracks minimum path equity <= 10% of initial capital ($${(safeInitialCapital * 0.1).toFixed(0)}).`,
  ];
  const limitations = [
    'Monte Carlo simulations evaluate historical trade outcomes under resampled or stressed sequences and are NOT predictions or guarantees of future profitability.',
    'Capital depletion probability is an empirical fixed-lot resampling frequency rather than an analytical closed-form Brownian Risk of Ruin (cannot model dynamic margin calls or lot-sizing shifts).',
    'If the input sample contains fewer than 30 trades or relies on synthetic price paths, tail-risk percentiles carry wide sampling error.',
  ];

  const hasNeighborProfits =
    Array.isArray(options?.neighboringRunProfits) && options.neighboringRunProfits.length >= 3;
  const hasTradeRegimes =
    Array.isArray(options?.tradeRegimes) && options.tradeRegimes.length === n && n > 0;

  if (mode === 'parameter_uncertainty') {
    if (hasNeighborProfits) {
      assumptions.push(
        `Neighbor-Calibrated Edge Perturbation: Dispersion scaled from ${options!.neighboringRunProfits!.length} neighboring optimization runs.`
      );
    } else {
      assumptions.push(
        'Edge-Perturbation Sensitivity (Heuristic — NOT Parameter Re-Backtest): Applies randomized trade-level PnL drag/noise.'
      );
      limitations.push(
        'parameter_uncertainty without neighboringRunProfits perturbs trade PnL rather than re-running indicator/parameter combinations on price bars; run Optimisation sweeps for true parameter sensitivity.'
      );
    }
  }
  if (mode === 'regime_stress') {
    if (hasTradeRegimes) {
      assumptions.push(
        'Causal Regime-Conditioned Stress: Overweights high-volatility/adverse historical entry regimes derived strictly from prior bars.'
      );
    } else {
      limitations.push(
        'Causal tradeRegimes were not provided; regime_stress fell back to overweighting losing-trade clusters rather than bar-level ATR/ADX regimes.'
      );
    }
  }

  if (n === 0 || safeInitialCapital <= 0) {
    if (safeInitialCapital <= 0) {
      limitations.push('Initial capital <= 0 or non-finite; Monte Carlo simulation cannot compute valid account equity paths.');
    }
    return {
      mode,
      iterations,
      tradeCount: safeInitialCapital <= 0 ? n : 0,
      initialCapital: safeInitialCapital,
      drawdownBreachThresholdPct,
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
      lossProbabilityPct: 0,
      drawdownBreachProbabilityPct: 0,
      actualRuinProbabilityPct: 0,
      medianReturnToDdRatio: 0,
      percentileBands: [
        {
          step: 0,
          p5: safeInitialCapital,
          p25: safeInitialCapital,
          p50: safeInitialCapital,
          p75: safeInitialCapital,
          p95: safeInitialCapital,
          baseline: safeInitialCapital,
        },
      ],
      sampledPaths: [[safeInitialCapital]],
      profitHistogram: [],
      drawdownHistogram: [],
      assumptions,
      limitations,
      elapsedMs: 1,
    };
  }

  const baselineStats = computePathStats(pnls, initialCapital, sampleIndices);
  const avgAbsPnl = pnls.reduce((acc, v) => acc + Math.abs(v), 0) / Math.max(1, n);
  const losingIndices = pnls
    .map((v, i) => ({ v, i }))
    .filter((x) => x.v <= 0)
    .map((x) => x.i);

  // Compute empirical neighbor return ratio dispersion if neighboringRunProfits provided
  const neighborRatios: number[] = [];
  if (hasNeighborProfits) {
    const baseNet = Math.abs(baselineStats.netProfit) > 1 ? baselineStats.netProfit : avgAbsPnl * Math.max(1, n);
    for (const np of options!.neighboringRunProfits!) {
      const ratio = Math.max(-2, Math.min(2, np / Math.max(1, Math.abs(baseNet))));
      neighborRatios.push(ratio);
    }
  }

  // Partition trade indices by causal high-vol / adverse regime when tradeRegimes supplied
  const adverseRegimeIndices: number[] = [];
  if (hasTradeRegimes) {
    const regs = options!.tradeRegimes!;
    for (let i = 0; i < n; i++) {
      if (regs[i] === 'ranging_high_vol' || regs[i] === 'trending_high_vol' || pnls[i] < 0) {
        adverseRegimeIndices.push(i);
      }
    }
  }

  const rng = seededPrng(seed + iterations * 31 + n * 17);
  const finalProfits: number[] = new Array(iterations);
  const maxDds: number[] = new Array(iterations);

  const slotColumns: number[][] = Array.from({ length: sampleIndices.length }, () =>
    new Array(iterations)
  );
  const sampledPaths: number[][] = [];
  const maxRenderPaths = 36;
  const pathStride = Math.max(1, Math.floor(iterations / maxRenderPaths));

  let profitableRuns = 0;
  let lossRuns = 0;
  let ddBreachedRuns = 0;
  let actualRuinedRuns = 0;
  const workArr = new Array<number>(n);
  const actualRuinEquityFloor = initialCapital * 0.1;

  for (let iter = 0; iter < iterations; iter++) {
    if (mode === 'permutation') {
      for (let i = 0; i < n; i++) workArr[i] = pnls[i];
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = workArr[i];
        workArr[i] = workArr[j];
        workArr[j] = tmp;
      }
    } else if (mode === 'block_bootstrap') {
      let filled = 0;
      while (filled < n) {
        const start = Math.floor(rng() * n);
        for (let b = 0; b < blockLength && filled < n; b++) {
          workArr[filled++] = pnls[(start + b) % n];
        }
      }
    } else if (mode === 'stationary_bootstrap') {
      // Politis-Romano geometric block restarts with p = 1 / blockLength
      const pRestart = 1 / Math.max(2, blockLength);
      let curIdx = Math.floor(rng() * n);
      for (let i = 0; i < n; i++) {
        workArr[i] = pnls[curIdx];
        if (rng() < pRestart) {
          curIdx = Math.floor(rng() * n);
        } else {
          curIdx = (curIdx + 1) % n;
        }
      }
    } else if (mode === 'execution_stress') {
      const skipProb = skipProbabilityPct / 100;
      const noiseScale = (stressNoisePct / 100) * avgAbsPnl;
      for (let i = 0; i < n; i++) {
        if (rng() < skipProb) {
          workArr[i] = 0;
        } else {
          const pick = Math.floor(rng() * n);
          const base = pnls[pick] - extraCosts[pick] * rng();
          const shock = (rng() * 2 - 1.2) * noiseScale;
          workArr[i] = base + shock;
        }
      }
    } else if (mode === 'parameter_uncertainty') {
      const neighborScale =
        neighborRatios.length > 0
          ? neighborRatios[Math.floor(rng() * neighborRatios.length)]
          : 1 + (rng() - 0.58) * 0.25;
      for (let i = 0; i < n; i++) {
        const pick = Math.floor(rng() * n);
        const val = pnls[pick];
        workArr[i] =
          neighborRatios.length > 0
            ? val * (0.7 + 0.3 * neighborScale) + (rng() - 0.5) * avgAbsPnl * 0.15
            : val * neighborScale + (rng() - 0.52) * avgAbsPnl * 0.22;
      }
    } else if (mode === 'regime_stress') {
      const stressPool = adverseRegimeIndices.length > 0 ? adverseRegimeIndices : losingIndices;
      const stressWeight = adverseRegimeIndices.length > 0 ? 0.55 : 0.35;
      for (let i = 0; i < n; i++) {
        if (stressPool.length > 0 && rng() < stressWeight) {
          const sIdx = stressPool[Math.floor(rng() * stressPool.length)];
          const mult = pnls[sIdx] < 0 ? 1 + rng() * 0.25 : 0.85 + rng() * 0.25;
          workArr[i] = pnls[sIdx] * mult;
        } else {
          workArr[i] = pnls[Math.floor(rng() * n)];
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        workArr[i] = pnls[Math.floor(rng() * n)];
      }
    }

    const stats = computePathStats(workArr, initialCapital, sampleIndices);
    finalProfits[iter] = stats.netProfit;
    maxDds[iter] = stats.maxDrawdownPct;

    if (stats.netProfit > 0) profitableRuns++;
    else if (stats.netProfit < 0) lossRuns++;
    if (stats.maxDrawdownPct >= drawdownBreachThresholdPct) ddBreachedRuns++;
    if (stats.minEquity <= actualRuinEquityFloor) actualRuinedRuns++;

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
  const lossProbabilityPct = (lossRuns / iterations) * 100;
  const drawdownBreachProbabilityPct = (ddBreachedRuns / iterations) * 100;
  const actualRuinProbabilityPct = (actualRuinedRuns / iterations) * 100;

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
    drawdownBreachThresholdPct,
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
    lossProbabilityPct: Number(lossProbabilityPct.toFixed(1)),
    drawdownBreachProbabilityPct: Number(drawdownBreachProbabilityPct.toFixed(1)),
    actualRuinProbabilityPct: Number(actualRuinProbabilityPct.toFixed(1)),
    medianReturnToDdRatio: Number(medianReturnToDdRatio.toFixed(2)),
    percentileBands,
    sampledPaths,
    profitHistogram: buildHistogram(finalProfits, 10, false),
    drawdownHistogram: buildHistogram(maxDds, 8, true),
    assumptions,
    limitations,
    elapsedMs: Math.max(1, Math.round(t1 - t0)),
  };
}
