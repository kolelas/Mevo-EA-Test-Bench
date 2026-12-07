import {
  AnalyticsMetricValidity,
  BacktestAnalytics,
  BacktestConfig,
  BacktestLogEntry,
  BacktestResult,
  Bar,
  DataQualitySummary,
  DatasetInfo,
  DirectionBreakdown,
  EquityPoint,
  ExecutionBackendMode,
  MEVO_APP_VERSION,
  ModellingMode,
  MonthlyReturn,
  OptimizationAlgorithm,
  OptimizationCriterion,
  OptimisationAxis,
  OptimisationRun,
  OptimisationSearchOptions,
  OptimisationSearchSummary,
  StrategyDefinition,
  StrategyParamValue,
  TestingLoopCheckpoint,
  TickRecord,
  Timeframe,
  TradeRecord,
} from '../types/quant';
import {
  aggregateTicksToBars,
  computeTicksFingerprint,
  synthesizeTicksFromBars,
  TIMEFRAME_MS,
} from './marketData';
import {
  createIndicatorCache,
  detectGridBotSpec,
  evaluateMql5StrategyBars,
  getModellingLabel,
  IndicatorCache,
  modellingToSimulationMode,
  resolveModellingMode,
} from './mt5Bridge';
import { evaluatePineStrategyBars } from './pineRuntime';
import { sanitizeParamsToStrategy } from './genericOptimiser';
import {
  computeAdvancedQuantStats,
  computeBarReturnSeries,
  computeDeflatedSharpeRatio,
  estimatePboFromTrialCurves,
  periodsPerYearForTimeframe,
} from './statistics';
import { analyzeMarketRegimes } from './regimes';
import {
  computeOvernightSwapUsd,
  computePriceDeltaToUsd,
  computeRequiredMarginUsd,
  evaluateBarGapOrTriggerExit,
  resolveInstrumentSpec,
  summarizeGridExposure,
} from './executionModel';
import { computeConfigFingerprint } from './workspaceHelpers';
import {
  attachRunTraceability,
  clampBigIntToNumber,
  computeBigIntCombinationSpace,
  computeConfigSpaceHash,
  createTestRunId,
  decodeMixedRadixCandidate,
  DEFAULT_TIME_BUDGET_MS,
  extractBestRunsByCriteria,
  finalizeCheckpoint,
  resolveAlgorithmSearchMode,
  resolveDatasetId,
  resolveDatasetVersion,
  resolveLoopTerminalStatus,
  validateAndMigrateCheckpoint,
} from './testingLoop';

interface OpenPosition {
  direction: 'long' | 'short';
  entryTime: number;
  entryPrice: number;
  volume: number;
  sl: number | null;
  tp: number | null;
  entryBarIndex: number;
  commissionOpen: number;
  slippageOpen: number;
  spreadCost: number;
  maeUsd: number;
  mfeUsd: number;
}

function calcDirectionStats(trades: TradeRecord[]): DirectionBreakdown {
  if (trades.length === 0) {
    return { trades: 0, winRate: 0, netProfit: 0, profitFactor: 0, avgTrade: 0 };
  }
  let wins = 0;
  let gp = 0;
  let gl = 0;
  let net = 0;
  for (const t of trades) {
    net += t.netPnl;
    if (t.netPnl > 0) {
      wins++;
      gp += t.netPnl;
    } else if (t.netPnl < 0) {
      gl += Math.abs(t.netPnl);
    }
  }
  return {
    trades: trades.length,
    winRate: (wins / trades.length) * 100,
    netProfit: net,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? 99.99 : 0,
    avgTrade: net / trades.length,
  };
}

function calcBarSharpe(barReturns: number[], periodsPerYear: number): number {
  const finite = barReturns.filter(Number.isFinite);
  if (finite.length < 2 || !Number.isFinite(periodsPerYear) || periodsPerYear <= 0) return 0;
  const mean = finite.reduce((a, b) => a + b, 0) / finite.length;
  const variance =
    finite.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (finite.length - 1);
  const std = Math.sqrt(variance);
  if (!Number.isFinite(std) || std <= 1e-12) return 0;
  const sr = (mean / std) * Math.sqrt(periodsPerYear);
  return Number.isFinite(sr) ? sr : 0;
}

export function computeBacktestAnalytics(
  trades: TradeRecord[],
  equityCurve: EquityPoint[],
  initialCapital: number,
  bars: Bar[],
  strategyCode: string,
  timeframe: Timeframe = 'H1',
  is24x7 = false,
  trialCount = 1
): BacktestAnalytics {
  const safeInitialCapital =
    Number.isFinite(initialCapital) && initialCapital > 0 ? initialCapital : 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netProfit = 0;
  let winningTrades = 0;
  let losingTrades = 0;
  let totalCommission = 0;
  let totalSlippage = 0;
  let totalSpreadCost = 0;
  let totalSwapCost = 0;
  let totalHoldingMinutes = 0;

  let curConsecWin = 0;
  let curConsecLoss = 0;
  let maxConsecutiveWins = 0;
  let maxConsecutiveLosses = 0;

  for (const t of trades) {
    const pnl = Number.isFinite(t.netPnl) ? t.netPnl : 0;
    netProfit += pnl;
    totalCommission += Number.isFinite(t.commission) ? t.commission : 0;
    totalSlippage += Number.isFinite(t.slippageCost) ? t.slippageCost : 0;
    totalSpreadCost += Number.isFinite(t.spreadCost) ? t.spreadCost : 0;
    totalSwapCost += Number.isFinite(t.swapCost) ? (t.swapCost ?? 0) : 0;
    totalHoldingMinutes += Number.isFinite(t.holdingMinutes) ? t.holdingMinutes : 0;

    if (pnl > 0) {
      winningTrades++;
      grossProfit += pnl;
      curConsecWin++;
      curConsecLoss = 0;
      if (curConsecWin > maxConsecutiveWins) maxConsecutiveWins = curConsecWin;
    } else if (pnl < 0) {
      losingTrades++;
      grossLoss += Math.abs(pnl);
      curConsecLoss++;
      curConsecWin = 0;
      if (curConsecLoss > maxConsecutiveLosses) maxConsecutiveLosses = curConsecLoss;
    }
  }

  let peakEquity = safeInitialCapital;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  let ddStartIdx = 0;
  let maxDrawdownDurationBars = 0;

  for (let i = 0; i < equityCurve.length; i++) {
    const pt = equityCurve[i];
    if (!Number.isFinite(pt.equity)) continue;
    if (pt.equity >= peakEquity) {
      peakEquity = pt.equity;
      ddStartIdx = i;
    } else {
      const ddAbs = peakEquity - pt.equity;
      const ddPct = peakEquity > 0 ? (ddAbs / peakEquity) * 100 : 0;
      if (ddAbs > maxDrawdown) maxDrawdown = ddAbs;
      if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
      const dur = i - ddStartIdx;
      if (dur > maxDrawdownDurationBars) maxDrawdownDurationBars = dur;
    }
  }

  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? (winningTrades / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99.99 : 0;
  const avgWin = winningTrades > 0 ? grossProfit / winningTrades : 0;
  const avgLoss = losingTrades > 0 ? grossLoss / losingTrades : 0;
  const expectancy = totalTrades > 0 ? netProfit / totalTrades : 0;

  const spanDays =
    bars.length >= 2
      ? Math.max(1, (bars[bars.length - 1].time - bars[0].time) / 86_400_000)
      : 1;
  const avgTradesPerDay = totalTrades / spanDays;

  // Monthly returns
  const monthMap = new Map<string, { trades: number; netProfit: number }>();
  for (const t of trades) {
    const d = new Date(t.exitTime);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const prev = monthMap.get(key) || { trades: 0, netProfit: 0 };
    monthMap.set(key, { trades: prev.trades + 1, netProfit: prev.netProfit + t.netPnl });
  }
  const monthlyReturns: MonthlyReturn[] = Array.from(monthMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, data]) => ({
      month,
      trades: data.trades,
      netProfit: data.netProfit,
      returnPct: initialCapital > 0 ? (data.netProfit / initialCapital) * 100 : 0,
    }));

  // Walk-forward split: 70% In-Sample, 30% Out-of-Sample
  const splitTime =
    bars.length > 0 ? bars[Math.floor(bars.length * 0.7)].time : Date.now();
  const isTrades = trades.filter((t) => t.exitTime <= splitTime);
  const oosTrades = trades.filter((t) => t.exitTime > splitTime);

  const lookAheadWarning =
    strategyCode.includes('lookahead_on') || strategyCode.includes('request.security');
  const repaintingRisk: 'low' | 'moderate' | 'high' = lookAheadWarning
    ? 'high'
    : strategyCode.includes('calc_on_every_tick')
      ? 'moderate'
      : 'low';

  const notes: string[] = [
    `In-sample window covers 70% of bars (${isTrades.length} trades); Out-of-sample validates remaining 30% (${oosTrades.length} trades).`,
    lookAheadWarning
      ? 'Detected multi-timeframe security call; verify lookahead_off is enforced.'
      : 'No lookahead_on directives detected in strategy source.',
  ];

  const periodsPerYear = periodsPerYearForTimeframe(timeframe, is24x7);
  const splitIdx = Math.floor(equityCurve.length * 0.7);
  const isBarReturns = computeBarReturnSeries(equityCurve.slice(0, Math.max(2, splitIdx)));
  const oosBarReturns = computeBarReturnSeries(equityCurve.slice(Math.max(0, splitIdx - 1)));

  const advancedStats = computeAdvancedQuantStats(
    trades,
    equityCurve,
    safeInitialCapital,
    timeframe,
    is24x7,
    trialCount
  );
  const regimeAnalysis = analyzeMarketRegimes(bars, trades);

  const finiteBarReturns = computeBarReturnSeries(equityCurve);
  const hasStdBar = advancedStats.barReturnStdDevPct > 1e-9 && finiteBarReturns.length >= 2;
  const hasDownside = finiteBarReturns.some((r) => r < 0) && finiteBarReturns.length >= 2;
  const undefinedReasons: string[] = [];
  const profitFactorDefined = grossLoss > 0;
  if (!profitFactorDefined) {
    undefinedReasons.push(
      totalTrades === 0
        ? 'Profit Factor undefined (0 closed trades; bounded numeric value 0).'
        : 'Profit Factor undefined (zero gross loss; capped numeric display).'
    );
  }
  const sharpeDefined = hasStdBar;
  if (!sharpeDefined) {
    undefinedReasons.push('Sharpe Ratio undefined (fewer than 2 bars or zero return dispersion).');
  }
  const sortinoDefined = hasDownside;
  if (!sortinoDefined) {
    undefinedReasons.push('Sortino Ratio undefined (zero negative-return bar periods).');
  }
  const calmarDefined = maxDrawdownPct > 0 && finiteBarReturns.length >= 5;
  if (!calmarDefined) {
    undefinedReasons.push('Calmar Ratio undefined (zero max drawdown % or fewer than 5 return bars).');
  }
  const recoveryFactorDefined = maxDrawdown > 0;
  if (!recoveryFactorDefined) {
    undefinedReasons.push('Recovery Factor undefined (zero peak-to-trough dollar drawdown).');
  }
  const metricValidity: AnalyticsMetricValidity = {
    profitFactorDefined,
    sharpeDefined,
    sortinoDefined,
    calmarDefined,
    recoveryFactorDefined,
    undefinedReasons,
  };
  if (undefinedReasons.length > 0) {
    advancedStats.methodologyNotes = [...advancedStats.methodologyNotes, ...undefinedReasons];
  }

  return {
    netProfit,
    netProfitPct: safeInitialCapital > 0 ? (netProfit / safeInitialCapital) * 100 : 0,
    grossProfit,
    grossLoss,
    maxDrawdown,
    maxDrawdownPct,
    maxDrawdownDurationBars,
    winRate,
    profitFactor,
    totalTrades,
    winningTrades,
    losingTrades,
    avgTradesPerDay,
    avgWin,
    avgLoss,
    expectancy,
    sharpeRatio: advancedStats.sharpeBarAnnualized,
    sortinoRatio: advancedStats.sortinoBarAnnualized,
    maxConsecutiveWins,
    maxConsecutiveLosses,
    avgHoldingMinutes: totalTrades > 0 ? totalHoldingMinutes / totalTrades : 0,
    longPerformance: calcDirectionStats(trades.filter((t) => t.direction === 'long')),
    shortPerformance: calcDirectionStats(trades.filter((t) => t.direction === 'short')),
    totalCommission,
    totalSlippage,
    totalSpreadCost,
    totalSwapCost: Number(totalSwapCost.toFixed(2)),
    monthlyReturns,
    walkForward: {
      inSampleTrades: isTrades.length,
      inSampleNetProfit: isTrades.reduce((s, t) => s + t.netPnl, 0),
      inSampleSharpe: Number(calcBarSharpe(isBarReturns, periodsPerYear).toFixed(3)),
      outOfSampleTrades: oosTrades.length,
      outOfSampleNetProfit: oosTrades.reduce((s, t) => s + t.netPnl, 0),
      outOfSampleSharpe: Number(calcBarSharpe(oosBarReturns, periodsPerYear).toFixed(3)),
      lookAheadWarning,
      repaintingRisk,
      notes,
    },
    advancedStats,
    regimeAnalysis,
    metricValidity,
  };
}

function buildResultDataQualitySummary(
  dataset: DatasetInfo,
  ticks: TickRecord[]
): DataQualitySummary {
  if (dataset.dataQualityReport) {
    return dataset.dataQualityReport;
  }
  const accepted = ticks.length;
  const duplicates = dataset.duplicatesRemoved || 0;
  return {
    datasetSource: dataset.provider,
    recordsReceived: accepted + duplicates,
    recordsAccepted: accepted,
    recordsRejected: duplicates,
    recordsNormalized: 0,
    headerSkipped: false,
    rejectionReasons: {
      malformedRow: 0,
      invalidTimestamp: 0,
      invalidQuote: 0,
      crossedSpread: 0,
      duplicate: duplicates,
    },
    validationWarnings: dataset.isSynthetic
      ? ['Synthetic sandbox tick generator active (non-historical development dataset).']
      : dataset.gapsDetected > 0
        ? [`Detected ${dataset.gapsDetected} timestamp gap(s) in dataset.`]
        : [],
    fingerprint: computeTicksFingerprint(ticks),
    validatedAtUtc: new Date().toISOString(),
  };
}

export interface BarAskBounds {
  minAsk: number;
  maxAsk: number;
}

