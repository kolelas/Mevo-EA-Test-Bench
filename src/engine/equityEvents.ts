import { EquityPoint, TradeRecord } from '../types/quant';

export interface CumulativeProfitPoint {
  time: number;
  date: Date;
  equity: number;
  balance: number;
  cumulativeProfit: number;
  cumulativeProfitPct: number;
  drawdownPct: number;
}

export type TradeEventCategory =
  | 'largest_win'
  | 'largest_loss'
  | 'peak_equity'
  | 'notable_win'
  | 'notable_loss';

export interface SignificantTradeEvent {
  id: string;
  tradeId: string;
  time: number;
  date: Date;
  cumulativeProfit: number;
  cumulativeProfitPct: number;
  equity: number;
  netPnl: number;
  direction: 'long' | 'short';
  entryPrice: number;
  exitPrice: number;
  exitReason: TradeRecord['exitReason'];
  holdingMinutes: number;
  category: TradeEventCategory;
  shortLabel: string;
  comment: string;
}

export function buildCumulativeProfitSeries(
  points: EquityPoint[],
  initialCapital: number
): CumulativeProfitPoint[] {
  const base = initialCapital > 0 ? initialCapital : 1;
  return points.map((p) => {
    const cumulativeProfit = p.equity - initialCapital;
    return {
      time: p.time,
      date: new Date(p.time),
      equity: p.equity,
      balance: p.balance,
      cumulativeProfit,
      cumulativeProfitPct: (cumulativeProfit / base) * 100,
      drawdownPct: p.drawdownPct,
    };
  });
}

function interpolateEquityAtTime(
  series: CumulativeProfitPoint[],
  targetTime: number,
  initialCapital: number
): { cumulativeProfit: number; cumulativeProfitPct: number; equity: number } {
  if (series.length === 0) {
    return { cumulativeProfit: 0, cumulativeProfitPct: 0, equity: initialCapital };
  }
  if (targetTime <= series[0].time) {
    return {
      cumulativeProfit: series[0].cumulativeProfit,
      cumulativeProfitPct: series[0].cumulativeProfitPct,
      equity: series[0].equity,
    };
  }
  if (targetTime >= series[series.length - 1].time) {
    const last = series[series.length - 1];
    return {
      cumulativeProfit: last.cumulativeProfit,
      cumulativeProfitPct: last.cumulativeProfitPct,
      equity: last.equity,
    };
  }

  // Binary search for nearest point
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].time < targetTime) lo = mid + 1;
    else hi = mid;
  }
  const pt = series[lo];
  return {
    cumulativeProfit: pt.cumulativeProfit,
    cumulativeProfitPct: pt.cumulativeProfitPct,
    equity: pt.equity,
  };
}

export function extractSignificantTradeEvents(
  trades: TradeRecord[],
  points: EquityPoint[],
  initialCapital: number,
  mode: 'key' | 'all' = 'key'
): SignificantTradeEvent[] {
  if (trades.length === 0 || points.length === 0) return [];
  const series = buildCumulativeProfitSeries(points, initialCapital);

  if (mode === 'all') {
    return trades.map((t) => {
      const snap = interpolateEquityAtTime(series, t.exitTime, initialCapital);
      const isWin = t.netPnl >= 0;
      return {
        id: `evt-${t.id}`,
        tradeId: t.id,
        time: t.exitTime,
        date: new Date(t.exitTime),
        cumulativeProfit: snap.cumulativeProfit,
        cumulativeProfitPct: snap.cumulativeProfitPct,
        equity: snap.equity,
        netPnl: t.netPnl,
        direction: t.direction,
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        exitReason: t.exitReason,
        holdingMinutes: t.holdingMinutes,
        category: isWin ? 'notable_win' : 'notable_loss',
        shortLabel: `${t.id} (${t.netPnl >= 0 ? '+' : ''}$${t.netPnl.toFixed(0)})`,
        comment: t.comment,
      };
    });
  }

  // Key mode: identify largest win, largest loss, peak equity trade, and top notable outliers
  let largestWin: TradeRecord | null = null;
  let largestLoss: TradeRecord | null = null;
  for (const t of trades) {
    if (t.netPnl > 0 && (!largestWin || t.netPnl > largestWin.netPnl)) {
      largestWin = t;
    }
    if (t.netPnl < 0 && (!largestLoss || t.netPnl < largestLoss.netPnl)) {
      largestLoss = t;
    }
  }

  // Peak equity timestamp
  let peakPoint = series[0];
  for (const pt of series) {
    if (pt.cumulativeProfit > peakPoint.cumulativeProfit) {
      peakPoint = pt;
    }
  }

  // Find trade closest to peak equity
  let peakTrade: TradeRecord | null = null;
  let bestPeakDist = Infinity;
  for (const t of trades) {
    const dist = Math.abs(t.exitTime - peakPoint.time);
    if (dist < bestPeakDist) {
      bestPeakDist = dist;
      peakTrade = t;
    }
  }

  const chosen = new Map<string, { trade: TradeRecord; category: TradeEventCategory; label: string }>();

  if (largestWin) {
    chosen.set(largestWin.id, {
      trade: largestWin,
      category: 'largest_win',
      label: `Max Win +$${largestWin.netPnl.toFixed(0)}`,
    });
  }
  if (largestLoss) {
    chosen.set(largestLoss.id, {
      trade: largestLoss,
      category: 'largest_loss',
      label: `Max Loss -$${Math.abs(largestLoss.netPnl).toFixed(0)}`,
    });
  }
  if (peakTrade && !chosen.has(peakTrade.id) && peakPoint.cumulativeProfit > 0) {
    chosen.set(peakTrade.id, {
      trade: peakTrade,
      category: 'peak_equity',
      label: `Equity Peak +$${peakPoint.cumulativeProfit.toFixed(0)}`,
    });
  }

  // Add up to 6 additional high-impact trades sorted by |netPnl| while keeping timeline spread
  const byImpact = [...trades].sort((a, b) => Math.abs(b.netPnl) - Math.abs(a.netPnl));
  const totalSpan = Math.max(1, series[series.length - 1].time - series[0].time);
  const minGapMs = totalSpan * 0.05;

  for (const t of byImpact) {
    if (chosen.size >= 9) break;
    if (chosen.has(t.id)) continue;
    const tooClose = Array.from(chosen.values()).some(
      (c) => Math.abs(c.trade.exitTime - t.exitTime) < minGapMs
    );
    if (tooClose) continue;
    const isWin = t.netPnl >= 0;
    chosen.set(t.id, {
      trade: t,
      category: isWin ? 'notable_win' : 'notable_loss',
      label: `${t.id} ${t.netPnl >= 0 ? '+' : ''}$${t.netPnl.toFixed(0)}`,
    });
  }

  return Array.from(chosen.values())
    .sort((a, b) => a.trade.exitTime - b.trade.exitTime)
    .map(({ trade, category, label }) => {
      const snap = interpolateEquityAtTime(series, trade.exitTime, initialCapital);
      return {
        id: `evt-${trade.id}`,
        tradeId: trade.id,
        time: trade.exitTime,
        date: new Date(trade.exitTime),
        cumulativeProfit: snap.cumulativeProfit,
        cumulativeProfitPct: snap.cumulativeProfitPct,
        equity: snap.equity,
        netPnl: trade.netPnl,
        direction: trade.direction,
        entryPrice: trade.entryPrice,
        exitPrice: trade.exitPrice,
        exitReason: trade.exitReason,
        holdingMinutes: trade.holdingMinutes,
        category,
        shortLabel: label,
        comment: trade.comment,
      };
    });
}
