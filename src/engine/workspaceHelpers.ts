import type {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  OptimisationRun,
  TickRecord,
  TradeRecord,
} from '../types/quant';

export interface DailyPnlPoint {
  date: string; // YYYY-MM-DD
  label: string; // e.g. Oct 19
  netProfit: number;
  trades: number;
}

export interface WeekdayPerformancePoint {
  dayIndex: number; // 0=Sun..6=Sat
  dayLabel: string; // Sun..Sat
  netProfit: number;
  trades: number;
}

export interface AttemptScoreSummary {
  score: number; // 0..100
  verdict: string;
  explanation: string;
  tone: 'emerald' | 'amber' | 'rose' | 'slate';
}

export type WatchlistFilterTab = 'all' | 'archives' | 'cloud' | 'synthetic';

export interface WatchlistGroup {
  assetClass: DatasetInfo['assetClass'];
  items: DatasetInfo[];
}

export function computeConfigFingerprint(config: BacktestConfig, strategyId: string): string {
  const sortedParams = Object.keys(config.params || {})
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = config.params[k];
      return acc;
    }, {});

  const raw = JSON.stringify({
    strategyId,
    symbol: config.symbol,
    timeframe: config.timeframe,
    dateFrom: config.dateFrom,
    dateTo: config.dateTo,
    initialCapital: config.initialCapital,
    lotSize: config.lotSize,
    spreadPips: config.spreadPips,
    commissionPerLot: config.commissionPerLot,
    slippagePips: config.slippagePips,
    modellingMode: config.modellingMode || config.simulationMode,
    params: sortedParams,
  });

  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `cfg_${(hash >>> 0).toString(36).padStart(6, '0')}`;
}

export function computeDailyPnlSeries(trades: TradeRecord[]): DailyPnlPoint[] {
  if (!trades || trades.length === 0) return [];
  const byDay = new Map<string, { netProfit: number; trades: number }>();

  for (const t of trades) {
    const ts = Number.isFinite(t.exitTime) ? t.exitTime : t.entryTime;
    const d = new Date(ts);
    const key = d.toISOString().slice(0, 10);
    const prev = byDay.get(key) || { netProfit: 0, trades: 0 };
    prev.netProfit += t.netPnl;
    prev.trades += 1;
    byDay.set(key, prev);
  }

  return Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, agg]) => {
      const parsed = new Date(`${date}T00:00:00.000Z`);
      const label = parsed.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
      return {
        date,
        label,
        netProfit: Number(agg.netProfit.toFixed(2)),
        trades: agg.trades,
      };
    });
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function computeWeekdayPerformance(trades: TradeRecord[]): WeekdayPerformancePoint[] {
  const buckets = WEEKDAY_NAMES.map((dayLabel, dayIndex) => ({
    dayIndex,
    dayLabel,
    netProfit: 0,
    trades: 0,
  }));

  for (const t of trades) {
    const ts = Number.isFinite(t.exitTime) ? t.exitTime : t.entryTime;
    const day = new Date(ts).getUTCDay();
    if (buckets[day]) {
      buckets[day].netProfit += t.netPnl;
      buckets[day].trades += 1;
    }
  }

  return buckets.map((b) => ({
    ...b,
    netProfit: Number(b.netProfit.toFixed(2)),
  }));
}

export function splitTicksInSampleOutOfSample(
  ticks: TickRecord[],
  inSamplePct: number
): {
  inSampleTicks: TickRecord[];
  outOfSampleTicks: TickRecord[];
  splitTimestampUtc: number | null;
  inSampleDateFrom: string | null;
  inSampleDateTo: string | null;
  oosDateFrom: string | null;
  oosDateTo: string | null;
} {
  if (!ticks || ticks.length < 2) {
    return {
      inSampleTicks: ticks || [],
      outOfSampleTicks: [],
      splitTimestampUtc: null,
      inSampleDateFrom: ticks?.[0] ? new Date(ticks[0].timestampUtc).toISOString().slice(0, 10) : null,
      inSampleDateTo: ticks?.[0] ? new Date(ticks[0].timestampUtc).toISOString().slice(0, 10) : null,
      oosDateFrom: null,
      oosDateTo: null,
    };
  }

  const clampedPct = Math.max(50, Math.min(90, Math.round(inSamplePct)));
  const splitIdx = Math.max(1, Math.min(ticks.length - 1, Math.floor((ticks.length * clampedPct) / 100)));
  const inSampleTicks = ticks.slice(0, splitIdx);
  const outOfSampleTicks = ticks.slice(splitIdx);
  const splitTs = outOfSampleTicks[0]?.timestampUtc ?? null;

  return {
    inSampleTicks,
    outOfSampleTicks,
    splitTimestampUtc: splitTs,
    inSampleDateFrom: new Date(inSampleTicks[0].timestampUtc).toISOString().slice(0, 10),
    inSampleDateTo: new Date(inSampleTicks[inSampleTicks.length - 1].timestampUtc).toISOString().slice(0, 10),
    oosDateFrom: outOfSampleTicks[0]
      ? new Date(outOfSampleTicks[0].timestampUtc).toISOString().slice(0, 10)
      : null,
    oosDateTo: outOfSampleTicks[outOfSampleTicks.length - 1]
      ? new Date(outOfSampleTicks[outOfSampleTicks.length - 1].timestampUtc).toISOString().slice(0, 10)
      : null,
  };
}