export function runBacktest(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  config: BacktestConfig,
  precomputedBars?: Bar[],
  precomputedTicksByBar?: Map<number, TickRecord[]>,
  precomputedAskBounds?: Map<number, BarAskBounds>,
  skipLogs = false,
  indicatorCache?: IndicatorCache,
  evalWindow?: { startTs: number; endTs: number }
): BacktestResult {
  const startWall = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const logs: BacktestLogEntry[] = [];
  const nowIso = skipLogs ? '' : new Date().toISOString();
  const modelling: ModellingMode = resolveModellingMode(config);
  const modellingLabel = getModellingLabel(modelling);
  const cleanParams = sanitizeParamsToStrategy(strategy, config.params);
  const normalizedConfig: BacktestConfig = {
    ...config,
    params: cleanParams,
    modellingMode: modelling,
    simulationMode: modellingToSimulationMode(modelling),
  };

  const spec = resolveInstrumentSpec(dataset);
  const is24x7 = dataset.assetClass === 'Crypto';
  const periodsPerYear = periodsPerYearForTimeframe(normalizedConfig.timeframe, is24x7);

  if (!skipLogs) {
    logs.push({
      timestamp: nowIso,
      level: 'info',
      message: `Initialized ${
        normalizedConfig.engine === 'pine'
          ? 'PineTS Deterministic Subset'
          : 'TS Research Approximation (MQL5 Proxy)'
      } for ${normalizedConfig.symbol} (${normalizedConfig.timeframe}) · Data: ${
        dataset.isSynthetic ? 'SYNTHETIC SANDBOX' : dataset.provider
      } · Modelling: ${modellingLabel}.`,
    });
  }

  const bars = precomputedBars ?? aggregateTicksToBars(ticks, normalizedConfig.timeframe);
  if (!skipLogs && bars.length < 30) {
    logs.push({
      timestamp: nowIso,
      level: 'warn',
      message: `Only ${bars.length} bars formed for ${normalizedConfig.timeframe}; consider a lower timeframe or wider date range.`,
    });
  }

  // Group ticks by bar bucket for Real Ticks or synthesized Every Tick mode
  const tfMs = TIMEFRAME_MS[normalizedConfig.timeframe];
  let ticksByBar = precomputedTicksByBar;
  if (!ticksByBar) {
    ticksByBar = new Map<number, TickRecord[]>();
    if (modelling === 'real_ticks') {
      for (const t of ticks) {
        const bucket = Math.floor(t.timestampUtc / tfMs) * tfMs;
        let arr = ticksByBar.get(bucket);
        if (!arr) {
          arr = [];
          ticksByBar.set(bucket, arr);
        }
        arr.push(t);
      }
    } else if (modelling === 'every_tick') {
      const synthSpread = normalizedConfig.spreadPips * dataset.pipSize;
      const synthTicks = synthesizeTicksFromBars(
        bars,
        normalizedConfig.symbol,
        dataset.provider,
        synthSpread
      );
      for (const t of synthTicks) {
        const bucket = Math.floor(t.timestampUtc / tfMs) * tfMs;
        let arr = ticksByBar.get(bucket);
        if (!arr) {
          arr = [];
          ticksByBar.set(bucket, arr);
        }
        arr.push(t);
      }
    }
  }

  const gridSpec =
    normalizedConfig.engine === 'mt5'
      ? detectGridBotSpec(strategy.name, strategy.code, cleanParams, dataset.pipSize)
      : null;

  const evalResult =
    gridSpec && gridSpec.isGridBot && !gridSpec.useTrendFilter && skipLogs
      ? {
          supported: true,
          signals: [] as ('long' | 'short' | 'close' | 'none')[],
          slPrices: [] as (number | null)[],
          tpPrices: [] as (number | null)[],
          indicators: [],
        }
      : normalizedConfig.engine === 'pine'
        ? evaluatePineStrategyBars(strategy.code, bars, normalizedConfig.params)
        : evaluateMql5StrategyBars(strategy.code, bars, normalizedConfig.params, indicatorCache);

  // Honest execution gate for unsupported Pine Script features (no silent EMA crossover substitution)
  if (normalizedConfig.engine === 'pine' && 'supported' in evalResult && evalResult.supported === false) {
    const reason =
      evalResult.unsupportedReason ||
      'Pine script relies on features outside the deterministic subset.';
    if (!skipLogs) {
      logs.push({
        timestamp: nowIso,
        level: 'error',
        message: `Execution blocked: ${reason}`,
      });
    }
    const emptyAnalytics = computeBacktestAnalytics(
      [],
      [],
      config.initialCapital,
      bars,
      strategy.code,
      normalizedConfig.timeframe,
      is24x7
    );
    const endWall = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      id: skipLogs ? 'OPT-UNSUPPORTED' : `BT-BLOCKED-${Date.now().toString(36).toUpperCase()}`,
      createdAt: skipLogs ? '' : new Date().toISOString(),
      config: normalizedConfig,
      engineVersion: 'PineTS Subset Gate (Unsupported Syntax)',
      executionBackend: 'pine_unsupported',
      executed: false,
      nonExecutionReason: reason,
      provenanceType: dataset.provenanceType,
      isSyntheticData: dataset.isSynthetic,
      dataQuality: {
        provider: dataset.provider,
        totalTicksProcessed: ticks.length,
        validTicksPct: dataset.qualityScore,
        gapsDetected: dataset.gapsDetected,
        duplicatesRemoved: dataset.duplicatesRemoved,
        isIncomplete: dataset.isIncomplete,
        summary: skipLogs ? undefined : buildResultDataQualitySummary(dataset, ticks),
      },
      bars,
      trades: [],
      equityCurve: bars.map((b) => ({
        time: b.time,
        balance: config.initialCapital,
        equity: config.initialCapital,
        drawdownAbs: 0,
        drawdownPct: 0,
      })),
      indicators: [],
      analytics: emptyAnalytics,
      executionTimeMs: Math.max(1, Math.round(endWall - startWall)),
      logs,
    };
  }

  const trades: TradeRecord[] = [];
  const equityCurve: EquityPoint[] = [];

  const referenceMid = bars[0]?.close || dataset.basePrice || 1;
  const priceToUsd = (priceDiff: number, lots: number, refPrice = referenceMid) =>
    computePriceDeltaToUsd(priceDiff, lots, refPrice, spec, normalizedConfig.symbol);

  const slippagePrice = config.slippagePips * dataset.pipSize;
  const configuredSpreadPrice = config.spreadPips * dataset.pipSize;

  let balance = config.initialCapital;
  let peakEquity = config.initialCapital;
  let prevBarEquity = config.initialCapital;
  let fastMaxDrawdown = 0;
  let fastMaxDrawdownPct = 0;
  let fastDdStartIdx = 0;
  let fastMaxDdDur = 0;

  let fastTrades = 0;
  let fastWinTrades = 0;
  let fastLossTrades = 0;
  let fastGrossProfit = 0;
  let fastGrossLoss = 0;
  let fastNetProfit = 0;
  let fastBestTradePnl = 0;
  let fastSwapCost = 0;
  const fastBarReturns: number[] = [];

  let maxBasketLayers = 0;
  let maxOpenLots = 0;
  let maxMarginUsedUsd = 0;
  let stopOutEvents = 0;

  let openPos: OpenPosition | null = null;
  let gridPositions: OpenPosition[] = [];
  let gridDir: 'long' | 'short' | null = null;
  let tradeSeq = 1;

  const closePosition = (
    pos: OpenPosition,
    exitPrice: number,
    exitTime: number,
    exitBarIndex: number,
    reason: TradeRecord['exitReason']
  ) => {
    const rawDiff =
      pos.direction === 'long' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
    const grossPnl = priceToUsd(rawDiff, pos.volume, exitPrice);
    const commissionClose = config.commissionPerLot * pos.volume * 0.5;
    const totalComm = pos.commissionOpen + commissionClose;
    const exitSlipApplied = reason === 'take_profit' || reason === 'end_of_test' ? 0 : slippagePrice;
    const slippageClose = priceToUsd(exitSlipApplied, pos.volume, exitPrice);
    const totalSlip = pos.slippageOpen + slippageClose;
    const swapCost = computeOvernightSwapUsd(
      pos.entryTime,
      exitTime,
      pos.direction,
      pos.volume,
      spec,
      is24x7,
      exitPrice,
      normalizedConfig.symbol
    );
    // Entry and exit fill prices already include entry/exit slippage shifts;
    // deducting totalSlip again would charge slippage twice.
    const netPnl = grossPnl - totalComm - swapCost;

    const prevBalance = balance;
    balance += netPnl;
    const returnPct = prevBalance > 0 ? (netPnl / prevBalance) * 100 : 0;

    if (skipLogs) {
      fastTrades++;
      fastNetProfit += netPnl;
      fastSwapCost += swapCost;
      if (netPnl > fastBestTradePnl) fastBestTradePnl = netPnl;
      if (netPnl > 0) {
        fastWinTrades++;
        fastGrossProfit += netPnl;
      } else if (netPnl < 0) {
        fastLossTrades++;
        fastGrossLoss += Math.abs(netPnl);
      }
      return;
    }

    const maePct = prevBalance > 0 ? Number(((pos.maeUsd / prevBalance) * 100).toFixed(3)) : 0;
    const mfePct = prevBalance > 0 ? Number(((pos.mfeUsd / prevBalance) * 100).toFixed(3)) : 0;

    trades.push({
      id: `T-${String(tradeSeq++).padStart(4, '0')}`,
      direction: pos.direction,
      entryTime: pos.entryTime,
      exitTime,
      entryPrice: pos.entryPrice,
      exitPrice,
      volume: pos.volume,
      sl: pos.sl,
      tp: pos.tp,
      grossPnl,
      commission: totalComm,
      slippageCost: totalSlip,
      spreadCost: pos.spreadCost,
      swapCost,
      netPnl,
      returnPct,
      holdingBars: Math.max(1, exitBarIndex - pos.entryBarIndex),
      holdingMinutes: Math.max(1, Math.round((exitTime - pos.entryTime) / 60_000)),
      maeUsd: Number(pos.maeUsd.toFixed(2)),
      mfeUsd: Number(pos.mfeUsd.toFixed(2)),
      maePct,
      mfePct,
      exitReason: reason,
      entryBarIndex: pos.entryBarIndex,
      exitBarIndex,
      comment:
        reason === 'stop_loss'
          ? 'Stop Loss Hit'
          : reason === 'take_profit'
            ? 'Take Profit Hit'
            : reason === 'stop_out'
              ? 'Margin Stop-Out Liquidation'
              : reason === 'end_of_test'
                ? 'End of Horizon'
                : 'Signal Reversal',
    });
  };

  if (gridSpec && gridSpec.isGridBot && (gridSpec.allowLong || gridSpec.allowShort)) {
    const stepPrice = gridSpec.gridStepPips * dataset.pipSize;
    const tpDist = gridSpec.basketTpPips * dataset.pipSize;
    const slDist = gridSpec.basketSlPips > 0 ? gridSpec.basketSlPips * dataset.pipSize : 0;
    const warmup = evalWindow ? 0 : Math.min(bars.length > 30 ? 20 : 2, bars.length);

    const openGridLayer = (dir: 'long' | 'short', price: number, time: number, barIdx: number, spreadUsed: number) => {
      const layerIdx = gridPositions.length;
      const layerLot = Number((config.lotSize * Math.pow(gridSpec.lotMultiplier, layerIdx)).toFixed(2));
      const entryPrice =
        dir === 'long' ? price + spreadUsed + slippagePrice : price - slippagePrice;
      const commOpen = config.commissionPerLot * layerLot * 0.5;
      const slipOpen = priceToUsd(slippagePrice, layerLot, entryPrice);
      const spreadCost = priceToUsd(spreadUsed, layerLot, entryPrice);
      gridPositions.push({
        direction: dir,
        entryTime: time,
        entryPrice,
        volume: Math.max(0.01, layerLot),
        sl: null,
        tp: null,
        entryBarIndex: barIdx,
        commissionOpen: commOpen,
        slippageOpen: slipOpen,
        spreadCost,
        maeUsd: 0,
        mfeUsd: 0,
      });
    };

    const closeAllGrid = (exitBid: number, spreadUsed: number, time: number, barIdx: number, reason: TradeRecord['exitReason']) => {
      const exitSlip = reason === 'take_profit' || reason === 'end_of_test' ? 0 : slippagePrice;
      for (const pos of gridPositions) {
        const fill = pos.direction === 'long' ? exitBid - exitSlip : exitBid + spreadUsed + exitSlip;
        closePosition(pos, fill, time, barIdx, reason);
      }
      gridPositions = [];
      gridDir = null;
    };

    for (let i = warmup; i < bars.length; i++) {
      const bar = bars[i];
      const inScoreWindow =
        !evalWindow || (bar.time >= evalWindow.startTs && bar.time <= evalWindow.endTs);
      if (evalWindow && bar.time < evalWindow.startTs) {
        continue;
      }
      const spreadUsed =
        modelling === 'real_ticks' && bar.avgSpread > 0 ? bar.avgSpread : configuredSpreadPrice;

      // 1. Check basket TP / SL and grid layering on intrabar price path (with gap fills)
      if (gridPositions.length > 0 && gridDir) {
        let totalVol = 0;
        let weightedSum = 0;
        const deepestEntry = gridPositions[gridPositions.length - 1].entryPrice;
        for (const p of gridPositions) {
          totalVol += p.volume;
          weightedSum += p.entryPrice * p.volume;
          const favPrice = p.direction === 'long' ? bar.high : bar.low + spreadUsed;
          const advPrice = p.direction === 'long' ? bar.low : bar.high + spreadUsed;
          const favUsd = priceToUsd(
            p.direction === 'long' ? favPrice - p.entryPrice : p.entryPrice - favPrice,
            p.volume,
            favPrice
          );
          const advUsd = priceToUsd(
            p.direction === 'long' ? p.entryPrice - advPrice : advPrice - p.entryPrice,
            p.volume,
            advPrice
          );
          if (favUsd > p.mfeUsd) p.mfeUsd = favUsd;
          if (advUsd > p.maeUsd) p.maeUsd = advUsd;
        }
        const avgEntry = weightedSum / Math.max(0.01, totalVol);
        const tpPrice = gridDir === 'long' ? avgEntry + tpDist : avgEntry - tpDist;
        const slPrice =
          slDist > 0
            ? gridDir === 'long'
              ? gridPositions[0].entryPrice - slDist
              : gridPositions[0].entryPrice + slDist
            : null;

        const gapOrTrigger = evaluateBarGapOrTriggerExit(
          gridDir,
          {
            open: gridDir === 'long' ? bar.open : bar.open + spreadUsed,
            high: gridDir === 'long' ? bar.high : bar.high + spreadUsed,
            low: gridDir === 'long' ? bar.low : bar.low + spreadUsed,
          },
          slPrice,
          tpPrice
        );

        if (gapOrTrigger) {
          // For short baskets, gapOrTrigger.exitPrice is an Ask quote; convert back to Bid before closeAllGrid adds spreadUsed.
          const exitBid =
            gridDir === 'short' ? gapOrTrigger.exitPrice - spreadUsed : gapOrTrigger.exitPrice;
          closeAllGrid(exitBid, spreadUsed, bar.time, i, gapOrTrigger.reason);
        } else if (gridPositions.length < gridSpec.maxOrders) {
          if (gridDir === 'long' && bar.low <= deepestEntry - stepPrice) {
            const trigger = Math.min(bar.open, deepestEntry - stepPrice);
            openGridLayer('long', trigger, bar.time, i, spreadUsed);
          } else if (gridDir === 'short' && bar.high >= deepestEntry + stepPrice) {
            const trigger = Math.max(bar.open, deepestEntry + stepPrice);
            openGridLayer('short', trigger, bar.time, i, spreadUsed);
          }
        }
      }

      // 2. Open initial basket when flat (only if margin allows and inside evalWindow)
      if (gridPositions.length === 0 && balance > 0 && inScoreWindow) {
        const sig = evalResult.signals[i];
        let nextDir: 'long' | 'short' | null = null;
        if (sig === 'long' && gridSpec.allowLong) nextDir = 'long';
        else if (sig === 'short' && gridSpec.allowShort) nextDir = 'short';
        else if (!gridSpec.useTrendFilter) {
          const prevClose = bars[i - 1]?.close ?? bar.open;
          if (bar.close <= prevClose && gridSpec.allowLong) nextDir = 'long';
          else if (bar.close > prevClose && gridSpec.allowShort) nextDir = 'short';
          else if (gridSpec.allowLong) nextDir = 'long';
          else if (gridSpec.allowShort) nextDir = 'short';
        }
        if (nextDir) {
          gridDir = nextDir;
          const entryBase = modelling === 'open_prices' ? bar.open : bar.close;
          openGridLayer(nextDir, entryBase, bar.time, i, spreadUsed);
        }
      }

      // 3. Mark-to-market floating basket drawdown & margin stop-out enforcement
      let unrealized = 0;
      let openLots = 0;
      let usedMargin = 0;
      for (const p of gridPositions) {
        const execExitQuote = p.direction === 'long' ? bar.close : bar.close + spreadUsed;
        const diff = p.direction === 'long' ? execExitQuote - p.entryPrice : p.entryPrice - execExitQuote;
        unrealized += priceToUsd(diff, p.volume, execExitQuote);
        openLots += p.volume;
        usedMargin += computeRequiredMarginUsd(p.volume, bar.close, spec, normalizedConfig.symbol);
      }
      if (gridPositions.length > maxBasketLayers) maxBasketLayers = gridPositions.length;
      if (openLots > maxOpenLots) maxOpenLots = openLots;
      if (usedMargin > maxMarginUsedUsd) maxMarginUsedUsd = usedMargin;

      let equity = balance + unrealized;
      if (gridPositions.length > 0 && usedMargin > 0 && (equity / usedMargin) * 100 <= spec.stopOutLevelPct) {
        stopOutEvents++;
        closeAllGrid(bar.close, spreadUsed, bar.time, i, 'stop_out');
        equity = balance;
      }

      if (prevBarEquity > 0) {
        fastBarReturns.push((equity - prevBarEquity) / prevBarEquity);
      }
      prevBarEquity = equity;

      if (equity >= peakEquity) {
        peakEquity = equity;
        fastDdStartIdx = i;
      } else {
        const ddAbs = peakEquity - equity;
        const ddPct = peakEquity > 0 ? (ddAbs / peakEquity) * 100 : 0;
        if (ddAbs > fastMaxDrawdown) fastMaxDrawdown = ddAbs;
        if (ddPct > fastMaxDrawdownPct) fastMaxDrawdownPct = ddPct;
        const dur = i - fastDdStartIdx;
        if (dur > fastMaxDdDur) fastMaxDdDur = dur;
      }
      if (!skipLogs) {
        const ddAbs = Math.max(0, peakEquity - equity);
        const ddPct = peakEquity > 0 ? (ddAbs / peakEquity) * 100 : 0;
        equityCurve.push({ time: bar.time, balance, equity, drawdownAbs: ddAbs, drawdownPct: ddPct });
      }
    }

    if (gridPositions.length > 0 && bars.length > 0) {
      const lastBar = bars[bars.length - 1];
      const spreadUsed =
        modelling === 'real_ticks' && lastBar.avgSpread > 0 ? lastBar.avgSpread : configuredSpreadPrice;
      closeAllGrid(lastBar.close, spreadUsed, lastBar.time, bars.length - 1, 'end_of_test');
      if (balance >= peakEquity) {
        peakEquity = balance;
      } else {
        const ddAbsFinal = peakEquity - balance;
        const ddPctFinal = peakEquity > 0 ? (ddAbsFinal / peakEquity) * 100 : 0;
        if (ddAbsFinal > fastMaxDrawdown) fastMaxDrawdown = ddAbsFinal;
        if (ddPctFinal > fastMaxDrawdownPct) fastMaxDrawdownPct = ddPctFinal;
      }
      if (!skipLogs && equityCurve.length > 0) {
        const lastPt = equityCurve[equityCurve.length - 1];
        const ddAbsFinal = Math.max(0, peakEquity - balance);
        const ddPctFinal = peakEquity > 0 ? (ddAbsFinal / peakEquity) * 100 : 0;
        lastPt.balance = balance;
        lastPt.equity = balance;
        lastPt.drawdownAbs = ddAbsFinal;
        lastPt.drawdownPct = ddPctFinal;
      }
    }
  } else {
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (evalWindow && bar.time < evalWindow.startTs) {
        continue;
      }
      const inScoreWindow =
        !evalWindow || (bar.time >= evalWindow.startTs && bar.time <= evalWindow.endTs);
      const spreadUsed =
        modelling === 'real_ticks' && bar.avgSpread > 0
          ? bar.avgSpread
          : configuredSpreadPrice;

      // 1. Intrabar MAE/MFE + Gap-Fill + SL/TP checking using executable Bid (long) / Ask (short)
      if (openPos) {
        const favPrice = openPos.direction === 'long' ? bar.high : bar.low + spreadUsed;
        const advPrice = openPos.direction === 'long' ? bar.low : bar.high + spreadUsed;
        const favUsd = priceToUsd(
          openPos.direction === 'long' ? favPrice - openPos.entryPrice : openPos.entryPrice - favPrice,
          openPos.volume,
          favPrice
        );
        const advUsd = priceToUsd(
          openPos.direction === 'long' ? openPos.entryPrice - advPrice : advPrice - openPos.entryPrice,
          openPos.volume,
          advPrice
        );
        if (favUsd > openPos.mfeUsd) openPos.mfeUsd = favUsd;
        if (advUsd > openPos.maeUsd) openPos.maeUsd = advUsd;

        const execOpenQuote = openPos.direction === 'long' ? bar.open : bar.open + spreadUsed;

        if (modelling === 'real_ticks' || modelling === 'every_tick') {
          // Check bar-open gap first so discontinuous price jumps fill at executable quote rather than idealized level
          const openGapHit = evaluateBarGapOrTriggerExit(
            openPos.direction,
            { open: execOpenQuote, high: execOpenQuote, low: execOpenQuote },
            openPos.sl,
            openPos.tp
          );
          if (openGapHit) {
            const fillExit =
              openGapHit.reason === 'stop_loss'
                ? openPos.direction === 'long'
                  ? openGapHit.exitPrice - slippagePrice
                  : openGapHit.exitPrice + slippagePrice
                : openGapHit.exitPrice;
            closePosition(openPos, fillExit, bar.time, i, openGapHit.reason);
            openPos = null;
          } else {
            const askBounds = precomputedAskBounds?.get(bar.time);
            const mayHitInTicks =
              openPos.direction === 'long'
                ? (openPos.sl !== null && bar.low <= openPos.sl) ||
                  (openPos.tp !== null && bar.high >= openPos.tp)
                : askBounds
                  ? (openPos.sl !== null && askBounds.maxAsk >= openPos.sl) ||
                    (openPos.tp !== null && askBounds.minAsk <= openPos.tp)
                  : true;

            if (mayHitInTicks) {
              const barTicks = ticksByBar.get(bar.time) || [];
              for (const tick of barTicks) {
                if (!openPos) break;
                const checkPrice = openPos.direction === 'long' ? tick.bid : tick.ask;
                if (openPos.sl !== null) {
                  const hitSl =
                    openPos.direction === 'long'
                      ? checkPrice <= openPos.sl
                      : checkPrice >= openPos.sl;
                  if (hitSl) {
                    const fillExit =
                      openPos.direction === 'long'
                        ? openPos.sl - slippagePrice
                        : openPos.sl + slippagePrice;
                    closePosition(openPos, fillExit, tick.timestampUtc, i, 'stop_loss');
                    openPos = null;
                    break;
                  }
                }
                if (openPos && openPos.tp !== null) {
                  const hitTp =
                    openPos.direction === 'long'
                      ? checkPrice >= openPos.tp
                      : checkPrice <= openPos.tp;
                  if (hitTp) {
                    closePosition(openPos, openPos.tp, tick.timestampUtc, i, 'take_profit');
                    openPos = null;
                    break;
                  }
                }
              }
            }
          }
        } else if (modelling === 'open_prices') {
          const hit = evaluateBarGapOrTriggerExit(
            openPos.direction,
            { open: execOpenQuote, high: execOpenQuote, low: execOpenQuote },
            openPos.sl,
            openPos.tp
          );
          if (hit) {
            const fillExit =
              hit.reason === 'stop_loss'
                ? openPos.direction === 'long'
                  ? hit.exitPrice - slippagePrice
                  : hit.exitPrice + slippagePrice
                : hit.exitPrice;
            closePosition(openPos, fillExit, bar.time, i, hit.reason);
            openPos = null;
          }
        } else {
          const hit = evaluateBarGapOrTriggerExit(
            openPos.direction,
            {
              open: execOpenQuote,
              high: openPos.direction === 'long' ? bar.high : bar.high + spreadUsed,
              low: openPos.direction === 'long' ? bar.low : bar.low + spreadUsed,
            },
            openPos.sl,
            openPos.tp
          );
          if (hit) {
            const fillExit =
              hit.reason === 'stop_loss'
                ? openPos.direction === 'long'
                  ? hit.exitPrice - slippagePrice
                  : hit.exitPrice + slippagePrice
                : hit.exitPrice;
            closePosition(openPos, fillExit, bar.time, i, hit.reason);
            openPos = null;
          }
        }
      }

      // 2. Strategy signals
      const sig = evalResult.signals[i];
      if ((sig === 'long' || sig === 'short') && balance > 0 && inScoreWindow) {
        const execBasePrice = modelling === 'open_prices' ? bar.open : bar.close;

        if (openPos && openPos.direction !== sig) {
          const exitPrice: number =
            openPos.direction === 'long'
              ? execBasePrice - slippagePrice
              : execBasePrice + spreadUsed + slippagePrice;
          closePosition(openPos, exitPrice, bar.time, i, 'signal');
          openPos = null;
        }

        if (!openPos) {
          const entryPrice: number =
            sig === 'long'
              ? execBasePrice + spreadUsed + slippagePrice
              : execBasePrice - slippagePrice;
          const commOpen: number = config.commissionPerLot * config.lotSize * 0.5;
          const slipOpen: number = priceToUsd(slippagePrice, config.lotSize, entryPrice);
          const spreadCost: number = priceToUsd(spreadUsed, config.lotSize, entryPrice);

          openPos = {
            direction: sig,
            entryTime: bar.time,
            entryPrice,
            volume: config.lotSize,
            sl: evalResult.slPrices[i],
            tp: evalResult.tpPrices[i],
            entryBarIndex: i,
            commissionOpen: commOpen,
            slippageOpen: slipOpen,
            spreadCost,
            maeUsd: 0,
            mfeUsd: 0,
          };
        }
      }

      // 3. Mark-to-market equity snapshot & margin stop-out enforcement (using Ask for shorts)
      let unrealized = 0;
      let usedMargin = 0;
      if (openPos) {
        const execExitQuote = openPos.direction === 'long' ? bar.close : bar.close + spreadUsed;
        const diff =
          openPos.direction === 'long'
            ? execExitQuote - openPos.entryPrice
            : openPos.entryPrice - execExitQuote;
        unrealized = priceToUsd(diff, openPos.volume, execExitQuote);
        if (openPos.volume > maxOpenLots) maxOpenLots = openPos.volume;
        if (maxBasketLayers < 1) maxBasketLayers = 1;
        usedMargin = computeRequiredMarginUsd(openPos.volume, bar.close, spec, normalizedConfig.symbol);
        if (usedMargin > maxMarginUsedUsd) maxMarginUsedUsd = usedMargin;
      }
      let equity = balance + unrealized;
      if (openPos && usedMargin > 0 && (equity / usedMargin) * 100 <= spec.stopOutLevelPct) {
        stopOutEvents++;
        const stopOutExit =
          openPos.direction === 'long'
            ? bar.close - slippagePrice
            : bar.close + spreadUsed + slippagePrice;
        closePosition(openPos, stopOutExit, bar.time, i, 'stop_out');
        openPos = null;
        equity = balance;
      }

      if (prevBarEquity > 0) {
        fastBarReturns.push((equity - prevBarEquity) / prevBarEquity);
      }
      prevBarEquity = equity;

      if (equity >= peakEquity) {
        peakEquity = equity;
        fastDdStartIdx = i;
      } else {
        const ddAbs = peakEquity - equity;
        const ddPct = peakEquity > 0 ? (ddAbs / peakEquity) * 100 : 0;
        if (ddAbs > fastMaxDrawdown) fastMaxDrawdown = ddAbs;
        if (ddPct > fastMaxDrawdownPct) fastMaxDrawdownPct = ddPct;
        const dur = i - fastDdStartIdx;
        if (dur > fastMaxDdDur) fastMaxDdDur = dur;
      }

      if (!skipLogs) {
        const ddAbs = Math.max(0, peakEquity - equity);
        const ddPct = peakEquity > 0 ? (ddAbs / peakEquity) * 100 : 0;
        equityCurve.push({
          time: bar.time,
          balance,
          equity,
          drawdownAbs: ddAbs,
          drawdownPct: ddPct,
        });
      }
    }

    // Close remaining position at final bar using Bid (long) / Ask (short)
    if (openPos && bars.length > 0) {
      const lastBar = bars[bars.length - 1];
      const lastSpread =
        modelling === 'real_ticks' && lastBar.avgSpread > 0
          ? lastBar.avgSpread
          : configuredSpreadPrice;
      const finalExit =
        openPos.direction === 'long' ? lastBar.close : lastBar.close + lastSpread;
      closePosition(openPos, finalExit, lastBar.time, bars.length - 1, 'end_of_test');
      if (balance >= peakEquity) {
        peakEquity = balance;
      } else {
        const ddAbsFinal = peakEquity - balance;
        const ddPctFinal = peakEquity > 0 ? (ddAbsFinal / peakEquity) * 100 : 0;
        if (ddAbsFinal > fastMaxDrawdown) fastMaxDrawdown = ddAbsFinal;
        if (ddPctFinal > fastMaxDrawdownPct) fastMaxDrawdownPct = ddPctFinal;
      }
      if (!skipLogs && equityCurve.length > 0) {
        const lastPt = equityCurve[equityCurve.length - 1];
        const ddAbsFinal = Math.max(0, peakEquity - balance);
        const ddPctFinal = peakEquity > 0 ? (ddAbsFinal / peakEquity) * 100 : 0;
        lastPt.balance = balance;
        lastPt.equity = balance;
        lastPt.drawdownAbs = ddAbsFinal;
        lastPt.drawdownPct = ddPctFinal;
      }
    }
  }

  const scoredBars = evalWindow
    ? bars.filter((b) => b.time >= evalWindow.startTs && b.time <= evalWindow.endTs)
    : bars;

  const gridExposure = summarizeGridExposure(
    Boolean(gridSpec && gridSpec.isGridBot),
    maxBasketLayers,
    maxOpenLots,
    maxMarginUsedUsd,
    config.initialCapital,
    stopOutEvents,
    spec,
    referenceMid,
    normalizedConfig.symbol
  );

  let analytics: BacktestAnalytics;
  if (skipLogs) {
    const profitFactor =
      fastGrossLoss > 0 ? fastGrossProfit / fastGrossLoss : fastGrossProfit > 0 ? 99.99 : 0;
    const fastSharpe = calcBarSharpe(fastBarReturns, periodsPerYear);
    const fastDsr = computeDeflatedSharpeRatio(fastBarReturns, 1);
    analytics = {
      netProfit: fastNetProfit,
      netProfitPct: config.initialCapital > 0 ? (fastNetProfit / config.initialCapital) * 100 : 0,
      grossProfit: fastGrossProfit,
      grossLoss: fastGrossLoss,
      maxDrawdown: fastMaxDrawdown,
      maxDrawdownPct: fastMaxDrawdownPct,
      maxDrawdownDurationBars: fastMaxDdDur,
      winRate: fastTrades > 0 ? (fastWinTrades / fastTrades) * 100 : 0,
      profitFactor,
      totalTrades: fastTrades,
      winningTrades: fastWinTrades,
      losingTrades: fastLossTrades,
      avgTradesPerDay: 0,
      avgWin: fastWinTrades > 0 ? fastGrossProfit / fastWinTrades : 0,
      avgLoss: fastLossTrades > 0 ? fastGrossLoss / fastLossTrades : 0,
      expectancy: fastTrades > 0 ? fastNetProfit / fastTrades : 0,
      sharpeRatio: Number(fastSharpe.toFixed(3)),
      sortinoRatio: 0,
      maxConsecutiveWins: 0,
      maxConsecutiveLosses: 0,
      avgHoldingMinutes: 0,
      longPerformance: { trades: 0, winRate: 0, netProfit: 0, profitFactor: 0, avgTrade: 0 },
      shortPerformance: { trades: 0, winRate: 0, netProfit: 0, profitFactor: 0, avgTrade: 0 },
      totalCommission: 0,
      totalSlippage: 0,
      totalSpreadCost: 0,
      totalSwapCost: Number(fastSwapCost.toFixed(2)),
      monthlyReturns: [],
      walkForward: {
        inSampleTrades: 0,
        inSampleNetProfit: 0,
        inSampleSharpe: 0,
        outOfSampleTrades: 0,
        outOfSampleNetProfit: 0,
        outOfSampleSharpe: 0,
        lookAheadWarning: false,
        repaintingRisk: 'low',
        notes: [],
      },
      gridExposure,
      bestTradePnl: fastBestTradePnl,
      fastBarReturns,
      fastDsr,
    } as BacktestAnalytics & {
      bestTradePnl?: number;
      fastBarReturns?: number[];
      fastDsr?: number;
    };
  } else {
    analytics = computeBacktestAnalytics(
      trades,
      equityCurve,
      config.initialCapital,
      scoredBars,
      strategy.code,
      normalizedConfig.timeframe,
      is24x7
    );
    analytics.gridExposure = gridExposure;
  }

  const executionBackend: ExecutionBackendMode =
    normalizedConfig.engine === 'pine' ? 'pine_deterministic' : 'ts_research_approximation';

  const endWall = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const executionTimeMs = Math.max(1, Math.round(endWall - startWall));

  if (!skipLogs) {
    logs.push({
      timestamp: new Date().toISOString(),
      level: 'info',
      message: `Completed ${modellingLabel} simulation [${executionBackend}] of ${bars.length} bars (${
        modelling === 'real_ticks'
          ? `${ticks.length.toLocaleString()} real ticks`
          : modelling === 'every_tick'
            ? `${(bars.length * 4).toLocaleString()} synth ticks`
            : 'bar-indexed'
      }) in ${executionTimeMs}ms -> ${trades.length} closed trades (Swap $${analytics.totalSwapCost.toFixed(2)}, Stop-outs ${stopOutEvents}).`,
    });
  }

  return {
    id: skipLogs ? 'OPT-PASS' : `BT-${Date.now().toString(36).toUpperCase()}`,
    createdAt: skipLogs ? '' : new Date().toISOString(),
    config: normalizedConfig,
    engineVersion:
      normalizedConfig.engine === 'pine'
        ? 'PineTS Deterministic Subset (Web)'
        : 'TS Research Approximation (MQL5 Proxy — Not MT5 Terminal)',
    executionBackend,
    executed: true,
    provenanceType: dataset.provenanceType,
    isSyntheticData: dataset.isSynthetic,
    dataQuality: {
      provider: dataset.provider,
      totalTicksProcessed: ticks.length,
      validTicksPct: dataset.qualityScore,
      gapsDetected: dataset.gapsDetected,
      duplicatesRemoved: dataset.duplicatesRemoved,
      isIncomplete: dataset.isIncomplete,
      summary: skipLogs ? undefined : buildResultDataQualitySummary(dataset, ticks),
    },
    bars: scoredBars,
    trades,
    equityCurve,
    indicators: evalResult.indicators,
    analytics,
    executionTimeMs,
    logs,
  };
}

