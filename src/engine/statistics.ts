import {
  AdvancedQuantStats,
  EquityPoint,
  Timeframe,
  TimestampSpacingReport,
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

export function timeframeStepMs(timeframe: Timeframe): number {
  switch (timeframe) {
    case 'M1':
      return 60_000;
    case 'M5':
      return 300_000;
    case 'M15':
      return 900_000;
    case 'M30':
      return 1_800_000;
    case 'H1':
      return 3_600_000;
    case 'H4':
      return 14_400_000;
    case 'D1':
      return 86_400_000;
  }
}

export function computeBarReturnSeries(equityCurve: EquityPoint[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1].equity;
    const curr = equityCurve[i].equity;
    if (Number.isFinite(prev) && prev > 0 && Number.isFinite(curr)) {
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
 * Acklam rational approximation for inverse standard normal CDF Phi^{-1}(p).
 * Relative accuracy ~1.15e-9 across (0, 1).
 */
export function inverseNormalCdf(p: number): number {
  const clamped = Math.min(1 - 1e-12, Math.max(1e-12, p));
  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.38357751867269e2,
    -3.066479806614716e1,
    2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838,
    -2.549732539343734,
    4.374664141464968,
    2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996,
    3.754408661907416,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (clamped < pLow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (clamped <= pHigh) {
    const q = clamped - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - clamped));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

export interface DsrDetailedResult {
  dsr: number;
  varianceUsed: number;
  varianceSource: 'empirical_trials' | 'single_run' | 'fallback_disclosed';
  sr0: number;
}

export function computeDeflatedSharpeRatioDetailed(
  perPeriodReturns: number[],
  trialCount = 1,
  options?: {
    crossTrialSharpeVariance?: number;
    trialSharpes?: number[];
  }
): DsrDetailedResult {
  const T = perPeriodReturns.length;
  const nTrials = Math.max(1, Math.round(trialCount));
  if (T < 5) {
    return {
      dsr: 0,
      varianceUsed: 0,
      varianceSource: nTrials <= 1 ? 'single_run' : 'fallback_disclosed',
      sr0: 0,
    };
  }

  const mean = perPeriodReturns.reduce((a, b) => a + b, 0) / T;
  const variance =
    perPeriodReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (T - 1);
  const std = Math.sqrt(variance);
  if (std <= 1e-12) {
    return {
      dsr: 0,
      varianceUsed: 0,
      varianceSource: nTrials <= 1 ? 'single_run' : 'fallback_disclosed',
      sr0: 0,
    };
  }

  const sr = mean / std;
  const m3 =
    perPeriodReturns.reduce((acc, r) => acc + ((r - mean) / std) ** 3, 0) / T;
  const m4 =
    perPeriodReturns.reduce((acc, r) => acc + ((r - mean) / std) ** 4, 0) / T;

  let sr0 = 0;
  let varianceUsed = 0;
  let varianceSource: DsrDetailedResult['varianceSource'] = 'single_run';

  if (nTrials > 1) {
    if (options?.trialSharpes && options.trialSharpes.length >= 2) {
      const mS =
        options.trialSharpes.reduce((a, b) => a + b, 0) / options.trialSharpes.length;
      const empVar =
        options.trialSharpes.reduce((s, x) => s + (x - mS) ** 2, 0) /
        (options.trialSharpes.length - 1);
      varianceUsed = Math.max(1e-6, empVar);
      varianceSource = 'empirical_trials';
    } else if (
      typeof options?.crossTrialSharpeVariance === 'number' &&
      Number.isFinite(options.crossTrialSharpeVariance) &&
      options.crossTrialSharpeVariance > 0
    ) {
      varianceUsed = Math.max(1e-6, options.crossTrialSharpeVariance);
      varianceSource = 'empirical_trials';
    } else {
      varianceUsed = 0.04;
      varianceSource = 'fallback_disclosed';
    }

    const gamma = 0.5772156649;
    const z1 = inverseNormalCdf(1 - 1 / nTrials);
    const z2 = inverseNormalCdf(1 - 1 / (nTrials * Math.E));
    sr0 = Math.sqrt(varianceUsed) * ((1 - gamma) * z1 + gamma * z2);
  }

  const denomSq = Math.max(1e-9, 1 - m3 * sr + ((m4 - 1) / 4) * sr * sr);
  const zStat = ((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(denomSq);
  return {
    dsr: Number(normalCdf(zStat).toFixed(4)),
    varianceUsed: Number(varianceUsed.toFixed(6)),
    varianceSource,
    sr0: Number(sr0.toFixed(4)),
  };
}

/**
 * Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio (DSR).
 * Adjusts observed non-annualized Sharpe for skewness, kurtosis, sample length,
 * and multiple testing across N strategy trials.
 */
export function computeDeflatedSharpeRatio(
  perPeriodReturns: number[],
  trialCount = 1,
  crossTrialSharpeVariance?: number,
  trialSharpes?: number[]
): number {
  return computeDeflatedSharpeRatioDetailed(perPeriodReturns, trialCount, {
    crossTrialSharpeVariance,
    trialSharpes,
  }).dsr;
}

function calcSimpleSharpe(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    sq += d * d;
  }
  const sd = Math.sqrt(sq / (arr.length - 1));
  return sd > 1e-12 ? m / sd : 0;
}

function generateHalfCombinations(S: number): number[][] {
  const half = S / 2;
  const results: number[][] = [];
  const current: number[] = [];

  const backtrack = (start: number) => {
    if (current.length === half) {
      results.push([...current]);
      return;
    }
    for (let i = start; i <= S - (half - current.length); i++) {
      current.push(i);
      backtrack(i + 1);
      current.pop();
    }
  };
  backtrack(0);
  return results;
}

/**
 * Genuine Combinatorially Symmetric Cross-Validation (CSCV) PBO (Bailey et al. 2017).
 * Partitions aligned trial return series into S even chronological blocks (S=4 -> 6 splits,
 * S=6 -> 20 splits, S=8 -> 70 splits depending on sample length), evaluates every symmetric
 * half-partition C(S, S/2) where S/2 blocks form IS and the complementary S/2 blocks form OOS,
 * and computes the fraction of splits where the IS-best candidate underperforms the OOS median.
 */
export function estimatePboFromTrialCurves(
  trialPeriodReturns: number[][],
  preferredS?: number
): number | null {
  if (trialPeriodReturns.length < 4) return null;
  const len = Math.min(...trialPeriodReturns.map((r) => r.length));
  if (len < 16) return null;

  let S = preferredS && preferredS >= 4 && preferredS % 2 === 0 ? preferredS : 0;
  if (!S) {
    if (len >= 64) S = 8; // C(8,4) = 70 combinatorial partitions
    else if (len >= 24) S = 6; // C(6,3) = 20 combinatorial partitions
    else S = 4; // C(4,2) = 6 combinatorial partitions
  }
  while (S > 4 && Math.floor(len / S) < 4) {
    S -= 2;
  }

  const blockLen = Math.floor(len / S);
  if (blockLen < 4) return null;

  const usableLen = blockLen * S;
  const blocksByTrial: number[][][] = trialPeriodReturns.map((series) => {
    const trimmed = series.slice(0, usableLen);
    const blocks: number[][] = [];
    for (let s = 0; s < S; s++) {
      blocks.push(trimmed.slice(s * blockLen, (s + 1) * blockLen));
    }
    return blocks;
  });

  const isCombos = generateHalfCombinations(S);
  let underperformingCount = 0;

  for (const isIdxList of isCombos) {
    const isSet = new Set(isIdxList);
    const isSharpes: number[] = new Array(trialPeriodReturns.length);
    const oosSharpes: number[] = new Array(trialPeriodReturns.length);

    for (let t = 0; t < trialPeriodReturns.length; t++) {
      const isConcat: number[] = [];
      const oosConcat: number[] = [];
      for (let s = 0; s < S; s++) {
        if (isSet.has(s)) {
          isConcat.push(...blocksByTrial[t][s]);
        } else {
          oosConcat.push(...blocksByTrial[t][s]);
        }
      }
      isSharpes[t] = calcSimpleSharpe(isConcat);
      oosSharpes[t] = calcSimpleSharpe(oosConcat);
    }

    let bestTrialIdx = 0;
    for (let t = 1; t < isSharpes.length; t++) {
      if (isSharpes[t] > isSharpes[bestTrialIdx]) bestTrialIdx = t;
    }

    const chosenOos = oosSharpes[bestTrialIdx];
    const sortedOos = [...oosSharpes].sort((a, b) => a - b);
    const mid = Math.floor(sortedOos.length / 2);
    const medianOos =
      sortedOos.length % 2 === 1
        ? sortedOos[mid]
        : (sortedOos[mid - 1] + sortedOos[mid]) / 2;

    if (chosenOos < medianOos) {
      underperformingCount++;
    }
  }

  return isCombos.length > 0
    ? Number(((underperformingCount / isCombos.length) * 100).toFixed(1))
    : null;
}

export function analyzeTimestampSpacing(
  equityCurve: EquityPoint[],
  timeframe: Timeframe,
  is24x7 = false
): TimestampSpacingReport {
  const expectedStepMs = timeframeStepMs(timeframe);
  const nominalPeriods = periodsPerYearForTimeframe(timeframe, is24x7);
  if (equityCurve.length < 3) {
    return {
      expectedStepMs,
      medianStepMs: expectedStepMs,
      irregularIntervals: 0,
      missingBarIntervals: 0,
      totalGapsMinutes: 0,
      coefficientOfVariation: 0,
      effectivePeriodsPerYear: nominalPeriods,
      isRegular: true,
      note: 'Fewer than 3 equity points; nominal timeframe annualization used.',
    };
  }

  const deltas: number[] = [];
  let irregularIntervals = 0;
  let nonMonotonicOrDuplicateCount = 0;
  let missingBarIntervals = 0;
  let totalGapsMs = 0;

  for (let i = 1; i < equityCurve.length; i++) {
    const dt = equityCurve[i].time - equityCurve[i - 1].time;
    if (Number.isFinite(dt) && dt > 0) {
      deltas.push(dt);
      if (Math.abs(dt - expectedStepMs) > expectedStepMs * 0.1) {
        irregularIntervals++;
      }
      // For 5-day FX/commodities, ignore normal <= 52h weekend closes when flagging unexpected mid-week gaps
      const isWeekendGap = !is24x7 && dt >= 44 * 3600_000 && dt <= 54 * 3600_000;
      if (dt >= expectedStepMs * 1.5 && !isWeekendGap) {
        missingBarIntervals++;
        totalGapsMs += dt - expectedStepMs;
      }
    } else {
      irregularIntervals++;
      nonMonotonicOrDuplicateCount++;
    }
  }

  if (deltas.length === 0) {
    return {
      expectedStepMs,
      medianStepMs: expectedStepMs,
      irregularIntervals,
      missingBarIntervals: 0,
      totalGapsMinutes: 0,
      coefficientOfVariation: 0,
      effectivePeriodsPerYear: nominalPeriods,
      isRegular: false,
      note: 'Zero positive time deltas observed (all intervals duplicate, reversed, or non-finite); nominal timeframe annualization used.',
    };
  }

  const sorted = [...deltas].sort((a, b) => a - b);
  const medianStepMs = sorted[Math.floor(sorted.length / 2)];
  const meanDt = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  const varDt =
    deltas.length > 1
      ? deltas.reduce((acc, d) => acc + (d - meanDt) ** 2, 0) / (deltas.length - 1)
      : 0;
  const cv = meanDt > 0 ? Math.sqrt(varDt) / meanDt : 0;

  const yearMs = (is24x7 ? 365 : 252) * 86_400_000;
  const effectivePeriodsPerYear = Math.max(
    1,
    Math.round(yearMs / Math.max(1000, medianStepMs))
  );
  const isRegular =
    nonMonotonicOrDuplicateCount === 0 &&
    missingBarIntervals === 0 &&
    irregularIntervals <= Math.max(2, deltas.length * 0.05);

  return {
    expectedStepMs,
    medianStepMs,
    irregularIntervals,
    missingBarIntervals,
    totalGapsMinutes: Math.round(totalGapsMs / 60_000),
    coefficientOfVariation: Number(cv.toFixed(3)),
    effectivePeriodsPerYear,
    isRegular,
    note: isRegular
      ? `Timestamps align closely with ${timeframe} (${deltas.length} intervals, CV=${cv.toFixed(2)}).`
      : `Detected ${missingBarIntervals} unexpected bar-spacing gaps, ${nonMonotonicOrDuplicateCount} duplicate/non-monotonic steps (${Math.round(totalGapsMs / 60_000)}m missing, ${irregularIntervals} irregular intervals). Annualized ratios should be interpreted with timestamp irregularity in mind.`,
  };
}

export interface CalmarMetricsResult {
  calmarRatio: number;
  annualizedReturnPct: number;
  yearsObserved: number;
  isCompoundedAnnualized: boolean;
  note: string;
}

/**
 * Computes Calmar Ratio using Compound Annual Growth Rate (CAGR) over observed calendar span.
 * Assumptions & edge-case guards:
 * - Requires >= 2 equity points (>= 5 return periods), positive initialCapital, and maxDdPct > 0 for a defined ratio.
 * - Uses actual monotonic equityCurve timestamps (spanDays / 365.25) when valid; falls back to bar-count / periodsPerYear only when timestamps are missing or non-increasing.
 * - Suppresses exponential CAGR extrapolation on short horizons (< 30 days; returns 0 below 1 day, cumulative % return for 1..30 days) to prevent extreme short-window distortion.
 * - Caps depleted accounts (endingEquity <= 0) at -100% return to avoid fractional powers of negative equity producing NaN.
 */
export function computeCalmarMetrics(
  equityCurve: EquityPoint[],
  initialCapital: number,
  timeframe: Timeframe,
  is24x7 = false,
  maxDdPctOverride?: number
): CalmarMetricsResult {
  const nBars = Math.max(0, equityCurve.length - 1);
  if (equityCurve.length < 2 || nBars < 5 || !Number.isFinite(initialCapital) || initialCapital <= 0) {
    return {
      calmarRatio: 0,
      annualizedReturnPct: 0,
      yearsObserved: 0,
      isCompoundedAnnualized: false,
      note: 'Calmar ratio set to 0: insufficient observations (< 5 return periods) or non-positive initial capital.',
    };
  }

  let maxDdPct =
    typeof maxDdPctOverride === 'number' && Number.isFinite(maxDdPctOverride) && maxDdPctOverride > 0
      ? maxDdPctOverride
      : 0;
  if (maxDdPctOverride === undefined) {
    let peak = initialCapital;
    for (const pt of equityCurve) {
      if (!Number.isFinite(pt.equity)) continue;
      if (pt.equity > peak) peak = pt.equity;
      const ddPct = peak > 0 ? ((peak - pt.equity) / peak) * 100 : 0;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
    }
  }

  const endingEquity = equityCurve[equityCurve.length - 1]?.equity;
  if (!Number.isFinite(endingEquity)) {
    return {
      calmarRatio: 0,
      annualizedReturnPct: 0,
      yearsObserved: 0,
      isCompoundedAnnualized: false,
      note: 'Calmar ratio set to 0: non-finite ending equity.',
    };
  }

  const firstTs = equityCurve[0].time;
  const lastTs = equityCurve[equityCurve.length - 1].time;
  const hasValidTimestampSpan =
    Number.isFinite(firstTs) &&
    Number.isFinite(lastTs) &&
    firstTs > 0 &&
    lastTs > firstTs;
  const periodsPerYear = periodsPerYearForTimeframe(timeframe, is24x7);

  const spanDays = hasValidTimestampSpan
    ? (lastTs - firstTs) / 86_400_000
    : (nBars / periodsPerYear) * 365.25;
  const yearsObserved = spanDays / 365.25;

  if (hasValidTimestampSpan && spanDays < 1) {
    return {
      calmarRatio: 0,
      annualizedReturnPct: 0,
      yearsObserved: Number(yearsObserved.toFixed(6)),
      isCompoundedAnnualized: false,
      note: `Calmar ratio set to 0: observation span (${spanDays.toFixed(2)} days) is below 1 day minimum.`,
    };
  }

  if (endingEquity <= 0) {
    const annualizedReturnPct = -100;
    const calmarRatio = maxDdPct > 0 ? annualizedReturnPct / maxDdPct : 0;
    return {
      calmarRatio,
      annualizedReturnPct,
      yearsObserved: Number(yearsObserved.toFixed(4)),
      isCompoundedAnnualized: false,
      note: 'Ending equity depleted to <= 0; return floored at -100% to avoid invalid fractional-power CAGR.',
    };
  }

  const equityMultiple = endingEquity / initialCapital;
  if (spanDays < 30) {
    const cumulativeReturnPct = (equityMultiple - 1) * 100;
    const calmarRatio = maxDdPct > 0 ? cumulativeReturnPct / maxDdPct : 0;
    return {
      calmarRatio,
      annualizedReturnPct: cumulativeReturnPct,
      yearsObserved: Number(yearsObserved.toFixed(4)),
      isCompoundedAnnualized: false,
      note: `Short observation window (${spanDays.toFixed(1)} days < 30d${hasValidTimestampSpan ? '' : ', bar-count fallback'}): exponential CAGR annualization suppressed; unannualized return (${cumulativeReturnPct.toFixed(2)}%) divided by max DD.`,
    };
  }

  const annualizedReturnPct = (Math.pow(equityMultiple, 1 / yearsObserved) - 1) * 100;
  if (!Number.isFinite(annualizedReturnPct)) {
    return {
      calmarRatio: 0,
      annualizedReturnPct: 0,
      yearsObserved: Number(yearsObserved.toFixed(4)),
      isCompoundedAnnualized: false,
      note: 'Calmar ratio set to 0: compounded CAGR overflowed finite IEEE-754 bounds.',
    };
  }
  const calmarRatio = maxDdPct > 0 ? annualizedReturnPct / maxDdPct : 0;
  return {
    calmarRatio,
    annualizedReturnPct,
    yearsObserved: Number(yearsObserved.toFixed(4)),
    isCompoundedAnnualized: true,
    note: `Compounded CAGR (${annualizedReturnPct.toFixed(2)}%/yr over ${yearsObserved.toFixed(2)} yrs${hasValidTimestampSpan ? '' : ' via bar-count fallback'}) divided by max drawdown (${maxDdPct.toFixed(2)}%).`,
  };
}

export function computeAdvancedQuantStats(
  trades: TradeRecord[],
  equityCurve: EquityPoint[],
  initialCapital: number,
  timeframe: Timeframe,
  is24x7 = false,
  trialCount = 1,
  options?: {
    crossTrialSharpeVariance?: number;
    trialSharpes?: number[];
    pboEstimatePct?: number | null;
  }
): AdvancedQuantStats {
  const barReturns = computeBarReturnSeries(equityCurve);
  const periodsPerYear = periodsPerYearForTimeframe(timeframe, is24x7);
  const timestampSpacing = analyzeTimestampSpacing(equityCurve, timeframe, is24x7);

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

  // Newey-West HAC variance (Bartlett kernel) to account for serial correlation in overlapping equity snapshots
  let hacSe = se;
  if (nBars >= 6) {
    const maxLag = Math.max(1, Math.min(12, Math.floor(4 * Math.pow(nBars / 100, 2 / 9))));
    let gamma0 = 0;
    for (let i = 0; i < nBars; i++) {
      const d = barReturns[i] - meanBar;
      gamma0 += d * d;
    }
    gamma0 /= nBars;
    let lrv = gamma0;
    for (let lag = 1; lag <= maxLag && lag < nBars; lag++) {
      let gammaLag = 0;
      for (let i = lag; i < nBars; i++) {
        gammaLag += (barReturns[i] - meanBar) * (barReturns[i - lag] - meanBar);
      }
      gammaLag /= nBars;
      const weight = 1 - lag / (maxLag + 1);
      lrv += 2 * weight * gammaLag;
    }
    hacSe = Math.sqrt(Math.max(1e-18, lrv) / nBars);
  }
  const hacTStatistic = hacSe > 1e-12 ? meanBar / hacSe : 0;
  const hacPValueApprox = hacSe > 1e-12 ? 2 * (1 - normalCdf(Math.abs(hacTStatistic))) : 1;
  const hacCi95LowerPct = (meanBar - 1.96 * hacSe) * 100;
  const hacCi95UpperPct = (meanBar + 1.96 * hacSe) * 100;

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
  let peak = Number.isFinite(initialCapital) && initialCapital > 0 ? initialCapital : 0;
  let maxDd = 0;
  let maxDdPct = 0;
  let ddSqSum = 0;
  let finiteCount = 0;
  for (const pt of equityCurve) {
    if (!Number.isFinite(pt.equity)) continue;
    finiteCount++;
    if (pt.equity > peak) peak = pt.equity;
    const ddAbs = Math.max(0, peak - pt.equity);
    const ddPct = peak > 0 ? (ddAbs / peak) * 100 : 0;
    if (ddAbs > maxDd) maxDd = ddAbs;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    ddSqSum += ddPct * ddPct;
  }
  const ulcerIndex = finiteCount > 0 ? Math.sqrt(ddSqSum / finiteCount) : 0;

  const netProfit = trades.reduce((s, t) => s + t.netPnl, 0);
  const recoveryFactor = maxDd > 0 ? netProfit / maxDd : netProfit > 0 ? 10 : 0;

  const calmar = computeCalmarMetrics(equityCurve, initialCapital, timeframe, is24x7, maxDdPct);
  const calmarRatio = calmar.calmarRatio;

  // Linear fit R^2 on equity curve for return consistency
  let returnConsistencyR2 = 0;
  const finiteEquityPoints = equityCurve.filter((p) => Number.isFinite(p.equity));
  if (finiteEquityPoints.length >= 3) {
    const m = finiteEquityPoints.length;
    const meanX = (m - 1) / 2;
    const meanY = finiteEquityPoints.reduce((s, p) => s + p.equity, 0) / m;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < m; i++) {
      const dx = i - meanX;
      const dy = finiteEquityPoints[i].equity - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    if (sxx > 0 && syy > 0 && Number.isFinite(sxy) && Number.isFinite(syy)) {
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

  const dsrDetailed = computeDeflatedSharpeRatioDetailed(barReturns, trialCount, options);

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
    hacTStatistic: Number(hacTStatistic.toFixed(3)),
    hacPValueApprox: Number(hacPValueApprox.toFixed(4)),
    hacCi95LowerPct: Number(hacCi95LowerPct.toFixed(5)),
    hacCi95UpperPct: Number(hacCi95UpperPct.toFixed(5)),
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
    deflatedSharpeRatio: dsrDetailed.dsr,
    dsrTrialVarianceUsed: dsrDetailed.varianceUsed,
    dsrTrialVarianceSource: dsrDetailed.varianceSource,
    pboEstimatePct: options?.pboEstimatePct ?? null,
    timestampSpacing,
    sampleSizeAdequacy,
    methodologyNotes: [
      `Sharpe & Sortino computed from ${nBars} ${timeframe} bar equity returns (effective periods/yr=${timestampSpacing.effectivePeriodsPerYear}, nominal=${periodsPerYear}).`,
      `Newey-West HAC t-stat (${hacTStatistic.toFixed(2)}, p=${hacPValueApprox.toFixed(4)}) accounts for serial autocorrelation alongside IID t-stat (${tStatistic.toFixed(2)}).`,
      calmar.note,
      `Bayesian win-rate posterior uses conjugate Beta(1+W, 1+L) prior (${wins}W / ${losses}L).`,
      `Deflated Sharpe Ratio (DSR=${dsrDetailed.dsr.toFixed(3)}) adjusts for skewness (${skewness.toFixed(2)}), excess kurtosis (${excessKurtosis.toFixed(2)}), N=${trialCount} trials, trial variance source=${dsrDetailed.varianceSource} (${dsrDetailed.varianceUsed.toFixed(4)}).`,
    ],
    descriptiveVsValidatedNotes: {
      descriptive: [
        'In-sample Win Rate, Profit Factor, Expectancy, R², and MAE/MFE describe the observed historical sequence only.',
        'Hurst exponent and regime breakdowns describe past volatility/trend regimes and are not forward forecasts.',
      ],
      validated: [
        'Out-of-sample generalization requires chronological Walk-Forward folds + untouched holdout validation and CSCV PBO < 50%.',
        'Multi-trial sweeps must evaluate DSR with empirical cross-trial variance rather than single-run IID t-stats.',
      ],
    },
  };
}