export function computeAttemptQualityScore(
  run: Pick<
    OptimisationRun,
    'netProfit' | 'profitFactor' | 'winRate' | 'maxDrawdownPct' | 'totalTrades' | 'profitToDrawdownRatio'
  >,
  oosResult?: Pick<BacktestResult, 'analytics' | 'executed'> | null
): AttemptScoreSummary {
  if (run.totalTrades === 0) {
    return {
      score: 0,
      verdict: 'No trades executed',
      explanation: 'Strategy criteria did not trigger any closed trades across this window.',
      tone: 'slate',
    };
  }

  let rawScore = 0;
  if (run.netProfit > 0) rawScore += 28;
  if (run.profitFactor >= 1.2) rawScore += Math.min(22, (run.profitFactor - 1) * 20);
  if (run.winRate >= 40) rawScore += Math.min(15, (run.winRate - 30) * 0.5);
  if (run.maxDrawdownPct <= 15) rawScore += Math.max(0, 15 - run.maxDrawdownPct);
  if (run.totalTrades >= 15) rawScore += Math.min(10, run.totalTrades * 0.35);
  if (run.profitToDrawdownRatio >= 1) rawScore += Math.min(10, run.profitToDrawdownRatio * 4);

  const hasOos = Boolean(oosResult && oosResult.executed && oosResult.analytics.totalTrades > 0);
  const oosProfitable = Boolean(hasOos && oosResult!.analytics.netProfit > 0);
  const oosPfGood = Boolean(hasOos && oosResult!.analytics.profitFactor >= 1.05);

  if (hasOos && oosProfitable && oosPfGood && run.netProfit > 0) {
    rawScore = Math.max(rawScore, 88);
  } else if (hasOos && !oosProfitable) {
    rawScore = Math.min(rawScore, 54);
  }

  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  if (run.netProfit <= 0) {
    return {
      score,
      verdict: 'Negative net expectancy',
      explanation: `Net return is -$${Math.abs(run.netProfit).toFixed(2)} across ${run.totalTrades} trades.`,
      tone: 'rose',
    };
  }

  if (hasOos) {
    if (oosProfitable && oosPfGood) {
      return {
        score,
        verdict: 'Held up out of sample',
        explanation: `Positive both in-sample and out-of-sample ($${oosResult!.analytics.netProfit.toFixed(2)} OOS, PF ${oosResult!.analytics.profitFactor.toFixed(2)}).`,
        tone: 'emerald',
      };
    }
    return {
      score,
      verdict: 'In-sample positive, failed OOS',
      explanation: `In-sample gained $${run.netProfit.toFixed(2)}, but out-of-sample returned $${oosResult!.analytics.netProfit.toFixed(2)}.`,
      tone: 'amber',
    };
  }

  if (run.totalTrades < 10) {
    return {
      score,
      verdict: 'Small sample size',
      explanation: `Only ${run.totalTrades} closed trades; run Out-of-Sample check before trusting.`,
      tone: 'amber',
    };
  }

  return {
    score,
    verdict: score >= 75 ? 'Meets criteria, verify OOS' : 'Moderate fit, verify OOS',
    explanation: `PF ${run.profitFactor.toFixed(2)} · Win rate ${run.winRate.toFixed(1)}% · Max DD ${run.maxDrawdownPct.toFixed(2)}%.`,
    tone: score >= 75 ? 'emerald' : 'amber',
  };
}