function isInvalidFastSlowPair(candidate: Record<string, StrategyParamValue>): boolean {
  let fastVal: number | undefined;
  let slowVal: number | undefined;
  for (const [k, v] of Object.entries(candidate)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (fastVal === undefined && /^(?:inp)?fast|macdFast|^lenA$/i.test(k)) {
      fastVal = v;
    } else if (slowVal === undefined && /^(?:inp)?slow|macdSlow|^lenB$/i.test(k)) {
      slowVal = v;
    }
  }
  return fastVal !== undefined && slowVal !== undefined && fastVal >= slowVal;
}

export function generateParameterCombinations(
  axes: OptimisationAxis[],
  baseParams: Record<string, StrategyParamValue>,
  maxCombinations = 1000
): Record<string, StrategyParamValue>[] {
  const validAxes = axes.filter((a) => a.key && a.values.length > 0);
  if (validAxes.length === 0) return [{ ...baseParams }];

  // Compute total Cartesian space
  let totalCartesian = 1;
  for (const a of validAxes) {
    totalCartesian *= a.values.length;
    if (totalCartesian > 2_000_000) break;
  }

  // If space fits reasonably, generate exact Cartesian combinations
  if (totalCartesian <= maxCombinations * 2) {
    let combos: Record<string, StrategyParamValue>[] = [{ ...baseParams }];
    for (const axis of validAxes) {
      const next: Record<string, StrategyParamValue>[] = [];
      for (const current of combos) {
        for (const val of axis.values) {
          const candidate = { ...current, [axis.key]: val };
          if (isInvalidFastSlowPair(candidate)) continue;
          next.push(candidate);
        }
      }
      combos = next;
    }
    return combos.slice(0, maxCombinations);
  }

  // Large multi-axis EA space: deterministic stratified mixed-radix sampling
  // using BigInt so even 97+ simultaneously selected EA inputs never overflow to Infinity/NaN.
  const radices = validAxes.map((a) => a.values.length);
  let spaceBig = 1n;
  for (const r of radices) {
    spaceBig *= BigInt(r);
  }
  const maxComboBig = BigInt(Math.max(1, maxCombinations));
  const targetCount = Number(spaceBig < maxComboBig ? spaceBig : maxComboBig);
  const out: Record<string, StrategyParamValue>[] = [];
  const seenKeys = new Set<string>();
  const denomBig = BigInt(Math.max(1, Math.ceil(targetCount * 1.35)));
  const strideBig = spaceBig / denomBig > 1n ? spaceBig / denomBig : 1n;
  const maxProbeBig = spaceBig < BigInt(targetCount * 4) ? spaceBig : BigInt(targetCount * 4);
  const maxProbe = Number(maxProbeBig);
  const jitterMod = Number(strideBig > 1_000_000n ? 1_000_000n : strideBig);

  for (let stepIdx = 0; stepIdx < maxProbe && out.length < targetCount; stepIdx++) {
    const jitterBig = BigInt((stepIdx * 7919) % Math.max(1, jitterMod));
    let linearBig = (BigInt(stepIdx) * strideBig + jitterBig) % spaceBig;
    const indices: number[] = new Array(radices.length);
    for (let d = radices.length - 1; d >= 0; d--) {
      const rBig = BigInt(radices[d]);
      indices[d] = Number(linearBig % rBig);
      linearBig /= rBig;
    }
    const sig = indices.join(':');
    if (seenKeys.has(sig)) continue;
    seenKeys.add(sig);

    const candidate = { ...baseParams };
    for (let d = 0; d < validAxes.length; d++) {
      candidate[validAxes[d].key] = validAxes[d].values[indices[d]];
    }
    if (!isInvalidFastSlowPair(candidate)) {
      out.push(candidate);
    }
  }

  return out.length > 0 ? out : [{ ...baseParams }];
}

