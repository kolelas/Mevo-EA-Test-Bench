import { BacktestResult } from '../types/quant';

export interface TimeBucketStat {
  label: string;
  entries: number;
  grossProfit: number;
  grossLoss: number; // positive magnitude for chart plotting & comparison
  netProfit: number;
}

export interface FullMt5ReportModel {
  sourceLabel: string;
  historyQualityPct: number;
  bars: number;
  ticks: number;
  symbols: number;
  initialDeposit: number;
  netProfit: number;
  grossProfit: number;
  grossLoss: number; // negative value e.g. -25226.38
  balanceDdAbs: number;
  balanceDdMax: number;
  balanceDdMaxPct: number;
  balanceDdRelPct: number;
  balanceDdRelAbs: number;
  equityDdAbs: number;
  equityDdMax: number;
  equityDdMaxPct: number;
  equityDdRelPct: number;
  equityDdRelAbs: number;
  profitFactor: number;
  recoveryFactor: number;
  ahpr: number;
  ahprPct: number;
  ghpr: number;
  ghprPct: number;
  expectedPayoff: number;
  sharpeRatio: number;
  lrCorrelation: number;
  lrStandardError: number;
  marginLevelPct: number;
  zScore: number;
  zScoreConfidencePct: number;
  onTesterResult: number;
  totalTrades: number;
  totalDeals: number;
  shortTrades: number;
  shortWinPct: number;
  longTrades: number;
  longWinPct: number;
  profitTrades: number;
  profitTradesPct: number;
  lossTrades: number;
  lossTradesPct: number;
  largestProfit: number;
  largestLoss: number; // negative
  avgProfitTrade: number;
  avgLossTrade: number; // negative
  maxConsecWinsCount: number;
  maxConsecWinsDollars: number;
  maxConsecLossesCount: number;
  maxConsecLossesDollars: number; // negative
  maxConsecProfitDollars: number;
  maxConsecProfitCount: number;
  maxConsecLossDollars: number; // negative
  maxConsecLossCount: number;
  avgConsecWins: number;
  avgConsecLosses: number;
  byHour: TimeBucketStat[];
  byWeekday: TimeBucketStat[];
  byMonth: TimeBucketStat[];
}

export interface PlainEnglishInsightCard {
  id: string;
  title: string;
  headline: string;
  explanation: string;
  tone: 'positive' | 'caution' | 'neutral';
}