export function filterAndGroupWatchlist(
  datasets: DatasetInfo[],
  query: string,
  filterTab: WatchlistFilterTab
): WatchlistGroup[] {
  const q = query.trim().toLowerCase();
  const filtered = datasets.filter((ds) => {
    if (filterTab === 'archives' && ds.storageScope !== 'shared_archive') return false;
    if (
      filterTab === 'cloud' &&
      ds.storageScope !== 'cloud_persisted' &&
      ds.storageScope !== 'browser_cached'
    ) {
      return false;
    }
    if (filterTab === 'synthetic' && !ds.isSynthetic) return false;
    if (!q) return true;
    return (
      ds.symbol.toLowerCase().includes(q) ||
      ds.name.toLowerCase().includes(q) ||
      ds.provider.toLowerCase().includes(q) ||
      ds.assetClass.toLowerCase().includes(q)
    );
  });

  const order: DatasetInfo['assetClass'][] = ['Indices', 'Forex', 'Crypto', 'Commodities'];
  const groups = new Map<DatasetInfo['assetClass'], DatasetInfo[]>();
  for (const cls of order) groups.set(cls, []);

  for (const ds of filtered) {
    const arr = groups.get(ds.assetClass) || [];
    arr.push(ds);
    groups.set(ds.assetClass, arr);
  }

  return order
    .map((assetClass) => ({ assetClass, items: groups.get(assetClass) || [] }))
    .filter((g) => g.items.length > 0);
}

export interface WatchlistSparklineSummary {
  prices: number[];
  lastPrice: number | null;
  changePct: number | null;
  isHydrated: boolean;
  statusLabel: 'Hydrated' | 'Needs Sync' | 'Synthetic' | 'Incomplete';
}

export function buildWatchlistSparkline(
  dataset: DatasetInfo,
  ticks?: TickRecord[],
  pointsCount = 24
): WatchlistSparklineSummary {
  if (ticks && ticks.length >= 2) {
    const step = Math.max(1, Math.floor((ticks.length - 1) / (pointsCount - 1)));
    const sampled: number[] = [];
    for (let i = 0; i < ticks.length && sampled.length < pointsCount; i += step) {
      sampled.push((ticks[i].bid + ticks[i].ask) / 2);
    }
    const lastTick = ticks[ticks.length - 1];
    const lastPrice = (lastTick.bid + lastTick.ask) / 2;
    if (sampled[sampled.length - 1] !== lastPrice) {
      sampled[sampled.length - 1] = lastPrice;
    }
    const first = sampled[0] || lastPrice || 1;
    const changePct = first > 0 ? ((lastPrice - first) / first) * 100 : 0;
    return {
      prices: sampled,
      lastPrice,
      changePct,
      isHydrated: true,
      statusLabel: dataset.isSynthetic ? 'Synthetic' : 'Hydrated',
    };
  }

  // Never fabricate pseudo-random prices for unhydrated non-synthetic real archives
  if (!dataset.isSynthetic) {
    return {
      prices: [],
      lastPrice: null,
      changePct: null,
      isHydrated: false,
      statusLabel: dataset.storageScope === 'shared_archive' || dataset.tickCount > 0 ? 'Needs Sync' : 'Incomplete',
    };
  }

  // Deterministic synthetic preview curve seeded strictly for synthetic simulator datasets
  let seed = 0;
  for (let i = 0; i < dataset.symbol.length; i++) {
    seed = (seed * 31 + dataset.symbol.charCodeAt(i)) >>> 0;
  }
  const base = dataset.basePrice || 1;
  const vol = Math.max(0.001, (dataset.volatility || 0.8) * 0.004);
  const prices: number[] = [];
  let current = base;
  for (let i = 0; i < pointsCount; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = (seed / 0xffffffff - 0.48) * vol * base;
    current = Math.max(base * 0.5, current + noise);
    prices.push(current);
  }
  const first = prices[0] || base;
  const lastPrice = prices[prices.length - 1] || base;
  const changePct = first > 0 ? ((lastPrice - first) / first) * 100 : 0;
  return {
    prices,
    lastPrice,
    changePct,
    isHydrated: true,
    statusLabel: 'Synthetic',
  };
}

export interface ManualComparisonDelta {
  netProfitDelta: number;
  profitFactorDelta: number;
  winRateDelta: number;
  maxDrawdownPctDelta: number;
  totalTradesDelta: number;
  prevFingerprint: string;
  currFingerprint: string;
}

export function computeManualComparisonDelta(
  current: BacktestResult | null | undefined,
  previous: BacktestResult | null | undefined
): ManualComparisonDelta | null {
  if (!current || !previous) return null;
  return {
    netProfitDelta: current.analytics.netProfit - previous.analytics.netProfit,
    profitFactorDelta: current.analytics.profitFactor - previous.analytics.profitFactor,
    winRateDelta: current.analytics.winRate - previous.analytics.winRate,
    maxDrawdownPctDelta: current.analytics.maxDrawdownPct - previous.analytics.maxDrawdownPct,
    totalTradesDelta: current.analytics.totalTrades - previous.analytics.totalTrades,
    prevFingerprint: computeConfigFingerprint(previous.config, previous.config.strategyId),
    currFingerprint: computeConfigFingerprint(current.config, current.config.strategyId),
  };
}