function candidateSignature(
  candidate: Record<string, StrategyParamValue>,
  keys: string[]
): string {
  return keys.map((k) => String(candidate[k])).join('|');
}

/**
 * Generates randomized Monte Carlo combinations across the enabled EA parameter
 * axes (with optional priorityCombinations prepended first, e.g. from Gemini AI).
 * Safe on 97+ simultaneously selected EA inputs.
 */
export function generateMonteCarloCombinations(
  axes: OptimisationAxis[],
  baseParams: Record<string, StrategyParamValue>,
  maxCombinations = 1000,
  seed = 777123,
  priorityCombinations?: Record<string, StrategyParamValue>[]
): Record<string, StrategyParamValue>[] {
  const validAxes = axes.filter((a) => a.key && a.values.length > 0);
  const allKeys = Object.keys(baseParams);
  const out: Record<string, StrategyParamValue>[] = [];
  const seen = new Set<string>();

  if (Array.isArray(priorityCombinations)) {
    for (const prio of priorityCombinations) {
      if (out.length >= maxCombinations) break;
      const merged = { ...baseParams, ...prio };
      if (isInvalidFastSlowPair(merged)) continue;
      const sig = candidateSignature(merged, allKeys);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(merged);
    }
  }

  if (validAxes.length === 0) {
    return out.length > 0 ? out : [{ ...baseParams }];
  }

  let spaceCap = 1;
  for (const a of validAxes) {
    spaceCap = Math.min(10_000_000, spaceCap * Math.max(1, a.values.length));
  }
  const targetCount = Math.min(maxCombinations, Math.max(out.length, spaceCap));

  const rng = seededPrng(seed + validAxes.length * 131 + targetCount);
  const maxAttempts = Math.max(targetCount * 6, 1000);

  for (let attempt = 0; attempt < maxAttempts && out.length < targetCount; attempt++) {
    const candidate = { ...baseParams };
    for (let d = 0; d < validAxes.length; d++) {
      const vals = validAxes[d].values;
      const idx = Math.floor(rng() * vals.length);
      candidate[validAxes[d].key] = vals[idx];
    }
    if (isInvalidFastSlowPair(candidate)) continue;
    const sig = candidateSignature(candidate, allKeys);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(candidate);
  }

  if (out.length < targetCount) {
    const fallback = generateParameterCombinations(validAxes, baseParams, targetCount);
    for (const cand of fallback) {
      if (out.length >= targetCount) break;
      const sig = candidateSignature(cand, allKeys);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(cand);
    }
  }

  return out.length > 0 ? out : [{ ...baseParams }];
}

export function computeComplexCriterion(res: BacktestResult): number {
  const a = res.analytics;
  if (a.totalTrades === 0) return -1000;
  const recovery = a.maxDrawdown > 0 ? a.netProfit / a.maxDrawdown : a.netProfit > 0 ? 5 : -5;
  const pf = Math.min(a.profitFactor, 10);
  const ddPenalty = 1 + a.maxDrawdownPct / 15;
  const tradeConfidence = Math.min(1, a.totalTrades / 12);
  const payoffTerm = a.expectancy / Math.max(1, res.config.initialCapital * 0.001);
  return Number(
    (
      ((a.netProfitPct * 0.55 + recovery * 8 + pf * 4 + payoffTerm * 2 + a.sharpeRatio * 3) *
        tradeConfidence) /
      ddPenalty
    ).toFixed(3)
  );
}

export function computeCriterionScore(
  run: Pick<
    OptimisationRun,
    | 'netProfit'
    | 'profitFactor'
    | 'expectedPayoff'
    | 'maxDrawdownPct'
    | 'profitToDrawdownRatio'
    | 'recoveryFactor'
    | 'sharpeRatio'
    | 'complexScore'
    | 'totalTrades'
  >,
  criterion: OptimizationCriterion
): number {
  if (run.totalTrades === 0 && (criterion === 'drawdown_min' || criterion === 'profit_to_drawdown_max')) {
    return -1e9;
  }
  switch (criterion) {
    case 'profit_to_drawdown_max':
      return run.profitToDrawdownRatio + run.netProfit * 1e-6;
    case 'balance_max':
      return run.netProfit;
    case 'profit_factor_max':
      return run.profitFactor * 1000 + run.netProfit * 0.001;
    case 'expected_payoff_max':
      return run.expectedPayoff;
    case 'drawdown_min':
      return -run.maxDrawdownPct + (run.netProfit > 0 ? 0.001 : -100);
    case 'recovery_factor_max':
      return run.recoveryFactor;
    case 'sharpe_max':
      return run.sharpeRatio;
    case 'complex_max':
    default:
      return run.complexScore;
  }
}

export function extractTop10ByProfitToDrawdown(runs: OptimisationRun[]): OptimisationRun[] {
  const activeRuns = runs.filter((r) => r.totalTrades > 0);
  const pool = activeRuns.length > 0 ? [...activeRuns] : [...runs];
  pool.sort((a, b) => {
    if (b.profitToDrawdownRatio !== a.profitToDrawdownRatio) {
      return b.profitToDrawdownRatio - a.profitToDrawdownRatio;
    }
    if (b.netProfit !== a.netProfit) {
      return b.netProfit - a.netProfit;
    }
    return a.maxDrawdown - b.maxDrawdown;
  });

  const distinct: OptimisationRun[] = [];
  const seenOutcomes = new Set<string>();
  const remainder: OptimisationRun[] = [];

  for (const r of pool) {
    const sig = `${r.totalTrades}:${r.netProfit.toFixed(2)}:${r.maxDrawdown.toFixed(2)}`;
    if (!seenOutcomes.has(sig)) {
      seenOutcomes.add(sig);
      distinct.push(r);
      if (distinct.length >= 10) return distinct;
    } else {
      remainder.push(r);
    }
  }

  return [...distinct, ...remainder].slice(0, 10);
}

