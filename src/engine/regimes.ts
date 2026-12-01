import {
  Bar,
  MarketRegimeAnalysis,
  MarketRegimeLabel,
  RegimeBreakdownRow,
  TradeRecord,
} from '../types/quant';
import { calcATR } from './indicators';

const REGIME_LABELS: Record<MarketRegimeLabel, string> = {
  trending_low_vol: 'Trending · Low Volatility',
  trending_high_vol: 'Trending · High Volatility',
  ranging_low_vol: 'Mean-Reverting / Ranging · Low Vol',
  ranging_high_vol: 'Choppy / High Volatility Range',
};

/**
 * Computes simplified variance-ratio Hurst exponent estimate:
 * H > 0.55 indicates persistence/trending; H < 0.45 indicates mean-reversion.
 */
export function estimateHurstExponent(closes: number[]): number {
  if (closes.length < 32) return 0.5;
  const logRets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      logRets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (logRets.length < 20) return 0.5;

  const lags = [2, 4, 8, 16];
  const logLags: number[] = [];
  const logVars: number[] = [];

  for (const lag of lags) {
    if (lag >= logRets.length / 2) continue;
    const agg: number[] = [];
    for (let i = 0; i + lag <= logRets.length; i += lag) {
      let s = 0;
      for (let k = 0; k < lag; k++) s += logRets[i + k];
      agg.push(s);
    }
    if (agg.length < 3) continue;
    const mean = agg.reduce((a, b) => a + b, 0) / agg.length;
    const v = agg.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (agg.length - 1);
    if (v > 1e-18) {
      logLags.push(Math.log(lag));
      logVars.push(Math.log(v));
    }
  }

  if (logLags.length < 2) return 0.5;
  const mx = logLags.reduce((a, b) => a + b, 0) / logLags.length;
  const my = logVars.reduce((a, b) => a + b, 0) / logVars.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < logLags.length; i++) {
    num += (logLags[i] - mx) * (logVars[i] - my);
    den += (logLags[i] - mx) ** 2;
  }
  const slope = den > 0 ? num / den : 1;
  // Var(sum over lag) ~ lag^(2H) => slope = 2H
  return Number(Math.max(0.1, Math.min(0.95, slope / 2)).toFixed(3));
}

function calcAdxSeries(bars: Bar[], period = 14): number[] {
  const n = bars.length;
  const adx = new Array<number>(n).fill(20);
  if (n < period * 2) return adx;

  const plusDm: number[] = new Array(n).fill(0);
  const minusDm: number[] = new Array(n).fill(0);
  const tr: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = bars[i].high - bars[i - 1].high;
    const downMove = bars[i - 1].low - bars[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close)
    );
  }

  for (let i = period; i < n; i++) {
    let sTr = 0;
    let sPlus = 0;
    let sMinus = 0;
    for (let k = i - period + 1; k <= i; k++) {
      sTr += tr[k];
      sPlus += plusDm[k];
      sMinus += minusDm[k];
    }
    if (sTr <= 1e-12) continue;
    const pDi = (sPlus / sTr) * 100;
    const mDi = (sMinus / sTr) * 100;
    const sumDi = pDi + mDi;
    adx[i] = sumDi > 0 ? (Math.abs(pDi - mDi) / sumDi) * 100 : 0;
  }
  return adx;
}

