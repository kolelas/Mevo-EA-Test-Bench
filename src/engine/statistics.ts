import {
  AdvancedQuantStats,
  EquityPoint,
  Timeframe,
  TradeRecord,
} from '../types/quant';

export function periodsPerYearForTimeframe(timeframe: Timeframe, is24x7 = false): number {
  const tradingDays = is24x7 ? 365 : 252;
  switch (timeframe) {
    case 'D1':
      return tradingDays;
    case 'H4':
      return tradingDays * 6;
    case 'H1':
      return tradingDays * 24;
    case 'M30':
      return tradingDays * 48;
    case 'M15':
      return tradingDays * 96;
    case 'M5':
      return tradingDays * 288;
    case 'M1':
      return tradingDays * 1440;
  }
}

export function computeBarReturnSeries(equityCurve: EquityPoint[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    const curr = equityCurve[i].equity;
    if (prev > 0 && Number.isFinite(curr)) {
      returns.push((curr - prev) / prev);
    }
  }
  return returns;
}

export function normalCdf(x: number): number {
  // Abramowitz and Stegun 7.1.26 rational approximation (error < 1.5e-7)
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/**
 * Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio (DSR).
 * Adjusts observed non-annualized Sharpe for skewness, kurtosis, sample length,
 * and multiple testing across N independent strategy trials.
 */
export function computeDeflatedSharpeRatio(
  perPeriodReturns: number[],
  trialCount = 1,
  crossTrialSharpeVariance = 0.04
): number {
  const T = perPeriodReturns.length;
  if (T < 5) return 0;

  const mean = perPeriodReturns.reduce((a, b) => a + b, 0) / T;
  const variance =
    perPeriodReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (T - 1);
  const std = Math.sqrt(variance);
  if (std <= 1e-12) return 0;

  const sr = mean / std;
  const m3 =
    perPeriodReturns.reduce((acc, r) => acc + ((r - mean) / std) ** 3, 0) / T;
  const m4 =
    perPeriodReturns.reduce((acc, r) => acc + ((r - mean) / std) ** 4, 0) / T;

  // Expected maximum Sharpe under null hypothesis across N trials
  const nTrials = Math.max(1, trialCount);
  let sr0 = 0;
  if (nTrials > 1) {
    const gamma = 0.5772156649;
    const invNorm1 = Math.sqrt(2 * Math.log(nTrials)) - (Math.log(Math.log(nTrials)) + Math.log(4 * Math.PI)) / (2 * Math.sqrt(2 * Math.log(nTrials)));
    const z1 = Number.isFinite(invNorm1) && invNorm1 > 0 ? invNorm1 : 1.5;
    const z2 = Number.isFinite(invNorm1) ? z1 * 0.85 : 1.2;
    sr0 =
      Math.sqrt(Math.max(1e-6, crossTrialSharpeVariance)) *
      ((1 - gamma) * z1 + gamma * z2);
  }

  const denomSq = Math.max(1e-9, 1 - m3 * sr + ((m4 - 1) / 4) * sr * sr);
  const zStat = ((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(denomSq);
  return Number(normalCdf(zStat).toFixed(4));
}

/**
 * Estimates Probability of Backtest Overfitting (PBO) using Combinatorially
 * Symmetric Cross-Validation (CSCV) logic across split segments of multiple trial returns.
 */
export function estimatePboFromTrialCurves(trialPeriodReturns: number[][]): number | null {
  if (trialPeriodReturns.length < 4) return null;
  const len = Math.min(...trialPeriodReturns.map((r) => r.length));
  if (len < 16) return null;

  const half = Math.floor(len / 2);
  const isSharpes: number[] = [];
  const oosSharpes: number[] = [];

  const calcSimpleSr = (arr: number[]) => {
    if (arr.length < 2) return 0;
    const m = arr.reduce((a, b) => a + b, 0) / arr.length;
    const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
    const sd = Math.sqrt(v);
    return sd > 1e-12 ? m / sd : 0;
  };

  for (const r of trialPeriodReturns) {
    isSharpes.push(calcSimpleSr(r.slice(0, half)));
    oosSharpes.push(calcSimpleSr(r.slice(half, len)));
  }

  // Also test reversed fold symmetry (2nd half IS -> 1st half OOS)
  let underperformingTopIs = 0;
  let checks = 0;

  const evalSplit = (trainScores: number[], testScores: number[]) => {
    let bestIdx = 0;
    for (let i = 1; i < trainScores.length; i++) {
      if (trainScores[i] > trainScores[bestIdx]) bestIdx = i;
    }
    const chosenTest = testScores[bestIdx];
    const sortedTest = [...testScores].sort((a, b) => a - b);
    const medianTest = sortedTest[Math.floor(sortedTest.length / 2)];
    if (chosenTest < medianTest) underperformingTopIs++;
    checks++;
  };

  evalSplit(isSharpes, oosSharpes);
  evalSplit(oosSharpes, isSharpes);

  return checks > 0 ? Number(((underperformingTopIs / checks) * 100).toFixed(1)) : null;
}

export function computeAdvancedQuantStats(
  trades: TradeRecord[],
  equityCurve: EquityPoint[],
  initialCapital: number,
  timeframe: Timeframe,
  is24x7 = false,
  trialCount = 1
): AdvancedQuantStats {
  const barReturns = computeBarReturnSeries(equityCurve);
  const periodsPerYear = periodsPerYearForTimeframe(timeframe, is24x7);

  const nBars = barReturns.length;
  const meanBar = nBars > 0 ? barReturns.reduce((a, b) => a + b, 0) / nBars : 0;
  const sortedBar = [...barReturns].sort((a, b) => a - b);
  const medianBar =
    nBars === 0
      ? 0
      : nBars % 2 === 1
        ? sortedBar[(nBars - 1) / 2]
        : (sortedBar[nBars / 2 - 1] + sortedBar[nBars / 2]) / 2;

  const varianceBar =
    nBars > 1
      ? barReturns.reduce((acc, r) => acc + (r - meanBar) ** 2, 0) / (nBars - 1)
      : 0;
  const stdDevBar = Math.sqrt(varianceBar);

  let skewness = 0;
  let excessKurtosis = 0;
  if (nBars >= 4 && stdDevBar > 1e-12) {
    const m3 = barReturns.reduce((acc, r) => acc + ((r - meanBar) / stdDevBar) ** 3, 0) / nBars;
    const m4 = barReturns.reduce((acc, r) => acc + ((r - meanBar) / stdDevBar) ** 4, 0) / nBars;
    skewness = m3;
    excessKurtosis = m4 - 3;
  }

  const se = nBars > 1 ? stdDevBar / Math.sqrt(nBars) : 0;
  const ci95Lower = (meanBar - 1.96 * se) * 100;
  const ci95Upper = (meanBar + 1.96 * se) * 100;
  const tStatistic = se > 1e-12 ? meanBar / se : 0;
  const pValueApprox = se > 1e-12 ? 2 * (1 - normalCdf(Math.abs(tStatistic))) : 1;

  const sharpeBarAnnualized =
    stdDevBar > 1e-12 ? (meanBar / stdDevBar) * Math.sqrt(periodsPerYear) : 0;

  const downsideSq = barReturns.reduce((acc, r) => acc + (r < 0 ? r * r : 0), 0);
  const downDevBar = nBars > 1 ? Math.sqrt(downsideSq / (nBars - 1)) : 0;
  const sortinoBarAnnualized =
    downDevBar > 1e-12
      ? (meanBar / downDevBar) * Math.sqrt(periodsPerYear)
      : meanBar > 0
        ? 5.0
        : 0;

  // Drawdown / Ulcer Index / Calmar / Recovery Factor
  let peak = initialCapital;
  let maxDd = 0;
  let maxDdPct = 0;
  let ddSqSum = 0;
  for (const pt of equityCurve) {
    if (pt.equity > peak) peak = pt.equity;
    const ddAbs = Math.max(0, peak - pt.equity);
    const ddPct = peak > 0 ? (ddAbs / peak) * 100 : 0;
    if (ddAbs > maxDd) maxDd = ddAbs;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    ddSqSum += ddPct * ddPct;
  }
  const ulcerIndex = equityCurve.length > 0 ? Math.sqrt(ddSqSum / equityCurve.length) : 0;

  const netProfit = trades.reduce((s, t) => s + t.netPnl, 0);
  const recoveryFactor = maxDd > 0 ? netProfit / maxDd : netProfit > 0 ? 10 : 0;

  // Annualized return for Calmar
  const totalReturnRatio = initialCapital > 0 ? netProfit / initialCapital : 0;
  const yearsObserved = Math.max(1 / 365, nBars / periodsPerYear);
  const annualizedReturnPct = (totalReturnRatio / yearsObserved) * 100;
  const calmarRatio = maxDdPct > 0 ? annualizedReturnPct / maxDdPct : 0;

  // Linear fit R^2 on equity curve for return consistency
  let returnConsistencyR2 = 0;
  if (equityCurve.length >= 3) {
    const m = equityCurve.length;
    const meanX = (m - 1) / 2;
    const meanY = equityCurve.reduce((s, p) => s + p.equity, 0) / m;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < m; i++) {
      const dx = i - meanX;
      const dy = equityCurve[i].equity - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    if (sxx > 0 && syy > 0) {
      returnConsistencyR2 = Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy)));
    }
  }

  // Trade-level lag-1 autocorrelation
  let tradeAutocorrelationLag1 = 0;
  if (trades.length >= 4) {
    const pnls = trades.map((t) => t.netPnl);
    const mP = pnls.reduce((a, b) => a + b, 0) / pnls.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < pnls.length; i++) {
      den += (pnls[i] - mP) ** 2;
      if (i > 0) num += (pnls[i] - mP) * (pnls[i - 1] - mP);
    }
    tradeAutocorrelationLag1 = den > 1e-12 ? num / den : 0;
  }

  // Outlier sensitivity: remove top 5% winning trades (min 1 if trades >= 5)
  const sortedByPnlDesc = [...trades].sort((a, b) => b.netPnl - a.netPnl);
  const dropCount = trades.length >= 5 ? Math.max(1, Math.floor(trades.length * 0.05)) : 0;
  const remainingTrades = sortedByPnlDesc.slice(dropCount);
  const outlierRemovedNetProfit = remainingTrades.reduce((s, t) => s + t.netPnl, 0);
  const remGp = remainingTrades.filter((t) => t.netPnl > 0).reduce((s, t) => s + t.netPnl, 0);
  const remGl = Math.abs(
    remainingTrades.filter((t) => t.netPnl < 0).reduce((s, t) => s + t.netPnl, 0)
  );
  const outlierRemovedProfitFactor = remGl > 0 ? remGp / remGl : remGp > 0 ? 99.99 : 0;

  // MAE / MFE aggregation
  const maes = trades.map((t) => t.maeUsd ?? 0);
  const mfes = trades.map((t) => t.mfeUsd ?? 0);
  const avgMaeUsd = maes.length > 0 ? maes.reduce((a, b) => a + b, 0) / maes.length : 0;
  const avgMfeUsd = mfes.length > 0 ? mfes.reduce((a, b) => a + b, 0) / mfes.length : 0;
  const maxMaeUsd = maes.length > 0 ? Math.max(...maes) : 0;
  const maxMfeUsd = mfes.length > 0 ? Math.max(...mfes) : 0;

  // Bayesian Beta(1 + wins, 1 + losses) posterior win-rate credible interval
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const losses = trades.length - wins;
  const alpha = 1 + wins;
  const beta = 1 + losses;
  const postMean = alpha / (alpha + beta);
  const postStd = Math.sqrt((alpha * beta) / (((alpha + beta) ** 2) * (alpha + beta + 1)));
  const bayesianWinRateMeanPct = Number((postMean * 100).toFixed(2));
  const bayesianWinRateCi95: [number, number] = [
    Number((Math.max(0, postMean - 1.96 * postStd) * 100).toFixed(1)),
    Number((Math.min(1, postMean + 1.96 * postStd) * 100).toFixed(1)),
  ];

  const deflatedSharpeRatio = computeDeflatedSharpeRatio(barReturns, trialCount);

  const sampleSizeAdequacy: AdvancedQuantStats['sampleSizeAdequacy'] =
    trades.length < 30 ? 'insufficient' : trades.length < 100 ? 'marginal' : 'adequate';

  return {
    barReturnMeanPct: Number((meanBar * 100).toFixed(5)),
    barReturnMedianPct: Number((medianBar * 100).toFixed(5)),
    barReturnStdDevPct: Number((stdDevBar * 100).toFixed(5)),
    barReturnVariance: Number(varianceBar.toExponential(4)),
    skewness: Number(skewness.toFixed(3)),
    excessKurtosis: Number(excessKurtosis.toFixed(3)),
    ci95MeanLowerPct: Number(ci95Lower.toFixed(5)),
    ci95MeanUpperPct: Number(ci95Upper.toFixed(5)),
    tStatistic: Number(tStatistic.toFixed(3)),
    pValueApprox: Number(pValueApprox.toFixed(4)),
    sharpeBarAnnualized: Number(sharpeBarAnnualized.toFixed(3)),
    sortinoBarAnnualized: Number(sortinoBarAnnualized.toFixed(3)),
    calmarRatio: Number(calmarRatio.toFixed(3)),
    recoveryFactor: Number(recoveryFactor.toFixed(3)),
    ulcerIndex: Number(ulcerIndex.toFixed(3)),
    returnConsistencyR2: Number(returnConsistencyR2.toFixed(4)),
    tradeAutocorrelationLag1: Number(tradeAutocorrelationLag1.toFixed(3)),
    outlierRemovedNetProfit: Number(outlierRemovedNetProfit.toFixed(2)),
    outlierRemovedProfitFactor: Number(outlierRemovedProfitFactor.toFixed(2)),
    avgMaeUsd: Number(avgMaeUsd.toFixed(2)),
    avgMfeUsd: Number(avgMfeUsd.toFixed(2)),
    maxMaeUsd: Number(maxMaeUsd.toFixed(2)),
    maxMfeUsd: Number(maxMfeUsd.toFixed(2)),
    bayesianWinRateMeanPct,
    bayesianWinRateCi95,
    deflatedSharpeRatio,
    pboEstimatePct: null,
    sampleSizeAdequacy,
    methodologyNotes: [
      `Sharpe & Sortino computed from ${nBars} equally spaced ${timeframe} bar equity returns and annualized by sqrt(${periodsPerYear}). Trade-level 252x scaling is disabled.`,
      `Bayesian win-rate posterior uses conjugate Beta(1+W, 1+L) prior (${wins}W / ${losses}L).`,
      `Deflated Sharpe Ratio (DSR) adjusts for skewness (${skewness.toFixed(2)}), excess kurtosis (${excessKurtosis.toFixed(2)}), and N=${trialCount} selection trials.`,
    ],
  };
}