function buildOptimisationRun(
  passNumber: number,
  params: Record<string, StrategyParamValue>,
  res: BacktestResult,
  criterion: OptimizationCriterion = 'complex_max',
  generation?: number
): OptimisationRun {
  const ext = res.analytics as BacktestAnalytics & {
    bestTradePnl?: number;
    fastDsr?: number;
  };
  let bestTradePnl = ext.bestTradePnl ?? 0;
  if (bestTradePnl === 0 && res.trades.length > 0) {
    for (const t of res.trades) {
      if (t.netPnl > bestTradePnl) bestTradePnl = t.netPnl;
    }
  }
  const a = res.analytics;
  const recoveryFactor =
    a.maxDrawdown > 0 ? a.netProfit / a.maxDrawdown : a.netProfit > 0 ? 10 : 0;
  const profitToDrawdownRatio =
    a.totalTrades === 0
      ? 0
      : a.maxDrawdown > 0
        ? Number((a.netProfit / a.maxDrawdown).toFixed(4))
        : a.netProfit > 0
          ? Number((a.netProfit / Math.max(1, res.config.initialCapital * 0.005)).toFixed(4))
          : 0;
  const complexScore = computeComplexCriterion(res);
  const draft = {
    netProfit: a.netProfit,
    profitFactor: a.profitFactor,
    expectedPayoff: a.expectancy,
    maxDrawdownPct: a.maxDrawdownPct,
    profitToDrawdownRatio,
    recoveryFactor,
    sharpeRatio: a.sharpeRatio,
    complexScore,
    totalTrades: a.totalTrades,
  };
  const dsr = a.advancedStats?.deflatedSharpeRatio ?? ext.fastDsr ?? 0;
  return {
    id: `OPT-${String(passNumber).padStart(4, '0')}`,
    passNumber,
    ...(typeof generation === 'number' ? { generation } : {}),
    params,
    netProfit: a.netProfit,
    netProfitPct: a.netProfitPct,
    maxDrawdown: a.maxDrawdown,
    maxDrawdownPct: a.maxDrawdownPct,
    profitToDrawdownRatio,
    profitFactor: a.profitFactor,
    winRate: a.winRate,
    sharpeRatio: a.sharpeRatio,
    deflatedSharpeRatio: dsr,
    recoveryFactor,
    expectedPayoff: a.expectancy,
    complexScore,
    criterionScore: computeCriterionScore(draft, criterion),
    totalTrades: a.totalTrades,
    winningTrades: a.winningTrades,
    bestTradePnl,
    isOverfitWarning: a.totalTrades < 20 || (dsr > 0 && dsr < 0.5),
  };
}

function meetsProfitabilityTarget(
  run: OptimisationRun,
  minNetProfit: number,
  minWinningTrades: number
): boolean {
  return (
    run.winningTrades >= minWinningTrades &&
    run.bestTradePnl > 0 &&
    run.netProfit >= minNetProfit
  );
}

function seededPrng(seed: number): () => number {
  let s = seed >>> 0 || 123456789;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

function createStatefulPrng(seed: number): { next: () => number; getState: () => number } {
  let s = seed >>> 0 || 123456789;
  return {
    next: () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return ((s >>> 0) % 1_000_000) / 1_000_000;
    },
    getState: () => s >>> 0,
  };
}

function prepareTicksCache(
  ticks: TickRecord[],
  baseConfig: BacktestConfig,
  dataset: DatasetInfo,
  bars: Bar[]
): { ticksByBar: Map<number, TickRecord[]>; askBounds: Map<number, BarAskBounds> } {
  const modelling = resolveModellingMode(baseConfig);
  const tfMs = TIMEFRAME_MS[baseConfig.timeframe];
  const ticksByBar = new Map<number, TickRecord[]>();
  const askBounds = new Map<number, BarAskBounds>();

  const sourceTicks =
    modelling === 'real_ticks'
      ? ticks
      : modelling === 'every_tick'
        ? synthesizeTicksFromBars(
            bars,
            baseConfig.symbol,
            dataset.provider,
            baseConfig.spreadPips * dataset.pipSize
          )
        : [];

  for (const t of sourceTicks) {
    const bucket = Math.floor(t.timestampUtc / tfMs) * tfMs;
    let arr = ticksByBar.get(bucket);
    if (!arr) {
      arr = [];
      ticksByBar.set(bucket, arr);
      askBounds.set(bucket, { minAsk: t.ask, maxAsk: t.ask });
    } else {
      const b = askBounds.get(bucket)!;
      if (t.ask < b.minAsk) b.minAsk = t.ask;
      if (t.ask > b.maxAsk) b.maxAsk = t.ask;
    }
    arr.push(t);
  }
  return { ticksByBar, askBounds };
}

function genomeToParams(
  genome: number[],
  axes: OptimisationAxis[],
  baseParams: Record<string, StrategyParamValue>
): Record<string, StrategyParamValue> {
  const p = { ...baseParams };
  for (let i = 0; i < axes.length; i++) {
    const vals = axes[i].values;
    p[axes[i].key] = vals[genome[i] % vals.length];
  }
  return p;
}

function genomeKey(genome: number[]): string {
  return genome.join(':');
}

export function runOptimisationSearch(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  baseConfig: BacktestConfig,
  options: OptimisationSearchOptions
): OptimisationSearchSummary {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const algorithm: OptimizationAlgorithm = options.algorithm ?? 'slow_complete';
  const criterion: OptimizationCriterion = options.criterion ?? 'complex_max';

  const cleanBaseParams = sanitizeParamsToStrategy(strategy, baseConfig.params);
  const cleanConfig: BacktestConfig = { ...baseConfig, params: cleanBaseParams };
  const allowedKeys = new Set(strategy.params.map((p) => p.key));

  const precomputedBars = aggregateTicksToBars(ticks, cleanConfig.timeframe);
  const { ticksByBar: precomputedTicksByBar, askBounds: precomputedAskBounds } = prepareTicksCache(
    ticks,
    cleanConfig,
    dataset,
    precomputedBars
  );
  const indicatorCache = createIndicatorCache();

  const validAxes = options.axes.filter(
    (a) => a.key && allowedKeys.has(a.key) && a.values.length > 0
  );
  const runs: OptimisationRun[] = [];
  let profitableCount = 0;
  let stoppedEarly = false;
  let foundProfitable = false;
  let totalPlanned = 1;
  let generationsCompleted = 1;

  if (algorithm === 'disabled' || validAxes.length === 0) {
    const res = runBacktest(
      strategy,
      dataset,
      ticks,
      cleanConfig,
      precomputedBars,
      precomputedTicksByBar,
      precomputedAskBounds,
      true
    );
    const run = buildOptimisationRun(1, { ...cleanBaseParams }, res, criterion, 1);
    runs.push(run);
    if (meetsProfitabilityTarget(run, options.minNetProfit, options.minWinningTrades)) {
      profitableCount = 1;
      foundProfitable = true;
    }
  } else if (algorithm === 'genetic') {
    const totalSpace = clampBigIntToNumber(computeBigIntCombinationSpace(validAxes));
    const budget = options.maxCombinations
      ? Math.min(Math.max(1, Math.floor(options.maxCombinations)), totalSpace)
      : totalSpace;
    totalPlanned = budget;
    const popSize = Math.min(budget, Math.max(16, Math.min(72, Math.round(Math.sqrt(budget) * 1.5))));
    const rng = seededPrng(validAxes.length * 997 + budget);
    const seen = new Set<string>();

    const randomValidGenome = (): number[] | null => {
      for (let attempt = 0; attempt < 60; attempt++) {
        const g = validAxes.map((a) => Math.floor(rng() * a.values.length));
        const key = genomeKey(g);
        if (seen.has(key)) continue;
        const cand = genomeToParams(g, validAxes, cleanBaseParams);
        if (!isInvalidFastSlowPair(cand)) return g;
      }
      return null;
    };

    let population: { genome: number[]; run: OptimisationRun }[] = [];
    let gen = 1;
    let passCounter = 0;

    for (let i = 0; i < popSize && passCounter < budget; i++) {
      let g = validAxes.map((a, idx) =>
        i === 0
          ? 0
          : Math.min(
              a.values.length - 1,
              Math.floor(((i + idx * 3) / Math.max(1, popSize)) * a.values.length)
            )
      );
      if (seen.has(genomeKey(g)) || isInvalidFastSlowPair(genomeToParams(g, validAxes, cleanBaseParams))) {
        const randG = randomValidGenome();
        if (!randG) continue;
        g = randG;
      }
      seen.add(genomeKey(g));
      const params = genomeToParams(g, validAxes, cleanBaseParams);
      passCounter++;
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      const run = buildOptimisationRun(passCounter, params, res, criterion, gen);
      runs.push(run);
      population.push({ genome: g, run });

      if (meetsProfitabilityTarget(run, options.minNetProfit, options.minWinningTrades)) {
        profitableCount++;
        foundProfitable = true;
        if (options.stopOnProfitable) {
          stoppedEarly = true;
          break;
        }
      }
    }

    while (!stoppedEarly && passCounter < budget && population.length > 0) {
      gen++;
      generationsCompleted = gen;
      population.sort((a, b) => b.run.criterionScore - a.run.criterionScore);
      const eliteCount = Math.max(2, Math.floor(population.length * 0.25));
      const nextPop = population.slice(0, eliteCount);

      const pickParent = () => {
        const a = population[Math.floor(rng() * population.length)];
        const b = population[Math.floor(rng() * population.length)];
        return a.run.criterionScore >= b.run.criterionScore ? a.genome : b.genome;
      };

      let stalledAttempts = 0;
      while (nextPop.length < popSize && passCounter < budget && stalledAttempts < popSize * 8) {
        stalledAttempts++;
        const p1 = pickParent();
        const p2 = pickParent();
        const child = p1.map((gene, idx) => {
          let g = rng() < 0.5 ? gene : p2[idx];
          if (rng() < 0.35) {
            const maxIdx = validAxes[idx].values.length - 1;
            const delta = rng() < 0.5 ? -1 : 1;
            g = Math.max(0, Math.min(maxIdx, g + delta));
          }
          return g;
        });

        const key = genomeKey(child);
        if (seen.has(key)) continue;
        const params = genomeToParams(child, validAxes, cleanBaseParams);
        if (isInvalidFastSlowPair(params)) continue;

        seen.add(key);
        passCounter++;
        const res = runBacktest(
          strategy,
          dataset,
          ticks,
          { ...cleanConfig, params },
          precomputedBars,
          precomputedTicksByBar,
          precomputedAskBounds,
          true,
          indicatorCache
        );
        const run = buildOptimisationRun(passCounter, params, res, criterion, gen);
        runs.push(run);
        nextPop.push({ genome: child, run });

        if (meetsProfitabilityTarget(run, options.minNetProfit, options.minWinningTrades)) {
          profitableCount++;
          foundProfitable = true;
          if (options.stopOnProfitable) {
            stoppedEarly = true;
            break;
          }
        }
      }

      while (nextPop.length < popSize && !stoppedEarly && passCounter < budget) {
        const filler = randomValidGenome();
        if (!filler) break;
        seen.add(genomeKey(filler));
        const params = genomeToParams(filler, validAxes, cleanBaseParams);
        passCounter++;
        const res = runBacktest(
          strategy,
          dataset,
          ticks,
          { ...cleanConfig, params },
          precomputedBars,
          precomputedTicksByBar,
          precomputedAskBounds,
          true,
          indicatorCache
        );
        const run = buildOptimisationRun(passCounter, params, res, criterion, gen);
        runs.push(run);
        nextPop.push({ genome: filler, run });
        if (meetsProfitabilityTarget(run, options.minNetProfit, options.minWinningTrades)) {
          profitableCount++;
          foundProfitable = true;
          if (options.stopOnProfitable) {
            stoppedEarly = true;
            break;
          }
        }
      }

      population = nextPop;
    }
  } else {
    const useMonteCarlo = algorithm === 'monte_carlo' || algorithm === 'gemini_ai';
    const sanitizedPriority =
      algorithm === 'gemini_ai' && Array.isArray(options.priorityCombinations)
        ? options.priorityCombinations.map((p) => sanitizeParamsToStrategy(strategy, p))
        : undefined;
    const totalSyncSpace = clampBigIntToNumber(computeBigIntCombinationSpace(validAxes));
    const syncCap = options.maxCombinations
      ? Math.max(1, Math.floor(options.maxCombinations))
      : totalSyncSpace;
    const combos = useMonteCarlo
      ? generateMonteCarloCombinations(
          validAxes,
          cleanBaseParams,
          syncCap,
          options.seed ?? (algorithm === 'gemini_ai' ? 88421 : 777123),
          sanitizedPriority
        )
      : generateParameterCombinations(
          validAxes,
          cleanBaseParams,
          syncCap
        );
    totalPlanned = combos.length;

    for (let i = 0; i < combos.length; i++) {
      const params = combos[i];
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );

      const run = buildOptimisationRun(i + 1, params, res, criterion);
      runs.push(run);

      if (meetsProfitabilityTarget(run, options.minNetProfit, options.minWinningTrades)) {
        profitableCount++;
        foundProfitable = true;
        if (options.stopOnProfitable) {
          stoppedEarly = true;
          break;
        }
      }
    }
  }

  runs.sort((a, b) => b.criterionScore - a.criterionScore);
  const top10ByProfitToDrawdown = extractTop10ByProfitToDrawdown(runs);

  // Re-evaluate Deflated Sharpe Ratio (DSR) & CSCV PBO across trial candidates using empirical cross-trial variance
  let pboEstimatePct: number | null = null;
  if (runs.length >= 4 && precomputedBars.length >= 20) {
    const annScale = Math.sqrt(
      periodsPerYearForTimeframe(cleanConfig.timeframe, dataset.assetClass === 'Crypto')
    );
    const empiricalTrialSharpes = runs.map((r) => r.sharpeRatio / Math.max(1, annScale));
    const topSample = runs.slice(0, Math.min(20, runs.length));
    const trialCurves: number[][] = [];
    for (const r of topSample) {
      const checkRes = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params: r.params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      const barRets =
        (checkRes.analytics as BacktestAnalytics & { fastBarReturns?: number[] }).fastBarReturns || [];
      if (barRets.length > 5) {
        r.deflatedSharpeRatio = computeDeflatedSharpeRatio(
          barRets,
          runs.length,
          undefined,
          empiricalTrialSharpes
        );
        r.isOverfitWarning = r.totalTrades < 20 || r.deflatedSharpeRatio < 0.5;
        trialCurves.push(barRets);
      }
    }
    pboEstimatePct = estimatePboFromTrialCurves(trialCurves);
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const testRunId = options.testRunId || createTestRunId('sync');
  const executedAtUtc = new Date().toISOString();
  const tracedRuns = runs.map((r) =>
    attachRunTraceability(r, {
      config: cleanConfig,
      strategyId: strategy.id,
      dataset,
      testRunId,
      executedAtUtc,
    })
  );
  const tracedTop10 = extractTop10ByProfitToDrawdown(tracedRuns);
  const totalConfigSpace =
    algorithm === 'disabled' || validAxes.length === 0
      ? 1
      : clampBigIntToNumber(computeBigIntCombinationSpace(validAxes));
  const remainingCombinations = Math.max(0, totalConfigSpace - tracedRuns.length);
  const bestByCriteria = extractBestRunsByCriteria(tracedRuns, cleanConfig.initialCapital);

  return {
    runs: tracedRuns,
    top10ByProfitToDrawdown: tracedTop10,
    bestByCriteria,
    algorithm,
    criterion,
    totalPlanned,
    totalExecuted: tracedRuns.length,
    ...(algorithm === 'genetic' ? { generationsCompleted } : {}),
    profitableCount,
    stoppedEarly,
    foundProfitable,
    pboEstimatePct,
    elapsedMs: Math.max(1, Math.round(t1 - t0)),
    spaceExhausted: remainingCombinations === 0,
    testRunId,
    loopStatus: remainingCombinations === 0 ? 'exhausted' : 'completed',
    terminationReason:
      remainingCombinations === 0
        ? `All ${totalConfigSpace.toLocaleString()} combinations tested.`
        : `Completed ${tracedRuns.length.toLocaleString()} combinations (${remainingCombinations.toLocaleString()} remaining in space).`,
    totalConfigurationSpace: totalConfigSpace,
    remainingCombinations,
    appVersion: MEVO_APP_VERSION,
    datasetId: resolveDatasetId(dataset),
    datasetVersion: resolveDatasetVersion(dataset),
    strategyId: strategy.id,
    strategyName: strategy.name,
    symbol: cleanConfig.symbol,
    timeframe: cleanConfig.timeframe,
    dateFrom: cleanConfig.dateFrom,
    dateTo: cleanConfig.dateTo,
    initialCapital: cleanConfig.initialCapital,
    modellingMode: resolveModellingMode(cleanConfig),
    provider: dataset.provider,
    provenanceType: dataset.provenanceType,
    quoteProvenance: dataset.quoteProvenance,
    isSyntheticData: dataset.isSynthetic,
    datasetFingerprint: dataset.dataQualityReport?.fingerprint ?? dataset.cloudFingerprint,
    createdAt: executedAtUtc,
  };
}