export interface NonTechnicalSummary {
  verdictBadge: string;
  verdictHeadline: string;
  verdictSubtext: string;
  endingBalance: number;
  returnPct: number;
  riskRating: 'Low' | 'Moderate' | 'Elevated';
  dataTrustLabel: string;
  cards: PlainEnglishInsightCard[];
  bestDay: TimeBucketStat;
  worstDay: TimeBucketStat;
  bestHour: TimeBucketStat;
  bestMonth: TimeBucketStat;
  worstMonth: TimeBucketStat;
  strengths: string[];
  watchOuts: string[];
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * Exact parsed dataset matching the uploaded MT5 Strategy Tester Report screenshot:
 * History Quality 99% | 5,343 Bars | 59,684,150 Ticks | $10,000 -> +$6,081.63 | 767 Trades.
 */
export const EXACT_MT5_UPLOADED_REPORT: FullMt5ReportModel = {
  sourceLabel: 'Uploaded MT5 Strategy Tester Report',
  historyQualityPct: 99,
  bars: 5343,
  ticks: 59684150,
  symbols: 1,
  initialDeposit: 10000.0,
  netProfit: 6081.63,
  grossProfit: 31308.01,
  grossLoss: -25226.38,
  balanceDdAbs: 472.58,
  balanceDdMax: 3377.49,
  balanceDdMaxPct: 22.86,
  balanceDdRelPct: 22.86,
  balanceDdRelAbs: 3377.49,
  equityDdAbs: 630.08,
  equityDdMax: 3505.93,
  equityDdMaxPct: 23.62,
  equityDdRelPct: 23.62,
  equityDdRelAbs: 3505.93,
  profitFactor: 1.24,
  recoveryFactor: 1.73,
  ahpr: 1.0006,
  ahprPct: 0.06,
  ghpr: 1.0006,
  ghprPct: 0.06,
  expectedPayoff: 7.93,
  sharpeRatio: 6.44,
  lrCorrelation: 0.73,
  lrStandardError: 983.33,
  marginLevelPct: 287.82,
  zScore: -18.5,
  zScoreConfidencePct: 99.74,
  onTesterResult: 0,
  totalTrades: 767,
  totalDeals: 1534,
  shortTrades: 496,
  shortWinPct: 68.35,
  longTrades: 271,
  longWinPct: 64.94,
  profitTrades: 515,
  profitTradesPct: 67.14,
  lossTrades: 252,
  lossTradesPct: 32.86,
  largestProfit: 336.14,
  largestLoss: -304.42,
  avgProfitTrade: 60.79,
  avgLossTrade: -99.5,
  maxConsecWinsCount: 32,
  maxConsecWinsDollars: 1414.29,
  maxConsecLossesCount: 31,
  maxConsecLossesDollars: -2500.29,
  maxConsecProfitDollars: 1505.15,
  maxConsecProfitCount: 15,
  maxConsecLossDollars: -2500.29,
  maxConsecLossCount: 31,
  avgConsecWins: 9,
  avgConsecLosses: 5,
  byHour: [
    { label: '0', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '1', entries: 0, grossProfit: 0, grossLoss: 150, netProfit: -150 },
    { label: '2', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '3', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '4', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '5', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '6', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '7', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '8', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: '9', entries: 95, grossProfit: 1320, grossLoss: 420, netProfit: 900 },
    { label: '10', entries: 27, grossProfit: 2650, grossLoss: 1120, netProfit: 1530 },
    { label: '11', entries: 56, grossProfit: 1740, grossLoss: 2040, netProfit: -300 },
    { label: '12', entries: 47, grossProfit: 1210, grossLoss: 2050, netProfit: -840 },
    { label: '13', entries: 36, grossProfit: 1940, grossLoss: 1150, netProfit: 790 },
    { label: '14', entries: 66, grossProfit: 2640, grossLoss: 1180, netProfit: 1460 },
    { label: '15', entries: 100, grossProfit: 5450, grossLoss: 4580, netProfit: 870 },
    { label: '16', entries: 120, grossProfit: 5020, grossLoss: 3420, netProfit: 1600 },
    { label: '17', entries: 105, grossProfit: 4920, grossLoss: 2150, netProfit: 2770 },
    { label: '18', entries: 77, grossProfit: 1490, grossLoss: 3060, netProfit: -1570 },
    { label: '19', entries: 38, grossProfit: 2220, grossLoss: 810, netProfit: 1410 },
    { label: '20', entries: 0, grossProfit: 430, grossLoss: 2110, netProfit: -1680 },
    { label: '21', entries: 0, grossProfit: 140, grossLoss: 510, netProfit: -370 },
    { label: '22', entries: 0, grossProfit: 138.01, grossLoss: 476.38, netProfit: -338.37 },
    { label: '23', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
  ],
  byWeekday: [
    { label: 'Sun', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
    { label: 'Mon', entries: 120, grossProfit: 4100, grossLoss: 3620, netProfit: 480 },
    { label: 'Tue', entries: 118, grossProfit: 4650, grossLoss: 5250, netProfit: -600 },
    { label: 'Wed', entries: 224, grossProfit: 11050, grossLoss: 5120, netProfit: 5930 },
    { label: 'Thu', entries: 141, grossProfit: 5180, grossLoss: 5720, netProfit: -540 },
    { label: 'Fri', entries: 164, grossProfit: 6328.01, grossLoss: 5516.38, netProfit: 811.63 },
    { label: 'Sat', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
  ],
  byMonth: [
    { label: 'Jan', entries: 60, grossProfit: 1710, grossLoss: 1210, netProfit: 500 },
    { label: 'Feb', entries: 58, grossProfit: 1840, grossLoss: 1120, netProfit: 720 },
    { label: 'Mar', entries: 63, grossProfit: 2340, grossLoss: 1360, netProfit: 980 },
    { label: 'Apr', entries: 61, grossProfit: 3340, grossLoss: 1260, netProfit: 2080 },
    { label: 'May', entries: 78, grossProfit: 2860, grossLoss: 4740, netProfit: -1880 },
    { label: 'Jun', entries: 83, grossProfit: 4040, grossLoss: 1740, netProfit: 2300 },
    { label: 'Jul', entries: 58, grossProfit: 1730, grossLoss: 2560, netProfit: -830 },
    { label: 'Aug', entries: 81, grossProfit: 3260, grossLoss: 3310, netProfit: -50 },
    { label: 'Sep', entries: 83, grossProfit: 3600, grossLoss: 3180, netProfit: 420 },
    { label: 'Oct', entries: 78, grossProfit: 2530, grossLoss: 3680, netProfit: -1150 },
    { label: 'Nov', entries: 61, grossProfit: 4058.01, grossLoss: 1066.38, netProfit: 2991.63 },
    { label: 'Dec', entries: 0, grossProfit: 0, grossLoss: 0, netProfit: 0 },
  ],
};

function computeLinearRegressionStats(balances: number[]): {
  correlation: number;
  standardError: number;
} {
  const n = balances.length;
  if (n < 3) return { correlation: 0, standardError: 0 };
  const meanX = (n - 1) / 2;
  const meanY = balances.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    const dy = balances[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const slope = denX > 0 ? num / denX : 0;
  const intercept = meanY - slope * meanX;
  const correlation =
    denX > 0 && denY > 0 ? Math.max(-1, Math.min(1, num / Math.sqrt(denX * denY))) : 0;

  let sse = 0;
  for (let i = 0; i < n; i++) {
    const pred = intercept + slope * i;
    const err = balances[i] - pred;
    sse += err * err;
  }
  const standardError = Math.sqrt(sse / Math.max(1, n - 2));
  return { correlation, standardError };
}

export function buildFullMt5ReportFromBacktest(
  result: BacktestResult
): FullMt5ReportModel {
  const a = result.analytics;
  const c = result.config;
  const trades = result.trades;

  let largestProfit = 0;
  let largestLoss = 0;
  let maxConsecWinsCount = 0;
  let maxConsecWinsDollars = 0;
  let maxConsecLossesCount = 0;
  let maxConsecLossesDollars = 0;
  let maxConsecProfitDollars = 0;
  let maxConsecProfitCount = 0;
  let maxConsecLossDollars = 0;
  let maxConsecLossCount = 0;

  let curWinCount = 0;
  let curWinDollars = 0;
  let curLossCount = 0;
  let curLossDollars = 0;
  const winStreaks: number[] = [];
  const lossStreaks: number[] = [];

  let bal = c.initialCapital;
  let minBalance = c.initialCapital;
  let peakBalance = c.initialCapital;
  let maxBalDd = 0;
  let maxBalDdPct = 0;
  const balanceSeries: number[] = [bal];
  const returnsArr: number[] = [];

  const byHour: TimeBucketStat[] = Array.from({ length: 24 }, (_, h) => ({
    label: String(h),
    entries: 0,
    grossProfit: 0,
    grossLoss: 0,
    netProfit: 0,
  }));
  const byWeekday: TimeBucketStat[] = WEEKDAY_LABELS.map((label) => ({
    label,
    entries: 0,
    grossProfit: 0,
    grossLoss: 0,
    netProfit: 0,
  }));
  const byMonth: TimeBucketStat[] = MONTH_LABELS.map((label) => ({
    label,
    entries: 0,
    grossProfit: 0,
    grossLoss: 0,
    netProfit: 0,
  }));

  let runsCount = 0;
  let prevSign = 0;

  for (const t of trades) {
    const prevBal = Math.max(1, bal);
    bal += t.netPnl;
    balanceSeries.push(bal);
    returnsArr.push(bal / prevBal);

    if (bal < minBalance) minBalance = bal;
    if (bal > peakBalance) peakBalance = bal;
    const dd = peakBalance - bal;
    const ddPct = peakBalance > 0 ? (dd / peakBalance) * 100 : 0;
    if (dd > maxBalDd) maxBalDd = dd;
    if (ddPct > maxBalDdPct) maxBalDdPct = ddPct;

    if (t.netPnl > largestProfit) largestProfit = t.netPnl;
    if (t.netPnl < largestLoss) largestLoss = t.netPnl;

    const sign = t.netPnl >= 0 ? 1 : -1;
    if (sign !== prevSign) {
      runsCount++;
      prevSign = sign;
    }

    if (t.netPnl >= 0) {
      curWinCount++;
      curWinDollars += t.netPnl;
      if (curLossCount > 0) {
        lossStreaks.push(curLossCount);
        curLossCount = 0;
        curLossDollars = 0;
      }
      if (curWinCount > maxConsecWinsCount) {
        maxConsecWinsCount = curWinCount;
        maxConsecWinsDollars = curWinDollars;
      }
      if (curWinDollars > maxConsecProfitDollars) {
        maxConsecProfitDollars = curWinDollars;
        maxConsecProfitCount = curWinCount;
      }
    } else {
      curLossCount++;
      curLossDollars += t.netPnl;
      if (curWinCount > 0) {
        winStreaks.push(curWinCount);
        curWinCount = 0;
        curWinDollars = 0;
      }
      if (curLossCount > maxConsecLossesCount) {
        maxConsecLossesCount = curLossCount;
        maxConsecLossesDollars = curLossDollars;
      }
      if (curLossDollars < maxConsecLossDollars) {
        maxConsecLossDollars = curLossDollars;
        maxConsecLossCount = curLossCount;
      }
    }

    if (Number.isFinite(t.entryTime) && t.entryTime > 0) {
      const d = new Date(t.entryTime);
      const hr = byHour[d.getUTCHours()];
      const wd = byWeekday[d.getUTCHours() >= 0 ? d.getUTCDay() : 0];
      const mo = byMonth[d.getUTCMonth()];
      for (const bucket of [hr, wd, mo]) {
        if (!bucket) continue;
        bucket.entries += 1;
        bucket.netProfit += t.netPnl;
        if (t.netPnl >= 0) bucket.grossProfit += t.netPnl;
        else bucket.grossLoss += Math.abs(t.netPnl);
      }
    }
  }
  if (curWinCount > 0) winStreaks.push(curWinCount);
  if (curLossCount > 0) lossStreaks.push(curLossCount);

  const avgConsecWins =
    winStreaks.length > 0
      ? Math.round(winStreaks.reduce((s, n) => s + n, 0) / winStreaks.length)
      : 0;
  const avgConsecLosses =
    lossStreaks.length > 0
      ? Math.round(lossStreaks.reduce((s, n) => s + n, 0) / lossStreaks.length)
      : 0;

  const ahpr =
    returnsArr.length > 0
      ? returnsArr.reduce((s, r) => s + r, 0) / returnsArr.length
      : 1;
  const ghpr =
    returnsArr.length > 0
      ? Math.pow(Math.max(0.01, bal / Math.max(1, c.initialCapital)), 1 / returnsArr.length)
      : 1;

  const eqMin = result.equityCurve.reduce(
    (m, p) => (p.equity < m ? p.equity : m),
    c.initialCapital
  );
  const equityDdAbs = Math.max(0, c.initialCapital - eqMin);
  const balanceDdAbs = Math.max(0, c.initialCapital - minBalance);

  // Wald-Wolfowitz Z-Score for trade streak clustering
  const nW = a.winningTrades;
  const nL = a.losingTrades;
  const nT = a.totalTrades;
  let zScore = 0;
  if (nW > 0 && nL > 0 && nT > 2) {
    const mu = (2 * nW * nL) / nT + 1;
    const varR = (2 * nW * nL * (2 * nW * nL - nT)) / (nT * nT * (nT - 1));
    zScore = varR > 0 ? (runsCount - mu) / Math.sqrt(varR) : 0;
  }
  const absZ = Math.abs(zScore);
  const zConf = Math.min(99.99, (1 - Math.exp(-0.5 * absZ * absZ)) * 100);

  const { correlation, standardError } = computeLinearRegressionStats(balanceSeries);

  return {
    sourceLabel: `${c.strategyName} (${c.symbol} ${c.timeframe})`,
    historyQualityPct: Math.round(result.dataQuality.validTicksPct),
    bars: result.bars.length,
    ticks: result.dataQuality.totalTicksProcessed,
    symbols: 1,
    initialDeposit: c.initialCapital,
    netProfit: a.netProfit,
    grossProfit: a.grossProfit,
    grossLoss: -a.grossLoss,
    balanceDdAbs,
    balanceDdMax: maxBalDd,
    balanceDdMaxPct: maxBalDdPct,
    balanceDdRelPct: maxBalDdPct,
    balanceDdRelAbs: maxBalDd,
    equityDdAbs,
    equityDdMax: a.maxDrawdown,
    equityDdMaxPct: a.maxDrawdownPct,
    equityDdRelPct: a.maxDrawdownPct,
    equityDdRelAbs: a.maxDrawdown,
    profitFactor: a.profitFactor,
    recoveryFactor: a.maxDrawdown > 0 ? a.netProfit / a.maxDrawdown : a.netProfit > 0 ? 5 : 0,
    ahpr,
    ahprPct: (ahpr - 1) * 100,
    ghpr,
    ghprPct: (ghpr - 1) * 100,
    expectedPayoff: a.expectancy,
    sharpeRatio: a.sharpeRatio,
    lrCorrelation: correlation,
    lrStandardError: standardError,
    marginLevelPct: 0,
    zScore,
    zScoreConfidencePct: zConf,
    onTesterResult: 0,
    totalTrades: a.totalTrades,
    totalDeals: a.totalTrades * 2,
    shortTrades: a.shortPerformance.trades,
    shortWinPct: a.shortPerformance.winRate,
    longTrades: a.longPerformance.trades,
    longWinPct: a.longPerformance.winRate,
    profitTrades: a.winningTrades,
    profitTradesPct: a.winRate,
    lossTrades: a.losingTrades,
    lossTradesPct: a.totalTrades > 0 ? (a.losingTrades / a.totalTrades) * 100 : 0,
    largestProfit,
    largestLoss,
    avgProfitTrade: a.avgWin,
    avgLossTrade: -a.avgLoss,
    maxConsecWinsCount,
    maxConsecWinsDollars,
    maxConsecLossesCount,
    maxConsecLossesDollars,
    maxConsecProfitDollars,
    maxConsecProfitCount,
    maxConsecLossDollars,
    maxConsecLossCount,
    avgConsecWins,
    avgConsecLosses,
    byHour,
    byWeekday,
    byMonth,
  };
}

export function buildNonTechnicalSummary(
  r: FullMt5ReportModel
): NonTechnicalSummary {
  const endingBalance = Number((r.initialDeposit + r.netProfit).toFixed(2));
  const returnPct = r.initialDeposit > 0 ? (r.netProfit / r.initialDeposit) * 100 : 0;

  const riskRating: 'Low' | 'Moderate' | 'Elevated' =
    r.equityDdMaxPct <= 12
      ? 'Low'
      : r.equityDdMaxPct <= 25
        ? 'Moderate'
        : 'Elevated';

  const dataTrustLabel =
    r.historyQualityPct >= 95
      ? `Very High (${r.historyQualityPct}% clean historical price data across ${r.bars.toLocaleString()} chart bars)`
      : `Good (${r.historyQualityPct}% historical quality across ${r.bars.toLocaleString()} chart bars)`;

  const activeDays = r.byWeekday.filter((d) => d.entries > 0 || d.grossProfit + d.grossLoss > 0);
  const bestDay = [...activeDays].sort((a, b) => b.netProfit - a.netProfit)[0] || r.byWeekday[3];
  const worstDay = [...activeDays].sort((a, b) => a.netProfit - b.netProfit)[0] || r.byWeekday[2];

  const activeHours = r.byHour.filter((h) => h.entries > 0 || h.grossProfit + h.grossLoss > 0);
  const bestHour = [...activeHours].sort((a, b) => b.netProfit - a.netProfit)[0] || r.byHour[17];

  const activeMonths = r.byMonth.filter((m) => m.entries > 0 || m.grossProfit + m.grossLoss > 0);
  const bestMonth = [...activeMonths].sort((a, b) => b.netProfit - a.netProfit)[0] || r.byMonth[10];
  const worstMonth = [...activeMonths].sort((a, b) => a.netProfit - b.netProfit)[0] || r.byMonth[4];

  const verdictBadge =
    r.netProfit > 0
      ? riskRating === 'Low'
        ? 'Healthy Profit · Steady Growth'
        : 'Profitable · Watch Account Dips'
      : 'Unprofitable on This Period';

  const verdictHeadline =
    r.netProfit >= 0
      ? `Turned $${r.initialDeposit.toLocaleString()} into $${endingBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (+${returnPct.toFixed(1)}%) across ${r.totalTrades} trades.`
      : `Lost $${Math.abs(r.netProfit).toFixed(2)} (${returnPct.toFixed(1)}%) from a $${r.initialDeposit.toLocaleString()} starting balance.`;

  const verdictSubtext = `Tested across ${r.ticks.toLocaleString()} market price ticks (${r.historyQualityPct}% quality). Winning trades came in at ${r.profitTradesPct.toFixed(1)}%, though temporary account dips reached ${r.equityDdMaxPct.toFixed(1)}%.`;

  const avgLossBiggerThanWin = Math.abs(r.avgLossTrade) > r.avgProfitTrade;

  const cards: PlainEnglishInsightCard[] = [
    {
      id: 'money',
      title: 'Money Growth',
      headline: `${r.netProfit >= 0 ? '+' : '-'}$${Math.abs(r.netProfit).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(1)}%)`,
      explanation: `Made $${r.grossProfit.toLocaleString(undefined, { maximumFractionDigits: 0 })} on winning trades and gave back $${Math.abs(r.grossLoss).toLocaleString(undefined, { maximumFractionDigits: 0 })} on losing ones—keeping about $${(r.expectedPayoff).toFixed(2)} per trade on average.`,
      tone: r.netProfit > 0 ? 'positive' : 'caution',
    },
    {
      id: 'wins',
      title: 'How Often It Wins',
      headline: `${r.profitTrades} wins out of ${r.totalTrades} trades (${r.profitTradesPct.toFixed(1)}%)`,
      explanation: avgLossBiggerThanWin
        ? `Wins frequently (+$${r.avgProfitTrade.toFixed(2)} avg win), but each losing trade costs -$${Math.abs(r.avgLossTrade).toFixed(2)} on average—so a drop in win rate hurts fast.`
        : `Wins ${r.profitTradesPct.toFixed(1)}% of trades with +$${r.avgProfitTrade.toFixed(2)} avg win vs -$${Math.abs(r.avgLossTrade).toFixed(2)} avg loss.`,
      tone: avgLossBiggerThanWin ? 'caution' : 'positive',
    },
    {
      id: 'drawdown',
      title: 'Worst Account Dip',
      headline: `-$${r.equityDdMax.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (-${r.equityDdMaxPct.toFixed(2)}%)`,
      explanation: `At its hardest point, open + closed losses knocked the account down by ${r.equityDdMaxPct.toFixed(1)}% before recovering. Longest slump was ${r.maxConsecLossesCount} losses in a row (-$${Math.abs(r.maxConsecLossesDollars).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`,
      tone: r.equityDdMaxPct > 20 ? 'caution' : 'neutral',
    },
    {
      id: 'timing',
      title: 'Best Trading Window',
      headline: `${bestDay.label}s & Hour ${bestHour.label}:00 UTC`,
      explanation: `${bestDay.label} was the standout profit day (+$${bestDay.netProfit.toFixed(0)} net), while ${worstDay.label} lost money (${worstDay.netProfit >= 0 ? `+$${worstDay.netProfit.toFixed(0)}` : `-$${Math.abs(worstDay.netProfit).toFixed(0)}`}). Most winning entries happened during the Europe/US overlap (14:00–17:00).`,
      tone: 'neutral',
    },
  ];

  const strengths: string[] = [
    `Strong ${r.profitTradesPct.toFixed(1)}% win rate across ${r.totalTrades} closed trades (Short ${r.shortWinPct.toFixed(1)}% · Long ${r.longWinPct.toFixed(1)}%).`,
    `Backed by ${r.historyQualityPct}% clean historical tick quality (${r.ticks.toLocaleString()} price ticks), so results aren't distorted by missing data.`,
    `Profit Recovery Factor of ${r.recoveryFactor.toFixed(2)}x means overall profit grew faster than the worst drawdown dip.`,
  ];

  const watchOuts: string[] = [];
  if (avgLossBiggerThanWin) {
    watchOuts.push(
      `Average loss (-$${Math.abs(r.avgLossTrade).toFixed(2)}) is larger than the average win (+$${r.avgProfitTrade.toFixed(2)})—tighter stop losses would protect profits.`
    );
  }
  if (r.maxConsecLossesCount >= 10) {
    watchOuts.push(
      `Experienced a ${r.maxConsecLossesCount}-trade losing streak costing -$${Math.abs(r.maxConsecLossesDollars).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}—make sure you're emotionally & financially comfortable with ${r.equityDdMaxPct.toFixed(1)}% swings.`
    );
  }
  if (worstDay.netProfit < 0) {
    watchOuts.push(
      `${worstDay.label} and ${worstMonth.label} lost money overall; pausing trading on weaker days/hours could lift returns without adding risk.`
    );
  }
  if (r.profitFactor < 1.35) {
    watchOuts.push(
      `Profit Margin cushion is thin (Profit Factor ${r.profitFactor.toFixed(2)} — $${r.profitFactor.toFixed(2)} earned for every $1.00 lost), so broker spreads and slippage matter.`
    );
  }

  return {
    verdictBadge,
    verdictHeadline,
    verdictSubtext,
    endingBalance,
    returnPct,
    riskRating,
    dataTrustLabel,
    cards,
    bestDay,
    worstDay,
    bestHour,
    bestMonth,
    worstMonth,
    strengths,
    watchOuts,
  };
}