export function classifyBarRegimes(bars: Bar[]): {
  barRegimes: MarketRegimeLabel[];
  avgAdx: number;
  avgAtrPct: number;
  hurstExponent: number;
  volatilityClusteringScore: number;
} {
  const n = bars.length;
  if (n === 0) {
    return {
      barRegimes: [],
      avgAdx: 0,
      avgAtrPct: 0,
      hurstExponent: 0.5,
      volatilityClusteringScore: 0,
    };
  }

  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const atr = calcATR(highs, lows, closes, 14);
  const adx = calcAdxSeries(bars, 14);

  const atrPcts = bars.map((b, i) =>
    b.close > 0 && atr[i] !== null ? ((atr[i] as number) / b.close) * 100 : 0
  );

  // Strictly causal expanding median: bar i threshold depends ONLY on atrPcts[0..i] (zero future leakage)
  const causalSortedPositive: number[] = [];
  const barRegimes: MarketRegimeLabel[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const currAtrPct = atrPcts[i];
    if (currAtrPct > 0) {
      let lo = 0;
      let hi = causalSortedPositive.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (causalSortedPositive[mid] < currAtrPct) lo = mid + 1;
        else hi = mid;
      }
      causalSortedPositive.splice(lo, 0, currAtrPct);
    }

    const causalMedianAtrPct =
      causalSortedPositive.length >= 3
        ? causalSortedPositive[Math.floor(causalSortedPositive.length / 2)]
        : 0.25;

    const trending = adx[i] >= 25;
    const highVol = currAtrPct > causalMedianAtrPct;
    if (trending && !highVol) barRegimes[i] = 'trending_low_vol';
    else if (trending && highVol) barRegimes[i] = 'trending_high_vol';
    else if (!trending && !highVol) barRegimes[i] = 'ranging_low_vol';
    else barRegimes[i] = 'ranging_high_vol';
  }

  // Volatility clustering: lag-1 autocorrelation of |bar returns|
  const absRets: number[] = [];
  for (let i = 1; i < n; i++) {
    if (closes[i - 1] > 0) absRets.push(Math.abs((closes[i] - closes[i - 1]) / closes[i - 1]));
  }
  let volCluster = 0;
  if (absRets.length >= 5) {
    const m = absRets.reduce((a, b) => a + b, 0) / absRets.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < absRets.length; i++) {
      den += (absRets[i] - m) ** 2;
      if (i > 0) num += (absRets[i] - m) * (absRets[i - 1] - m);
    }
    volCluster = den > 1e-18 ? num / den : 0;
  }

  const avgAdx = adx.reduce((a, b) => a + b, 0) / n;
  const avgAtrPct = atrPcts.reduce((a, b) => a + b, 0) / n;

  return {
    barRegimes,
    avgAdx: Number(avgAdx.toFixed(2)),
    avgAtrPct: Number(avgAtrPct.toFixed(4)),
    hurstExponent: estimateHurstExponent(closes),
    volatilityClusteringScore: Number(volCluster.toFixed(3)),
  };
}

export function analyzeMarketRegimes(
  bars: Bar[],
  trades: TradeRecord[]
): MarketRegimeAnalysis {
  const { barRegimes, avgAdx, avgAtrPct, hurstExponent, volatilityClusteringScore } =
    classifyBarRegimes(bars);

  const order: MarketRegimeLabel[] = [
    'trending_low_vol',
    'trending_high_vol',
    'ranging_low_vol',
    'ranging_high_vol',
  ];

  const barCounts = new Map<MarketRegimeLabel, number>();
  const regimeTrades = new Map<MarketRegimeLabel, TradeRecord[]>();
  for (const r of order) {
    barCounts.set(r, 0);
    regimeTrades.set(r, []);
  }

  for (const r of barRegimes) {
    barCounts.set(r, (barCounts.get(r) || 0) + 1);
  }

  for (const t of trades) {
    const idx = Math.max(0, Math.min(barRegimes.length - 1, t.entryBarIndex));
    const reg = barRegimes[idx] || 'ranging_low_vol';
    regimeTrades.get(reg)?.push(t);
  }

  let dominantRegime: MarketRegimeLabel = 'ranging_low_vol';
  let maxBars = -1;

  const breakdowns: RegimeBreakdownRow[] = order.map((regime) => {
    const bc = barCounts.get(regime) || 0;
    if (bc > maxBars) {
      maxBars = bc;
      dominantRegime = regime;
    }
    const list = regimeTrades.get(regime) || [];
    const wins = list.filter((t) => t.netPnl > 0).length;
    const gp = list.filter((t) => t.netPnl > 0).reduce((s, t) => s + t.netPnl, 0);
    const gl = Math.abs(
      list.filter((t) => t.netPnl < 0).reduce((s, t) => s + t.netPnl, 0)
    );
    const net = list.reduce((s, t) => s + t.netPnl, 0);

    return {
      regime,
      label: REGIME_LABELS[regime],
      barCount: bc,
      barSharePct: bars.length > 0 ? Number(((bc / bars.length) * 100).toFixed(1)) : 0,
      trades: list.length,
      winRate: list.length > 0 ? Number(((wins / list.length) * 100).toFixed(1)) : 0,
      netProfit: Number(net.toFixed(2)),
      profitFactor: gl > 0 ? Number((gp / gl).toFixed(2)) : gp > 0 ? 99.99 : 0,
    };
  });

  return {
    dominantRegime,
    hurstExponent,
    avgAdx,
    avgAtrPct,
    volatilityClusteringScore,
    breakdowns,
    disclaimer:
      'Bar-level regimes use causal prior-only expanding ATR% medians and ADX(14) with zero future bar leakage. Summary Hurst and clustering metrics describe the full historical window only and cannot predict future regimes.',
  };
}