export async function runOptimisationSearchAsync(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  baseConfig: BacktestConfig,
  options: OptimisationSearchOptions,
  onProgress?: (progress: {
    executed: number;
    totalPlanned: number;
    profitableCount: number;
    bestNetProfit: number;
    bestScore: number;
    generation?: number;
    elapsedActiveMs?: number;
    remainingTimeMs?: number;
    timeBudgetMs?: number;
    evaluationsPerSec?: number;
  }) => void,
  signal?: AbortSignal
): Promise<OptimisationSearchSummary> {
  const nowMs =
    options.nowMs ??
    (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const wallNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = nowMs();
  const algorithm: OptimizationAlgorithm = options.algorithm ?? 'slow_complete';
  const criterion: OptimizationCriterion = options.criterion ?? 'complex_max';
  const searchMode = resolveAlgorithmSearchMode(algorithm);

  const cleanBaseParams = sanitizeParamsToStrategy(strategy, baseConfig.params);
  const cleanConfig: BacktestConfig = { ...baseConfig, params: cleanBaseParams };
  const allowedKeys = new Set(strategy.params.map((p) => p.key));
  const validAxes = options.axes.filter(
    (a) => a.key && allowedKeys.has(a.key) && a.values.length > 0
  );

  const datasetId = resolveDatasetId(dataset);
  const datasetVersion = resolveDatasetVersion(dataset);
  const spaceHash =
    options.configSpaceHash ||
    computeConfigSpaceHash(strategy.id, cleanConfig, algorithm, validAxes);

  let validatedCheckpoint: TestingLoopCheckpoint | null = null;
  if (options.resumeCheckpoint) {
    const cpValidation = validateAndMigrateCheckpoint(options.resumeCheckpoint);
    if (!cpValidation.valid || !cpValidation.checkpoint) {
      const failedRunId = options.resumeCheckpoint.testRunId || options.testRunId || createTestRunId('loop');
      return {
        runs: [],
        top10ByProfitToDrawdown: [],
        algorithm,
        criterion,
        searchMode,
        totalPlanned: 0,
        totalExecuted: 0,
        profitableCount: 0,
        stoppedEarly: true,
        foundProfitable: false,
        elapsedMs: 1,
        testRunId: failedRunId,
        loopStatus: 'failed',
        terminationReason: cpValidation.reason || 'Checkpoint failed schema or integrity validation.',
        totalConfigurationSpace: 0,
        totalConfigurationSpaceBig: '0',
        remainingCombinations: 0,
        appVersion: MEVO_APP_VERSION,
        datasetId,
        datasetVersion,
        strategyId: strategy.id,
        strategyName: strategy.name,
        symbol: cleanConfig.symbol,
        timeframe: cleanConfig.timeframe,
        dateFrom: cleanConfig.dateFrom,
        dateTo: cleanConfig.dateTo,
        initialCapital: cleanConfig.initialCapital,
        modellingMode: resolveModellingMode(cleanConfig),
        provider: dataset.provider,
        provenanceType: dataset.provenanceType,
        quoteProvenance: dataset.quoteProvenance,
        isSyntheticData: dataset.isSynthetic,
        datasetFingerprint: dataset.dataQualityReport?.fingerprint ?? dataset.cloudFingerprint,
        createdAt: new Date().toISOString(),
      };
    }
    validatedCheckpoint = cpValidation.checkpoint;
  }

  const testRunId =
    validatedCheckpoint?.testRunId || options.testRunId || createTestRunId('loop');

  // Strict non-synthetic empty-ticks guard
  if (!dataset.isSynthetic && ticks.length === 0) {
    const emptyErrReason = `No real or uploaded ticks available for ${dataset.symbol} (${dataset.provider}).`;
    return {
      runs: [],
      top10ByProfitToDrawdown: [],
      algorithm,
      criterion,
      searchMode,
      totalPlanned: 0,
      totalExecuted: 0,
      profitableCount: 0,
      stoppedEarly: true,
      foundProfitable: false,
      elapsedMs: 1,
      testRunId,
      loopStatus: 'failed',
      terminationReason: emptyErrReason,
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      remainingCombinations: 0,
      appVersion: MEVO_APP_VERSION,
      datasetId,
      datasetVersion,
      strategyId: strategy.id,
      strategyName: strategy.name,
      symbol: cleanConfig.symbol,
      timeframe: cleanConfig.timeframe,
      dateFrom: cleanConfig.dateFrom,
      dateTo: cleanConfig.dateTo,
      initialCapital: cleanConfig.initialCapital,
      modellingMode: resolveModellingMode(cleanConfig),
      provider: dataset.provider,
      provenanceType: dataset.provenanceType,
      quoteProvenance: dataset.quoteProvenance,
      isSyntheticData: dataset.isSynthetic,
      datasetFingerprint: dataset.dataQualityReport?.fingerprint ?? dataset.cloudFingerprint,
      createdAt: new Date().toISOString(),
    };
  }

  // Reject empty parameter space when automated search is requested
  if (algorithm !== 'disabled' && validAxes.length === 0) {
    return {
      runs: [],
      top10ByProfitToDrawdown: [],
      algorithm,
      criterion,
      searchMode,
      totalPlanned: 0,
      totalExecuted: 0,
      profitableCount: 0,
      stoppedEarly: true,
      foundProfitable: false,
      elapsedMs: 1,
      testRunId,
      loopStatus: 'failed',
      terminationReason:
        'Configuration space is empty: enable at least one parameter axis before running the testing loop.',
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      remainingCombinations: 0,
      appVersion: MEVO_APP_VERSION,
      datasetId,
      datasetVersion,
      strategyId: strategy.id,
      strategyName: strategy.name,
      symbol: cleanConfig.symbol,
      timeframe: cleanConfig.timeframe,
      dateFrom: cleanConfig.dateFrom,
      dateTo: cleanConfig.dateTo,
      initialCapital: cleanConfig.initialCapital,
      modellingMode: resolveModellingMode(cleanConfig),
      provider: dataset.provider,
      provenanceType: dataset.provenanceType,
      quoteProvenance: dataset.quoteProvenance,
      isSyntheticData: dataset.isSynthetic,
      datasetFingerprint: dataset.dataQualityReport?.fingerprint ?? dataset.cloudFingerprint,
      createdAt: new Date().toISOString(),
    };
  }

  const precomputedBars = aggregateTicksToBars(ticks, cleanConfig.timeframe);
  const { ticksByBar: precomputedTicksByBar, askBounds: precomputedAskBounds } = prepareTicksCache(
    ticks,
    cleanConfig,
    dataset,
    precomputedBars
  );
  const indicatorCache = createIndicatorCache();

  const matchingCheckpoint =
    validatedCheckpoint && validatedCheckpoint.configSpaceHash === spaceHash
      ? validatedCheckpoint
      : null;

  const seenFingerprints = new Set<string>(matchingCheckpoint?.testedFingerprints || []);
  const runs: OptimisationRun[] = [];
  if (matchingCheckpoint && Array.isArray(options.priorRuns)) {
    for (const prev of options.priorRuns) {
      const fp =
        prev.configFingerprint ||
        computeConfigFingerprint({ ...cleanConfig, params: prev.params }, strategy.id);
      seenFingerprints.add(fp);
      runs.push({
        ...prev,
        configId: prev.configId || fp,
        configFingerprint: fp,
        datasetId: prev.datasetId || datasetId,
        datasetVersion: prev.datasetVersion || datasetVersion,
        testRunId: prev.testRunId || testRunId,
        appVersion: prev.appVersion || MEVO_APP_VERSION,
        status: prev.status || 'completed',
      });
    }
  }

  let profitableCount = 0;
  let stoppedEarly = false;
  let foundProfitable = false;
  let bestNetProfit = -Infinity;
  let bestScore = -Infinity;
  for (const r of runs) {
    if (r.netProfit > bestNetProfit) bestNetProfit = r.netProfit;
    if (r.criterionScore > bestScore) bestScore = r.criterionScore;
    if (meetsProfitabilityTarget(r, options.minNetProfit, options.minWinningTrades)) {
      profitableCount++;
      foundProfitable = true;
    }
  }

  const totalSpaceBig: bigint = (() => {
    if (algorithm === 'disabled') return 1n;
    if (options.totalConfigurationSpaceBig) {
      try {
        const parsed = BigInt(options.totalConfigurationSpaceBig);
        if (parsed > 0n) return parsed;
      } catch {
        // Fallback to exact BigInt calculation from axes
      }
    }
    if (typeof options.totalConfigurationSpace === 'number' && options.totalConfigurationSpace > 0) {
      const computed = computeBigIntCombinationSpace(validAxes);
      return computed > BigInt(options.totalConfigurationSpace)
        ? computed
        : BigInt(Math.floor(options.totalConfigurationSpace));
    }
    return computeBigIntCombinationSpace(validAxes);
  })();
  const totalSpace = clampBigIntToNumber(totalSpaceBig);

  // Time budget vs optional legacy explicit batch ceiling
  const useTimeBudget =
    options.timeBudgetMs !== undefined || options.maxCombinations === undefined;
  const configuredTimeBudgetMs = useTimeBudget
    ? Math.max(1, Math.floor(options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS))
    : undefined;
  const explicitMaxBatch =
    !useTimeBudget && options.maxCombinations !== undefined
      ? Math.max(1, Math.floor(options.maxCombinations))
      : null;

  const priorElapsedMs = matchingCheckpoint?.elapsedActiveMs ?? 0;
  const sessionStartMono = t0;
  const remainingBudgetMs =
    configuredTimeBudgetMs !== undefined
      ? Math.max(0, configuredTimeBudgetMs - priorElapsedMs)
      : Infinity;
  const deadlineMono =
    configuredTimeBudgetMs !== undefined ? sessionStartMono + remainingBudgetMs : Infinity;

  const getElapsedActiveMs = () =>
    Math.max(0, Math.round(priorElapsedMs + Math.max(0, nowMs() - sessionStartMono)));
  const getRemainingTimeMs = () =>
    configuredTimeBudgetMs !== undefined
      ? Math.max(0, Math.round(deadlineMono - nowMs()))
      : undefined;

  let generationsCompleted = matchingCheckpoint?.generation ?? 1;
  let cursorBig: bigint = (() => {
    if (!matchingCheckpoint) return 0n;
    try {
      const parsed = BigInt(
        matchingCheckpoint.cursorIndexBig ?? String(matchingCheckpoint.cursorIndex)
      );
      return parsed >= 0n ? parsed : 0n;
    } catch {
      return BigInt(Math.max(0, matchingCheckpoint.cursorIndex));
    }
  })();
  let cursorIndex = clampBigIntToNumber(cursorBig);
  let fallbackCursorBig: bigint = (() => {
    if (!matchingCheckpoint?.fallbackCursorBig) return 0n;
    try {
      const parsed = BigInt(matchingCheckpoint.fallbackCursorBig);
      return parsed >= 0n ? parsed : 0n;
    } catch {
      return 0n;
    }
  })();
  let priorityCursor = matchingCheckpoint?.priorityCursor ?? 0;
  let drawAttemptCursor = matchingCheckpoint?.drawAttemptCursor ?? 0;
  let exhaustivelyTraversed = Boolean(matchingCheckpoint?.exhaustivelyTraversed);
  let pausedRequested = false;
  let cancelledRequested = false;
  let timeExpiredRequested = false;
  let savedPopulationGenomes: number[][] | undefined = matchingCheckpoint?.populationGenomes;
  let savedRngState: number | undefined = matchingCheckpoint?.rngState;
  let batchEvaluated = 0;

  if (configuredTimeBudgetMs !== undefined && remainingBudgetMs <= 0) {
    timeExpiredRequested = true;
    stoppedEarly = true;
  }

  const hasBatchCapacity = () =>
    explicitMaxBatch === null || batchEvaluated < explicitMaxBatch;

  const checkStopSignals = (): boolean => {
    if (signal?.aborted || options.shouldCancel?.()) {
      cancelledRequested = true;
      stoppedEarly = true;
      return true;
    }
    if (options.shouldPause?.()) {
      pausedRequested = true;
      stoppedEarly = true;
      return true;
    }
    if (configuredTimeBudgetMs !== undefined && nowMs() >= deadlineMono) {
      timeExpiredRequested = true;
      stoppedEarly = true;
      return true;
    }
    return false;
  };

  const buildProgressPayload = (executed: number, planned: number, generation?: number) => {
    const activeMs = getElapsedActiveMs();
    const sessionDeltaMs = Math.max(1, nowMs() - sessionStartMono);
    const evaluationsPerSec =
      batchEvaluated > 0 ? Number(((batchEvaluated * 1000) / sessionDeltaMs).toFixed(2)) : 0;
    return {
      executed,
      totalPlanned: planned,
      profitableCount,
      bestNetProfit,
      bestScore,
      generation,
      elapsedActiveMs: activeMs,
      remainingTimeMs: getRemainingTimeMs(),
      timeBudgetMs: configuredTimeBudgetMs,
      evaluationsPerSec,
    };
  };

  const YIELD_MS = 35;
  let lastYieldAt = wallNow();

  const maybeYield = async (executed: number, planned: number, generation?: number) => {
    const now = wallNow();
    if (now - lastYieldAt >= YIELD_MS) {
      onProgress?.(buildProgressPayload(executed, planned, generation));
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYieldAt = wallNow();
    }
  };

  const recordRun = (rawRun: OptimisationRun): OptimisationRun => {
    const executedAtUtc = new Date().toISOString();
    const traced = attachRunTraceability(rawRun, {
      config: cleanConfig,
      strategyId: strategy.id,
      dataset,
      testRunId,
      executedAtUtc,
    });
    if (traced.configFingerprint) {
      seenFingerprints.add(traced.configFingerprint);
    }
    runs.push(traced);
    if (traced.netProfit > bestNetProfit) bestNetProfit = traced.netProfit;
    if (traced.criterionScore > bestScore) bestScore = traced.criterionScore;
    if (meetsProfitabilityTarget(traced, options.minNetProfit, options.minWinningTrades)) {
      profitableCount++;
      foundProfitable = true;
      if (options.stopOnProfitable) {
        stoppedEarly = true;
      }
    }
    return traced;
  };

  const nextUntriedFallbackCandidate = (): {
    params: Record<string, StrategyParamValue>;
    genome: number[];
    fp: string;
  } | null => {
    while (fallbackCursorBig < totalSpaceBig) {
      const idx = fallbackCursorBig;
      fallbackCursorBig += 1n;
      const params = decodeMixedRadixCandidate(idx, validAxes, cleanBaseParams);
      if (isInvalidFastSlowPair(params)) continue;
      const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
      if (seenFingerprints.has(fp)) continue;

      const genome: number[] = new Array(validAxes.length);
      let rem = idx;
      for (let d = validAxes.length - 1; d >= 0; d--) {
        const len = BigInt(Math.max(1, validAxes[d].values.length));
        genome[d] = Number(rem % len);
        rem /= len;
      }
      return { params, genome, fp };
    }
    return null;
  };

  let totalPlanned =
    algorithm === 'disabled'
      ? 1
      : explicitMaxBatch !== null
        ? Math.min(runs.length + explicitMaxBatch, totalSpace)
        : totalSpace;

  if (algorithm === 'disabled') {
    const fp = computeConfigFingerprint(cleanConfig, strategy.id);
    if (!seenFingerprints.has(fp) && !checkStopSignals()) {
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        cleanConfig,
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true
      );
      const run = buildOptimisationRun(runs.length + 1, { ...cleanBaseParams }, res, criterion, 1);
      recordRun(run);
      batchEvaluated++;
      cursorBig = 1n;
      cursorIndex = 1;
      fallbackCursorBig = 1n;
    }
    exhaustivelyTraversed = cursorBig >= totalSpaceBig;
    onProgress?.(buildProgressPayload(runs.length, 1, 1));
  } else if (algorithm === 'genetic') {
    const popSize =
      explicitMaxBatch !== null
        ? Math.min(
            Math.max(1, explicitMaxBatch),
            Math.max(16, Math.min(72, Math.round(Math.sqrt(Math.max(1, explicitMaxBatch)) * 1.5))),
            totalSpace
          )
        : Math.min(72, Math.max(Math.min(16, totalSpace), Math.min(totalSpace, 72)));

    const prng = createStatefulPrng(
      savedRngState ?? ((validAxes.length * 997 + clampBigIntToNumber(totalSpaceBig)) >>> 0 || 997)
    );
    const rng = prng.next;
    const seenGenomes = new Set<string>();

    const runByFp = new Map<string, OptimisationRun>();
    for (const r of runs) {
      if (r.configFingerprint) runByFp.set(r.configFingerprint, r);
    }

    const randomValidGenome = (): number[] | null => {
      for (let attempt = 0; attempt < 48; attempt++) {
        drawAttemptCursor++;
        const g = validAxes.map((a) => Math.floor(rng() * a.values.length));
        const gKey = genomeKey(g);
        if (seenGenomes.has(gKey)) continue;
        const candParams = genomeToParams(g, validAxes, cleanBaseParams);
        if (isInvalidFastSlowPair(candParams)) continue;
        const fp = computeConfigFingerprint({ ...cleanConfig, params: candParams }, strategy.id);
        if (seenFingerprints.has(fp)) continue;
        return g;
      }
      return null;
    };

    let population: { genome: number[]; run: OptimisationRun }[] = [];
    if (matchingCheckpoint?.populationGenomes && matchingCheckpoint.populationGenomes.length > 0) {
      for (const g of matchingCheckpoint.populationGenomes) {
        if (g.length !== validAxes.length) continue;
        seenGenomes.add(genomeKey(g));
        const candParams = genomeToParams(g, validAxes, cleanBaseParams);
        const fp = computeConfigFingerprint({ ...cleanConfig, params: candParams }, strategy.id);
        const existingRun = runByFp.get(fp);
        if (existingRun) {
          population.push({ genome: g, run: existingRun });
        }
      }
    }

    let gen = generationsCompleted;
    let passCounter = runs.length;

    // 1) Initial population fill (falls back cleanly to systematic scan when space is small/dense)
    for (let i = population.length; i < popSize && hasBatchCapacity() && !stoppedEarly; i++) {
      if (checkStopSignals()) break;
      let g: number[] | null = validAxes.map((a, idx) =>
        i === 0
          ? 0
          : Math.min(
              a.values.length - 1,
              Math.floor(((i + idx * 3) / Math.max(1, popSize)) * a.values.length)
            )
      );
      const initialParams = genomeToParams(g, validAxes, cleanBaseParams);
      const initialFp = computeConfigFingerprint({ ...cleanConfig, params: initialParams }, strategy.id);
      if (
        seenGenomes.has(genomeKey(g)) ||
        seenFingerprints.has(initialFp) ||
        isInvalidFastSlowPair(initialParams)
      ) {
        g = randomValidGenome();
        if (!g) {
          const fb = nextUntriedFallbackCandidate();
          if (!fb) {
            exhaustivelyTraversed = true;
            break;
          }
          g = fb.genome;
        }
      }

      seenGenomes.add(genomeKey(g));
      const params = genomeToParams(g, validAxes, cleanBaseParams);
      const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
      if (seenFingerprints.has(fp)) continue;

      passCounter++;
      batchEvaluated++;
      cursorBig += 1n;
      cursorIndex = clampBigIntToNumber(cursorBig);
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      const traced = recordRun(buildOptimisationRun(passCounter, params, res, criterion, gen));
      population.push({ genome: g, run: traced });

      if (stoppedEarly) break;
      await maybeYield(runs.length, totalPlanned, gen);
    }

    // 2) Continuous evolutionary generations + exhaustive fallback until deadline or full space exhaustion
    while (!stoppedEarly && hasBatchCapacity() && !exhaustivelyTraversed && population.length > 0) {
      if (checkStopSignals()) break;
      gen++;
      generationsCompleted = gen;
      population.sort((a, b) => b.run.criterionScore - a.run.criterionScore);
      const eliteCount = Math.max(1, Math.min(population.length, Math.floor(population.length * 0.25)));
      const nextPop = population.slice(0, eliteCount);

      const pickParent = () => {
        const a = population[Math.floor(rng() * population.length)];
        const b = population[Math.floor(rng() * population.length)];
        return a.run.criterionScore >= b.run.criterionScore ? a.genome : b.genome;
      };

      let stalledAttempts = 0;
      const maxMutateTries = Math.max(16, popSize * 8);
      while (
        nextPop.length < popSize &&
        hasBatchCapacity() &&
        !stoppedEarly &&
        stalledAttempts < maxMutateTries
      ) {
        if (checkStopSignals()) break;
        stalledAttempts++;
        const p1 = pickParent();
        const p2 = pickParent();
        const child = p1.map((gene, idx) => {
          let g = rng() < 0.5 ? gene : p2[idx];
          if (rng() < 0.35) {
            const maxIdx = validAxes[idx].values.length - 1;
            const delta = rng() < 0.5 ? -1 : 1;
            g = Math.max(0, Math.min(maxIdx, g + delta));
          }
          return g;
        });

        const key = genomeKey(child);
        if (seenGenomes.has(key)) continue;
        const params = genomeToParams(child, validAxes, cleanBaseParams);
        if (isInvalidFastSlowPair(params)) continue;
        const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
        if (seenFingerprints.has(fp)) continue;

        seenGenomes.add(key);
        passCounter++;
        batchEvaluated++;
        cursorBig += 1n;
        cursorIndex = clampBigIntToNumber(cursorBig);
        const res = runBacktest(
          strategy,
          dataset,
          ticks,
          { ...cleanConfig, params },
          precomputedBars,
          precomputedTicksByBar,
          precomputedAskBounds,
          true,
          indicatorCache
        );
        const traced = recordRun(buildOptimisationRun(passCounter, params, res, criterion, gen));
        nextPop.push({ genome: child, run: traced });

        if (stoppedEarly) break;
        await maybeYield(runs.length, totalPlanned, gen);
      }

      while (
        nextPop.length < popSize &&
        !stoppedEarly &&
        hasBatchCapacity() &&
        !exhaustivelyTraversed
      ) {
        if (checkStopSignals()) break;
        let filler = randomValidGenome();
        if (!filler) {
          const fb = nextUntriedFallbackCandidate();
          if (!fb) {
            exhaustivelyTraversed = true;
            break;
          }
          filler = fb.genome;
        }
        seenGenomes.add(genomeKey(filler));
        const params = genomeToParams(filler, validAxes, cleanBaseParams);
        const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
        if (seenFingerprints.has(fp)) continue;

        passCounter++;
        batchEvaluated++;
        cursorBig += 1n;
        cursorIndex = clampBigIntToNumber(cursorBig);
        const res = runBacktest(
          strategy,
          dataset,
          ticks,
          { ...cleanConfig, params },
          precomputedBars,
          precomputedTicksByBar,
          precomputedAskBounds,
          true,
          indicatorCache
        );
        const traced = recordRun(buildOptimisationRun(passCounter, params, res, criterion, gen));
        nextPop.push({ genome: filler, run: traced });
        await maybeYield(runs.length, totalPlanned, gen);
      }

      // If elites already fill small popSize and no new candidates ran this gen, sweep remaining space cleanly
      if (nextPop.length <= eliteCount && hasBatchCapacity() && !stoppedEarly && !exhaustivelyTraversed) {
        const fb = nextUntriedFallbackCandidate();
        if (!fb) {
          exhaustivelyTraversed = true;
          break;
        }
        if (!checkStopSignals()) {
          seenGenomes.add(genomeKey(fb.genome));
          passCounter++;
          batchEvaluated++;
          cursorBig += 1n;
          cursorIndex = clampBigIntToNumber(cursorBig);
          const res = runBacktest(
            strategy,
            dataset,
            ticks,
            { ...cleanConfig, params: fb.params },
            precomputedBars,
            precomputedTicksByBar,
            precomputedAskBounds,
            true,
            indicatorCache
          );
          const traced = recordRun(buildOptimisationRun(passCounter, fb.params, res, criterion, gen));
          nextPop.push({ genome: fb.genome, run: traced });
          await maybeYield(runs.length, totalPlanned, gen);
        }
      }

      population = nextPop;
    }

    // Drain any remaining candidates if random draws missed the final items of a finite space
    if (!stoppedEarly && !exhaustivelyTraversed && hasBatchCapacity() && population.length === 0) {
      exhaustivelyTraversed = true;
    }

    savedPopulationGenomes = population.map((p) => p.genome);
    savedRngState = prng.getState();

    onProgress?.(buildProgressPayload(runs.length, totalPlanned, generationsCompleted));
  } else if (algorithm === 'monte_carlo' || algorithm === 'gemini_ai') {
    const sanitizedPriority =
      algorithm === 'gemini_ai' && Array.isArray(options.priorityCombinations)
        ? options.priorityCombinations.map((p) => sanitizeParamsToStrategy(strategy, p))
        : [];

    const baseSeed =
      (options.seed ?? (algorithm === 'gemini_ai' ? 88421 : 777123)) + validAxes.length * 131;
    const prng = createStatefulPrng(savedRngState ?? baseSeed);
    let passCounter = runs.length;

    // 1) Replay any untested Gemini AI priority hypotheses from persisted cursor
    while (
      priorityCursor < sanitizedPriority.length &&
      hasBatchCapacity() &&
      !stoppedEarly
    ) {
      if (checkStopSignals()) break;
      const params = sanitizedPriority[priorityCursor];
      priorityCursor++;
      if (isInvalidFastSlowPair(params)) continue;
      const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
      if (seenFingerprints.has(fp)) continue;

      passCounter++;
      batchEvaluated++;
      cursorBig += 1n;
      cursorIndex = clampBigIntToNumber(cursorBig);
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      recordRun(buildOptimisationRun(passCounter, params, res, criterion));
      if (stoppedEarly) break;
      await maybeYield(runs.length, totalPlanned);
    }

    // 2) Continuous stateful PRNG sampling with automatic systematic fallback to exhaust finite spaces
    let collisionStreak = 0;
    while (hasBatchCapacity() && !exhaustivelyTraversed && !stoppedEarly) {
      if (checkStopSignals()) break;

      let candidate: Record<string, StrategyParamValue> | null = null;
      if (collisionStreak < 48) {
        drawAttemptCursor++;
        const proposed: Record<string, StrategyParamValue> = { ...cleanBaseParams };
        for (let d = 0; d < validAxes.length; d++) {
          const vals = validAxes[d].values;
          const idx = Math.floor(prng.next() * vals.length);
          proposed[validAxes[d].key] = vals[idx];
        }
        savedRngState = prng.getState();

        if (!isInvalidFastSlowPair(proposed)) {
          const fp = computeConfigFingerprint({ ...cleanConfig, params: proposed }, strategy.id);
          if (!seenFingerprints.has(fp)) {
            candidate = proposed;
            collisionStreak = 0;
          } else {
            collisionStreak++;
          }
        } else {
          collisionStreak++;
        }
      } else {
        const fb = nextUntriedFallbackCandidate();
        if (!fb) {
          exhaustivelyTraversed = true;
          break;
        }
        candidate = fb.params;
      }

      if (!candidate) continue;

      passCounter++;
      batchEvaluated++;
      cursorBig += 1n;
      cursorIndex = clampBigIntToNumber(cursorBig);
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params: candidate },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      recordRun(buildOptimisationRun(passCounter, candidate, res, criterion));
      if (stoppedEarly) break;
      await maybeYield(runs.length, totalPlanned);
    }

    savedRngState = prng.getState();
    onProgress?.(buildProgressPayload(runs.length, totalPlanned));
  } else {
    // Exhaustive Grid (slow_complete): O(axes.length) mixed-radix streaming with zero run cap
    let passCounter = runs.length;

    while (cursorBig < totalSpaceBig && hasBatchCapacity() && !stoppedEarly) {
      if (checkStopSignals()) break;
      const params = decodeMixedRadixCandidate(cursorBig, validAxes, cleanBaseParams);
      cursorBig += 1n;
      cursorIndex = clampBigIntToNumber(cursorBig);
      fallbackCursorBig = cursorBig;

      if (isInvalidFastSlowPair(params)) continue;
      const fp = computeConfigFingerprint({ ...cleanConfig, params }, strategy.id);
      if (seenFingerprints.has(fp)) continue;

      passCounter++;
      batchEvaluated++;
      const res = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );

      recordRun(buildOptimisationRun(passCounter, params, res, criterion));

      if (stoppedEarly) {
        onProgress?.(buildProgressPayload(runs.length, totalPlanned));
        break;
      }

      await maybeYield(runs.length, totalPlanned);
    }

    exhaustivelyTraversed = cursorBig >= totalSpaceBig;
    onProgress?.(buildProgressPayload(runs.length, totalPlanned));
  }

  runs.sort((a, b) => b.criterionScore - a.criterionScore);
  const top10ByProfitToDrawdown = extractTop10ByProfitToDrawdown(runs);
  const bestByCriteria = extractBestRunsByCriteria(runs, cleanConfig.initialCapital);

  let pboEstimatePct: number | null = null;
  if (runs.length >= 4 && precomputedBars.length >= 20) {
    const annScale = Math.sqrt(
      periodsPerYearForTimeframe(cleanConfig.timeframe, dataset.assetClass === 'Crypto')
    );
    const empiricalTrialSharpes = runs.map((r) => r.sharpeRatio / Math.max(1, annScale));
    const topSample = runs.slice(0, Math.min(20, runs.length));
    const trialCurves: number[][] = [];
    for (const r of topSample) {
      const checkRes = runBacktest(
        strategy,
        dataset,
        ticks,
        { ...cleanConfig, params: r.params },
        precomputedBars,
        precomputedTicksByBar,
        precomputedAskBounds,
        true,
        indicatorCache
      );
      const barRets =
        (checkRes.analytics as BacktestAnalytics & { fastBarReturns?: number[] }).fastBarReturns || [];
      if (barRets.length > 5) {
        r.deflatedSharpeRatio = computeDeflatedSharpeRatio(
          barRets,
          runs.length,
          undefined,
          empiricalTrialSharpes
        );
        r.isOverfitWarning = r.totalTrades < 20 || r.deflatedSharpeRatio < 0.5;
        trialCurves.push(barRets);
      }
    }
    pboEstimatePct = estimatePboFromTrialCurves(trialCurves);
  }

  const t1 = nowMs();
  const elapsedActiveMs = getElapsedActiveMs();
  const nowIso = new Date().toISOString();
  const effectiveTestedCount = exhaustivelyTraversed
    ? totalSpace
    : searchMode === 'exhaustive'
      ? Math.min(totalSpace, clampBigIntToNumber(cursorBig))
      : seenFingerprints.size;
  totalPlanned = runs.length;

  const terminal = resolveLoopTerminalStatus({
    testedCount: effectiveTestedCount,
    totalConfigurationSpace: totalSpace,
    paused: pausedRequested,
    cancelled: cancelledRequested,
    failed: false,
    timeExpired: timeExpiredRequested,
    elapsedActiveMs,
    timeBudgetMs: configuredTimeBudgetMs,
    searchMode,
    exhaustivelyTraversed,
  });

  const checkpoint = finalizeCheckpoint({
    testRunId,
    strategyId: strategy.id,
    symbol: cleanConfig.symbol,
    timeframe: cleanConfig.timeframe,
    algorithm,
    criterion,
    searchMode,
    configSpaceHash: spaceHash,
    totalConfigurationSpace: totalSpace,
    totalConfigurationSpaceBig: totalSpaceBig.toString(),
    remainingCombinations: terminal.remainingCombinations,
    testedFingerprints: Array.from(seenFingerprints),
    cursorIndex,
    cursorIndexBig: cursorBig.toString(),
    fallbackCursorBig: fallbackCursorBig.toString(),
    priorityCursor,
    drawAttemptCursor,
    exhaustivelyTraversed,
    ...(algorithm === 'genetic' ? { generation: generationsCompleted } : {}),
    ...(savedPopulationGenomes ? { populationGenomes: savedPopulationGenomes } : {}),
    ...(savedRngState !== undefined ? { rngState: savedRngState } : {}),
    ...(configuredTimeBudgetMs !== undefined ? { timeBudgetMs: configuredTimeBudgetMs } : {}),
    elapsedActiveMs,
    status: terminal.status,
    terminationReason: terminal.terminationReason,
    ...(pausedRequested ? { pausedAtUtc: nowIso } : {}),
    updatedAtUtc: nowIso,
  });

  return {
    runs,
    top10ByProfitToDrawdown,
    bestByCriteria,
    algorithm,
    criterion,
    searchMode,
    totalPlanned,
    totalExecuted: runs.length,
    ...(algorithm === 'genetic' ? { generationsCompleted } : {}),
    profitableCount,
    stoppedEarly,
    foundProfitable,
    pboEstimatePct,
    elapsedMs: Math.max(1, Math.round(t1 - t0)),
    ...(configuredTimeBudgetMs !== undefined ? { timeBudgetMs: configuredTimeBudgetMs } : {}),
    elapsedActiveMs,
    spaceExhausted: exhaustivelyTraversed,
    testRunId,
    loopStatus: terminal.status,
    terminationReason: terminal.terminationReason,
    totalConfigurationSpace: totalSpace,
    totalConfigurationSpaceBig: totalSpaceBig.toString(),
    remainingCombinations: terminal.remainingCombinations,
    appVersion: MEVO_APP_VERSION,
    datasetId,
    datasetVersion,
    checkpoint,
    strategyId: strategy.id,
    strategyName: strategy.name,
    symbol: cleanConfig.symbol,
    timeframe: cleanConfig.timeframe,
    dateFrom: cleanConfig.dateFrom,
    dateTo: cleanConfig.dateTo,
    initialCapital: cleanConfig.initialCapital,
    modellingMode: resolveModellingMode(cleanConfig),
    provider: dataset.provider,
    provenanceType: dataset.provenanceType,
    quoteProvenance: dataset.quoteProvenance,
    isSyntheticData: dataset.isSynthetic,
    datasetFingerprint: dataset.dataQualityReport?.fingerprint ?? dataset.cloudFingerprint,
    createdAt: nowIso,
  };
}

export function runOptimisationGrid(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  baseConfig: BacktestConfig,
  paramA: { key: string; values: number[] },
  paramB: { key: string; values: number[] }
): OptimisationRun[] {
  const summary = runOptimisationSearch(strategy, dataset, ticks, baseConfig, {
    axes: [
      { key: paramA.key, values: paramA.values },
      { key: paramB.key, values: paramB.values },
    ],
    algorithm: 'slow_complete',
    criterion: 'balance_max',
    stopOnProfitable: false,
    minNetProfit: 0,
    minWinningTrades: 1,
    maxCombinations: 1000,
  });
  return summary.runs;
}

function escapeCsvCell(value: string | number | null | undefined, isNumeric = false): string {
  if (value === null || value === undefined) return '';
  if (isNumeric && typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let s = String(value);
  if (!isNumeric && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function exportReportCsv(result: BacktestResult): string {
  const header = [
    'Trade ID',
    'Direction',
    'Entry Time (UTC)',
    'Exit Time (UTC)',
    'Entry Price',
    'Exit Price',
    'Volume',
    'Stop Loss',
    'Take Profit',
    'Gross PnL',
    'Commission',
    'Slippage',
    'Net PnL',
    'Return %',
    'Exit Reason',
    'Spread Cost',
    'Swap Cost',
    'Strategy',
    'Symbol',
    'Timeframe',
    'Date From',
    'Date To',
    'Provider',
    'Provenance',
    'Synthetic Data',
    'Dataset Fingerprint',
  ].join(',');

  const fmtNum = (val: number | null | undefined, dec: number): string =>
    typeof val === 'number' && Number.isFinite(val) ? val.toFixed(dec) : '0.00';

  const priceDec =
    result.config.symbol.includes('JPY') || result.config.symbol.includes('XAU')
      ? 3
      : result.config.symbol.endsWith('USDT')
        ? 2
        : 5;

  const provLabel =
    result.dataQuality.summary?.quoteProvenance ?? result.provenanceType ?? 'unknown';
  const fingerprint = result.dataQuality.summary?.fingerprint ?? '';

  const rows = result.trades.map((t) => {
    const entryIso =
      Number.isFinite(t.entryTime) && t.entryTime > 0 ? new Date(t.entryTime).toISOString() : '';
    const exitIso =
      Number.isFinite(t.exitTime) && t.exitTime > 0 ? new Date(t.exitTime).toISOString() : '';
    return [
      escapeCsvCell(t.id),
      escapeCsvCell(t.direction.toUpperCase()),
      escapeCsvCell(entryIso),
      escapeCsvCell(exitIso),
      fmtNum(t.entryPrice, priceDec),
      fmtNum(t.exitPrice, priceDec),
      fmtNum(t.volume, 2),
      t.sl !== null && Number.isFinite(t.sl) ? t.sl.toFixed(priceDec) : '',
      t.tp !== null && Number.isFinite(t.tp) ? t.tp.toFixed(priceDec) : '',
      fmtNum(t.grossPnl, 2),
      fmtNum(t.commission, 2),
      fmtNum(t.slippageCost, 2),
      fmtNum(t.netPnl, 2),
      fmtNum(t.returnPct, 2),
      escapeCsvCell(t.exitReason),
      fmtNum(t.spreadCost, 2),
      fmtNum(t.swapCost ?? 0, 2),
      escapeCsvCell(result.config.strategyName),
      escapeCsvCell(result.config.symbol),
      escapeCsvCell(result.config.timeframe),
      escapeCsvCell(result.config.dateFrom),
      escapeCsvCell(result.config.dateTo),
      escapeCsvCell(result.dataQuality.provider || result.config.provider),
      escapeCsvCell(provLabel),
      result.isSyntheticData ? 'true' : 'false',
      escapeCsvCell(fingerprint),
    ].join(',');
  });

  return [header, ...rows].join('\n');
}

export function exportReportHtml(result: BacktestResult): string {
  const a = result.analytics;
  const c = result.config;
  const modeLabel = getModellingLabel(resolveModellingMode(c));

  const tradeRows = result.trades
    .slice(0, 150)
    .map((t) => {
      const entryIso =
        Number.isFinite(t.entryTime) && t.entryTime > 0
          ? new Date(t.entryTime).toISOString().replace('T', ' ').slice(0, 19)
          : 'N/A';
      const exitIso =
        Number.isFinite(t.exitTime) && t.exitTime > 0
          ? new Date(t.exitTime).toISOString().replace('T', ' ').slice(0, 19)
          : 'N/A';
      return `
      <tr>
        <td>${escapeHtml(t.id)}</td>
        <td>${escapeHtml(t.direction.toUpperCase())}</td>
        <td>${escapeHtml(entryIso)}</td>
        <td>${escapeHtml(exitIso)}</td>
        <td>${t.entryPrice.toFixed(5)}</td>
        <td>${t.exitPrice.toFixed(5)}</td>
        <td>${t.volume.toFixed(2)}</td>
        <td style="color:${t.netPnl >= 0 ? '#16a34a' : '#dc2626'}">${t.netPnl.toFixed(2)}</td>
        <td>${escapeHtml(t.exitReason)}</td>
      </tr>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>MEVO QUANT LAB Report — ${escapeHtml(c.strategyName)} (${escapeHtml(c.symbol)})</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:#0b0f17; color:#f1f5f9; padding:32px; }
  h1,h2 { margin:0 0 8px 0; }
  .meta { color:#94a3b8; font-size:13px; margin-bottom:24px; }
  .grid { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-bottom:24px; }
  .card { background:#111827; border:1px solid #1e293b; padding:16px; border-radius:8px; }
  .label { color:#94a3b8; font-size:12px; }
  .val { font-size:20px; font-weight:700; margin-top:4px; font-variant-numeric:tabular-nums; }
  table { width:100%; border-collapse:collapse; font-size:12px; background:#111827; border:1px solid #1e293b; }
  th, td { padding:8px 10px; border-bottom:1px solid #1e293b; text-align:left; font-variant-numeric:tabular-nums; }
  th { color:#94a3b8; background:#0f172a; }
</style>
</head>
<body>
  <h1>MEVO QUANT LAB — Strategy Backtest Report</h1>
  <div class="meta">
    Strategy: ${escapeHtml(c.strategyName)} · Engine: ${escapeHtml(result.engineVersion)} · Symbol: ${escapeHtml(c.symbol)} (${escapeHtml(c.timeframe)}) ·
    Mode: ${escapeHtml(modeLabel)} · Provider: ${escapeHtml(result.dataQuality.provider)} (${result.dataQuality.validTicksPct}% valid)
  </div>
  <div class="grid">
    <div class="card"><div class="label">Net Simulated Profit</div><div class="val">$${a.netProfit.toFixed(2)} (${a.netProfitPct.toFixed(2)}%)</div></div>
    <div class="card"><div class="label">Max Equity Drawdown</div><div class="val">${a.maxDrawdownPct.toFixed(2)}% ($${a.maxDrawdown.toFixed(2)})</div></div>
    <div class="card"><div class="label">Win Rate</div><div class="val">${a.winRate.toFixed(1)}% (${a.winningTrades}/${a.totalTrades})</div></div>
    <div class="card"><div class="label">Profit Factor / Sharpe</div><div class="val">${a.profitFactor.toFixed(2)} / ${a.sharpeRatio.toFixed(2)}</div></div>
  </div>
  <h2>Trade Ledger (showing ${Math.min(150, result.trades.length)} of ${result.trades.length})</h2>
  <table>
    <thead>
      <tr><th>ID</th><th>Side</th><th>Entry UTC</th><th>Exit UTC</th><th>Entry</th><th>Exit</th><th>Vol</th><th>Net PnL ($)</th><th>Reason</th></tr>
    </thead>
    <tbody>${tradeRows}</tbody>
  </table>
</body>
</html>`;
}
