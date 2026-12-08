import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  CandlestickChart as CandlestickIcon,
  CheckCircle2,
  CheckSquare,
  Cpu,
  Database,
  Download,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  TrendingUp,
  XSquare,
} from 'lucide-react';
import {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  GeminiCombinationPlan,
  GenericAxisConfig,
  ModellingMode,
  OptimizationAlgorithm,
  OptimizationCriterion,
  OptimisationRun,
  OptimisationSearchSummary,
  SimulationMode,
  StrategyDefinition,
  StrategyParamValue,
  TestingLoopStatus,
  TickRecord,
  Timeframe,
} from '../types/quant';
import {
  runBacktest,
  runOptimisationSearchAsync,
} from '../engine/backtestEngine';
import { generateHistoricalTicks } from '../engine/marketData';
import { filterTicksByDateWindow, validateDateWindow } from '../engine/archiveManagement';
import {
  MODELLING_OPTIONS,
  modellingToSimulationMode,
  OPTIMIZATION_ALGORITHM_OPTIONS,
  OPTIMIZATION_CRITERION_OPTIONS,
  resolveModellingMode,
} from '../engine/mt5Bridge';
import {
  buildGenericAxesConfig,
  GenericScaleMode,
  sanitizeParamsToStrategy,
  setAllTunableAxesEnabled,
} from '../engine/genericOptimiser';
import {
  MIN_TIME_BUDGET_MS,
  TIME_BUDGET_PRESETS_MS,
  canResumeCheckpoint,
  computeConfigSpaceHash,
  createTestRunId,
  extractBestRunsByCriteria,
  formatDurationMs,
  resolveAlgorithmSearchMode,
  validateTestingLoopConfiguration,
} from '../engine/testingLoop';
import {
  clearLocalOptimisationCheckpoint,
  loadLocalOptimisationCheckpoint,
  saveLocalOptimisationCheckpoint,
  type WorkspaceLoopSettingsSnapshot,
} from '../utils/testingLoopCheckpointStore';
import { applyGeminiDirectivesToAxes } from '../engine/geminiDirector';
import { classifyBarRegimes } from '../engine/regimes';
import { generateMt5SetFile } from '../engine/strategyImport';
import {
  downloadTextFile,
  exportOptimisationCsv,
  exportOptimisationJson,
  validateBacktestInputs,
} from '../engine/reportExports';
import {
  buildWatchlistSparkline,
  computeAttemptQualityScore,
  computeConfigFingerprint,
  computeDailyPnlSeries,
  computeManualComparisonDelta,
  computeWeekdayPerformance,
  filterAndGroupWatchlist,
  splitTicksInSampleOutOfSample,
  type WatchlistFilterTab,
} from '../engine/workspaceHelpers';
import { CandlestickChart } from './CandlestickChart';
import { D3EquityChart } from './D3EquityChart';
import { EquityChart } from './EquityChart';
import { MonteCarloPanel } from './MonteCarloPanel';
import { DailyWeekdayCharts } from './workspace/DailyWeekdayCharts';
import { PropFirmEvaluationPanel } from './workspace/PropFirmEvaluationPanel';
import { SparklineSvg } from './workspace/SparklineSvg';

export interface InteractiveWorkspaceViewProps {
  strategy: StrategyDefinition;
  datasets: DatasetInfo[];
  customTicksMap: Record<string, TickRecord[]>;
  config: BacktestConfig;
  savedSummary?: OptimisationSearchSummary | null;
  persistenceUserKey?: string;
  userEmail?: string;
  userDisplayName?: string;
  isAdmin?: boolean;
  isE2eFixture?: boolean;
  autoRunTrigger?: number;
  onEnsureTicksForRange?: (
    symbol: string,
    dateFrom: string,
    dateTo: string
  ) => Promise<TickRecord[]>;
  onOptimisationComplete?: (summary: OptimisationSearchSummary) => void | Promise<void>;
  onResetCheckpoint?: () => void;
  onUpdateConfig: (partial: Partial<BacktestConfig>) => void;
  onApplyParamsToWorkspace: (
    params: Record<string, StrategyParamValue>,
    periodOverride?: {
      symbol: string;
      timeframe: Timeframe;
      dateFrom: string;
      dateTo: string;
      simulationMode?: SimulationMode;
      modellingMode?: ModellingMode;
    }
  ) => void;
}

type AssistantTab = 'loop' | 'plan';
type PlanMode = 'manual' | 'automated';
type ChartDisplayTab = 'performance' | 'candlestick' | 'equity';
type ResultsTab = 'passes' | 'trades' | 'monte_carlo' | 'prop_evaluation';
type SampleFilterTab = 'full' | 'in_sample' | 'out_of_sample';

const CHART_RANGE_PRESETS = [
  { label: '7D', days: 7 },
  { label: '14D', days: 14 },
  { label: '1M', days: 30 },
  { label: '3M', days: 90 },
  { label: '6M', days: 180 },
  { label: '1Y', days: 365 },
] as const;

function resolveInitialLoopState(summary: OptimisationSearchSummary | null | undefined): TestingLoopStatus {
  if (!summary) return 'idle';
  if (
    summary.loopStatus &&
    summary.loopStatus !== 'running' &&
    summary.loopStatus !== 'pausing' &&
    summary.loopStatus !== 'resuming'
  ) {
    return summary.loopStatus;
  }
  if (summary.checkpoint && summary.checkpoint.remainingCombinations > 0) {
    return summary.checkpoint.status;
  }
  if (summary.totalExecuted > 0) {
    if (summary.spaceExhausted) return 'exhausted';
    return (summary.remainingCombinations ?? 0) === 0 && summary.searchMode === 'exhaustive'
      ? 'exhausted'
      : 'completed';
  }
  return 'idle';
}

export const InteractiveWorkspaceView: React.FC<InteractiveWorkspaceViewProps> = ({
  strategy,
  datasets,
  customTicksMap,
  config,
  savedSummary = null,
  persistenceUserKey = 'local',
  userEmail = 'trader@mevo.local',
  userDisplayName = 'Trader',
  isAdmin = false,
  isE2eFixture = false,
  autoRunTrigger = 0,
  onEnsureTicksForRange,
  onOptimisationComplete,
  onResetCheckpoint,
  onUpdateConfig,
  onApplyParamsToWorkspace,
}) => {
  // Section A tabs & modes
  const [assistantTab, setAssistantTab] = useState<AssistantTab>('loop');
  const [planMode, setPlanMode] = useState<PlanMode>('automated');
  const [loopState, setLoopState] = useState<TestingLoopStatus>(() =>
    resolveInitialLoopState(savedSummary)
  );
  const [assistantInput, setAssistantInput] = useState('');
  const [isGeminiLoading, setIsGeminiLoading] = useState(false);
  const [geminiPlan, setGeminiPlan] = useState<GeminiCombinationPlan | null>(null);
  const [geminiError, setGeminiError] = useState<string | null>(null);

  // Section B & D tabs
  const [chartTab, setChartTab] = useState<ChartDisplayTab>('performance');
  const [resultsTab, setResultsTab] = useState<ResultsTab>('passes');
  const [sampleSplitPct, setSampleSplitPct] = useState<number>(68);
  const [sampleFocus, setSampleFocus] = useState<SampleFilterTab>('full');
  const [resultsViewMode, setResultsViewMode] = useState<'top10' | 'all'>('top10');
  const [filterProfitableOnly, setFilterProfitableOnly] = useState<boolean>(false);

  // Section C watchlist filters
  const [watchlistQuery, setWatchlistQuery] = useState('');
  const [watchlistFilter, setWatchlistFilter] = useState<WatchlistFilterTab>('all');

  // Manual & automated configuration draft state
  const [draftSymbol, setDraftSymbol] = useState(config.symbol);
  const [draftTimeframe, setDraftTimeframe] = useState<Timeframe>(config.timeframe);
  const [draftDateFrom, setDraftDateFrom] = useState(config.dateFrom);
  const [draftDateTo, setDraftDateTo] = useState(config.dateTo);
  const [draftCapital, setDraftCapital] = useState(config.initialCapital);
  const [draftLotSize, setDraftLotSize] = useState(config.lotSize);
  const [draftSpread, setDraftSpread] = useState(config.spreadPips);
  const [draftCommission, setDraftCommission] = useState(config.commissionPerLot);
  const [draftModelling, setDraftModelling] = useState<ModellingMode>(resolveModellingMode(config));
  const [draftParams, setDraftParams] = useState<Record<string, StrategyParamValue>>(
    sanitizeParamsToStrategy(strategy, config.params)
  );

  // Testing Loop configuration (User-Defined Time-Bounded Continuous Search)
  const [optAlgorithm, setOptAlgorithm] = useState<OptimizationAlgorithm>('genetic');
  const [optCriterion, setOptCriterion] = useState<OptimizationCriterion>('profit_to_drawdown_max');
  const [scaleMode, setScaleMode] = useState<GenericScaleMode>('deep');
  const [timeBudgetMs, setTimeBudgetMs] = useState<number>(0);
  const [timeUnit, setTimeUnit] = useState<'sec' | 'min' | 'hr'>('min');
  const [timeBudgetTouched, setTimeBudgetTouched] = useState<boolean>(false);
  const [durationDraftRaw, setDurationDraftRaw] = useState<string>('');
  const [minNetProfit, setMinNetProfit] = useState<number>(1);
  const [minWinningTrades, setMinWinningTrades] = useState<number>(1);
  const [genericAxes, setGenericAxes] = useState<GenericAxisConfig[]>(() =>
    buildGenericAxesConfig(strategy, 'deep')
  );

  // Active execution, manual comparison, IS/OOS splits & sweep results
  const [activeResult, setActiveResult] = useState<BacktestResult | null>(null);
  const [previousManualResult, setPreviousManualResult] = useState<BacktestResult | null>(null);
  const [inSampleResult, setInSampleResult] = useState<BacktestResult | null>(null);
  const [outOfSampleResult, setOutOfSampleResult] = useState<BacktestResult | null>(null);
  const [optimisationSummary, setOptimisationSummary] = useState<OptimisationSearchSummary | null>(
    savedSummary
  );
  const [selectedRun, setSelectedRun] = useState<OptimisationRun | null>(
    savedSummary?.top10ByProfitToDrawdown?.[0] ?? null
  );
  const [selectedTradeId, setSelectedTradeId] = useState<string | null>(null);
  const [focusBarIndex, setFocusBarIndex] = useState<number | null>(null);
  const [appliedWorkspaceRunId, setAppliedWorkspaceRunId] = useState<string | null>(null);

  // Testing loop live telemetry
  const [loopProgress, setLoopProgress] = useState<{
    executed: number;
    totalPlanned: number;
    profitableCount: number;
    bestNetProfit: number;
    bestScore: number;
    generation?: number;
    elapsedActiveMs: number;
    remainingTimeMs: number;
    timeBudgetMs: number;
    evaluationsPerSec: number;
  }>({
    executed: savedSummary?.totalExecuted ?? 0,
    totalPlanned: savedSummary?.totalPlanned ?? 0,
    profitableCount: savedSummary?.profitableCount ?? 0,
    bestNetProfit: savedSummary?.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity,
    bestScore: savedSummary?.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity,
    generation: savedSummary?.generationsCompleted,
    elapsedActiveMs: savedSummary?.elapsedActiveMs ?? savedSummary?.checkpoint?.elapsedActiveMs ?? 0,
    remainingTimeMs: Math.max(
      0,
      (savedSummary?.timeBudgetMs ?? savedSummary?.checkpoint?.timeBudgetMs ?? 0) -
        (savedSummary?.elapsedActiveMs ?? savedSummary?.checkpoint?.elapsedActiveMs ?? 0)
    ),
    timeBudgetMs: savedSummary?.timeBudgetMs ?? savedSummary?.checkpoint?.timeBudgetMs ?? 0,
    evaluationsPerSec: 0,
  });
  const [liveWallClockTick, setLiveWallClockTick] = useState<number>(0);
  const [statusMessage, setStatusMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [checkpointRecoveryError, setCheckpointRecoveryError] = useState<{
    status: 'corrupt' | 'incompatible_version';
    reason: string;
  } | null>(null);

  const timeBudgetInputRef = useRef<HTMLInputElement | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const pauseRequestedRef = useRef<boolean>(false);
  const cancelRequestedRef = useRef<boolean>(false);
  const lastHandledTriggerRef = useRef<number>(0);
  const lastSyncedSavedSummaryRef = useRef<OptimisationSearchSummary | null>(savedSummary);
  const settingsHydratedRef = useRef<boolean>(false);
  const hydratedStrategyKeyRef = useRef<string | null>(null);
  const activeClockAnchorRef = useRef<{
    sessionStartMono: number;
    priorElapsedMs: number;
    sessionBudgetMs: number;
  } | null>(null);

  const isLoopBusy =
    loopState === 'running' || loopState === 'pausing' || loopState === 'resuming';

  useEffect(() => {
    if (!isLoopBusy) return;
    const timer = window.setInterval(() => {
      setLiveWallClockTick((t) => t + 1);
    }, 250);
    return () => window.clearInterval(timer);
  }, [isLoopBusy]);

  // Sync draft state when parent config changes
  useEffect(() => {
    setDraftSymbol(config.symbol);
    setDraftTimeframe(config.timeframe);
    setDraftDateFrom(config.dateFrom);
    setDraftDateTo(config.dateTo);
    setDraftCapital(config.initialCapital);
    setDraftLotSize(config.lotSize);
    setDraftSpread(config.spreadPips);
    setDraftCommission(config.commissionPerLot);
    setDraftModelling(resolveModellingMode(config));
    setDraftParams(sanitizeParamsToStrategy(strategy, config.params));
  }, [config, strategy]);

  const paramSchemaSignature = useMemo(
    () => strategy.params.map((p) => `${p.key}:${p.type}`).join('|'),
    [strategy.params]
  );

  // Hydrate persisted v2 checkpoint & workspace loop settings when strategy or user changes
  useEffect(() => {
    cancelRequestedRef.current = true;
    abortRef.current?.abort();
    settingsHydratedRef.current = false;
    lastSyncedSavedSummaryRef.current = savedSummary;

    const hydrationKey = `${persistenceUserKey}::${strategy.id}::${paramSchemaSignature}`;
    hydratedStrategyKeyRef.current = hydrationKey;
    const localLoad = loadLocalOptimisationCheckpoint(persistenceUserKey, strategy.id);

    let effectiveSummary: OptimisationSearchSummary | null = savedSummary ?? null;
    if (localLoad.status === 'corrupt' || localLoad.status === 'incompatible_version') {
      setCheckpointRecoveryError({
        status: localLoad.status,
        reason: localLoad.reason,
      });
      setGenericAxes(buildGenericAxesConfig(strategy, scaleMode));
      setStatusMessage({
        ok: false,
        text: localLoad.reason,
      });
    } else {
      setCheckpointRecoveryError(null);
      const restoredSettings = localLoad.settings;
      if (restoredSettings) {
        const nextScale = restoredSettings.scaleMode || 'deep';
        setOptAlgorithm(restoredSettings.optAlgorithm);
        setOptCriterion(restoredSettings.optCriterion);
        setScaleMode(nextScale);
        setTimeBudgetMs(restoredSettings.timeBudgetMs);
        setTimeBudgetTouched(restoredSettings.timeBudgetMs > 0);
        setDurationDraftRaw(restoredSettings.timeBudgetMs <= 0 ? '' : 'valid');
        if (restoredSettings.timeBudgetMs > 0 && restoredSettings.timeBudgetMs % 3_600_000 === 0) {
          setTimeUnit('hr');
        } else if (restoredSettings.timeBudgetMs > 0 && restoredSettings.timeBudgetMs % 60_000 !== 0) {
          setTimeUnit('sec');
        } else {
          setTimeUnit('min');
        }
        setMinNetProfit(restoredSettings.minNetProfit);
        setMinWinningTrades(restoredSettings.minWinningTrades);
        if (Number.isFinite(restoredSettings.sampleSplitPct)) {
          setSampleSplitPct(restoredSettings.sampleSplitPct);
        }
        const defaultAxes = buildGenericAxesConfig(strategy, nextScale);
        const byKey = new Map(restoredSettings.genericAxes.map((ax) => [ax.key, ax]));
        setGenericAxes(defaultAxes.map((ax) => byKey.get(ax.key) ?? ax));

        const configPatch: Partial<BacktestConfig> = {};
        if (restoredSettings.symbol) {
          setDraftSymbol(restoredSettings.symbol);
          configPatch.symbol = restoredSettings.symbol;
        }
        if (restoredSettings.timeframe) {
          setDraftTimeframe(restoredSettings.timeframe as Timeframe);
          configPatch.timeframe = restoredSettings.timeframe as Timeframe;
        }
        if (restoredSettings.dateFrom) {
          setDraftDateFrom(restoredSettings.dateFrom);
          configPatch.dateFrom = restoredSettings.dateFrom;
        }
        if (restoredSettings.dateTo) {
          setDraftDateTo(restoredSettings.dateTo);
          configPatch.dateTo = restoredSettings.dateTo;
        }
        if (typeof restoredSettings.initialCapital === 'number') {
          setDraftCapital(restoredSettings.initialCapital);
          configPatch.initialCapital = restoredSettings.initialCapital;
        }
        if (typeof restoredSettings.lotSize === 'number') {
          setDraftLotSize(restoredSettings.lotSize);
          configPatch.lotSize = restoredSettings.lotSize;
        }
        if (typeof restoredSettings.spreadPips === 'number') {
          setDraftSpread(restoredSettings.spreadPips);
          configPatch.spreadPips = restoredSettings.spreadPips;
        }
        if (typeof restoredSettings.commissionPerLot === 'number') {
          setDraftCommission(restoredSettings.commissionPerLot);
          configPatch.commissionPerLot = restoredSettings.commissionPerLot;
        }
        if (restoredSettings.modellingMode) {
          const mod = restoredSettings.modellingMode as ModellingMode;
          setDraftModelling(mod);
          configPatch.modellingMode = mod;
          configPatch.simulationMode = modellingToSimulationMode(mod);
        }
        if (Object.keys(configPatch).length > 0) {
          onUpdateConfig(configPatch);
        }
      } else {
        setGenericAxes(buildGenericAxesConfig(strategy, scaleMode));
      }

      if (localLoad.summary && (!effectiveSummary || localLoad.summary.totalExecuted >= effectiveSummary.totalExecuted)) {
        effectiveSummary = localLoad.summary;
      }
      settingsHydratedRef.current = true;
    }

    setOptimisationSummary(effectiveSummary);
    setSelectedRun(effectiveSummary?.top10ByProfitToDrawdown?.[0] ?? effectiveSummary?.runs?.[0] ?? null);
    setPreviousManualResult(null);
    setGeminiPlan(null);
    setGeminiError(null);
    setLoopState(resolveInitialLoopState(effectiveSummary));
    const hydratedElapsed =
      effectiveSummary?.elapsedActiveMs ?? effectiveSummary?.checkpoint?.elapsedActiveMs ?? 0;
    const hydratedBudget =
      effectiveSummary?.timeBudgetMs ??
      effectiveSummary?.checkpoint?.timeBudgetMs ??
      ('settings' in localLoad ? localLoad.settings?.timeBudgetMs : undefined) ??
      0;
    if (
      !('settings' in localLoad && localLoad.settings) &&
      hydratedBudget > 0
    ) {
      setTimeBudgetMs(hydratedBudget);
      setTimeBudgetTouched(true);
      setDurationDraftRaw('valid');
      if (hydratedBudget % 3_600_000 === 0) {
        setTimeUnit('hr');
      } else if (hydratedBudget % 60_000 !== 0) {
        setTimeUnit('sec');
      } else {
        setTimeUnit('min');
      }
    } else if (!('settings' in localLoad && localLoad.settings) && hydratedBudget <= 0) {
      setTimeBudgetMs(0);
      setTimeBudgetTouched(false);
      setDurationDraftRaw('');
    }
    setLoopProgress({
      executed: effectiveSummary?.totalExecuted ?? 0,
      totalPlanned: effectiveSummary?.totalPlanned ?? 0,
      profitableCount: effectiveSummary?.profitableCount ?? 0,
      bestNetProfit: effectiveSummary?.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity,
      bestScore: effectiveSummary?.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity,
      generation: effectiveSummary?.generationsCompleted,
      elapsedActiveMs: hydratedElapsed,
      remainingTimeMs: Math.max(0, hydratedBudget - hydratedElapsed),
      timeBudgetMs: hydratedBudget,
      evaluationsPerSec: 0,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strategy.id, paramSchemaSignature, persistenceUserKey]);

  useEffect(() => {
    if (!isLoopBusy && savedSummary && savedSummary !== lastSyncedSavedSummaryRef.current) {
      lastSyncedSavedSummaryRef.current = savedSummary;
      setOptimisationSummary(savedSummary);
      setLoopState(resolveInitialLoopState(savedSummary));
      if (savedSummary.top10ByProfitToDrawdown[0]) {
        setSelectedRun((prev) => prev ?? savedSummary.top10ByProfitToDrawdown[0]);
      }
    }
  }, [savedSummary, isLoopBusy]);

  const buildSettingsSnapshot = useCallback(
    (): WorkspaceLoopSettingsSnapshot => ({
      optAlgorithm,
      optCriterion,
      scaleMode,
      timeBudgetMs,
      minNetProfit,
      minWinningTrades,
      sampleSplitPct,
      genericAxes,
      symbol: draftSymbol,
      timeframe: draftTimeframe,
      dateFrom: draftDateFrom,
      dateTo: draftDateTo,
      initialCapital: draftCapital,
      lotSize: draftLotSize,
      spreadPips: draftSpread,
      commissionPerLot: draftCommission,
      modellingMode: draftModelling,
    }),
    [
      optAlgorithm,
      optCriterion,
      scaleMode,
      timeBudgetMs,
      minNetProfit,
      minWinningTrades,
      sampleSplitPct,
      genericAxes,
      draftSymbol,
      draftTimeframe,
      draftDateFrom,
      draftDateTo,
      draftCapital,
      draftLotSize,
      draftSpread,
      draftCommission,
      draftModelling,
    ]
  );

  // Auto-persist Plan/Loop settings + summary locally without clobbering corrupt checkpoints before user reset
  useEffect(() => {
    if (!settingsHydratedRef.current || checkpointRecoveryError || isLoopBusy) return;
    saveLocalOptimisationCheckpoint(
      persistenceUserKey,
      strategy.id,
      optimisationSummary,
      undefined,
      buildSettingsSnapshot()
    );
  }, [
    persistenceUserKey,
    strategy.id,
    optimisationSummary,
    checkpointRecoveryError,
    isLoopBusy,
    buildSettingsSnapshot,
  ]);

  const activeDataset = useMemo(
    () => datasets.find((d) => d.symbol === draftSymbol) || datasets[0],
    [datasets, draftSymbol]
  );

  const draftConfig: BacktestConfig = useMemo(
    () => ({
      ...config,
      strategyId: strategy.id,
      strategyName: strategy.name,
      engine: strategy.engine,
      symbol: draftSymbol,
      provider: activeDataset.provider,
      timeframe: draftTimeframe,
      dateFrom: draftDateFrom,
      dateTo: draftDateTo,
      initialCapital: draftCapital,
      lotSize: draftLotSize,
      commissionPerLot: draftCommission,
      spreadPips: draftSpread,
      modellingMode: draftModelling,
      simulationMode: modellingToSimulationMode(draftModelling),
      params: sanitizeParamsToStrategy(strategy, draftParams),
    }),
    [
      config,
      strategy,
      draftSymbol,
      activeDataset.provider,
      draftTimeframe,
      draftDateFrom,
      draftDateTo,
      draftCapital,
      draftLotSize,
      draftCommission,
      draftSpread,
      draftModelling,
      draftParams,
    ]
  );

  const currentFingerprint = useMemo(
    () => computeConfigFingerprint(draftConfig, strategy.id),
    [draftConfig, strategy.id]
  );

  const activeResultFingerprint = useMemo(
    () =>
      activeResult
        ? computeConfigFingerprint(activeResult.config, activeResult.config.strategyId)
        : null,
    [activeResult]
  );

  const isStale = useMemo(() => {
    if (!activeResultFingerprint) return false;
    return activeResultFingerprint !== currentFingerprint;
  }, [activeResultFingerprint, currentFingerprint]);

  const spaceValidation = useMemo(
    () => validateTestingLoopConfiguration(strategy, genericAxes, optAlgorithm, timeBudgetMs),
    [strategy, genericAxes, optAlgorithm, timeBudgetMs]
  );

  const nonDurationSpaceValidation = useMemo(
    () => validateTestingLoopConfiguration(strategy, genericAxes, optAlgorithm, MIN_TIME_BUDGET_MS),
    [strategy, genericAxes, optAlgorithm]
  );

  const showValidationError =
    !spaceValidation.valid &&
    Boolean(spaceValidation.error) &&
    (!nonDurationSpaceValidation.valid || timeBudgetTouched);

  const isRunButtonBlocked =
    !nonDurationSpaceValidation.valid || (timeBudgetTouched && !spaceValidation.valid);

  const testPeriodDays = useMemo(() => {
    const fromMs = Date.parse(`${draftDateFrom}T00:00:00.000Z`);
    const toMs = Date.parse(`${draftDateTo}T00:00:00.000Z`);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return 0;
    return Math.max(1, Math.round((toMs - fromMs) / 86_400_000));
  }, [draftDateFrom, draftDateTo]);

  const activeAxes = nonDurationSpaceValidation.axes;
  const tunableCount = useMemo(
    () => genericAxes.filter((a) => a.type !== 'string').length,
    [genericAxes]
  );
  const enabledCount = useMemo(
    () => genericAxes.filter((a) => a.enabled && a.type !== 'string').length,
    [genericAxes]
  );
  const allTunableSelected = tunableCount > 0 && enabledCount === tunableCount;

  const totalConfigurationSpace = nonDurationSpaceValidation.totalConfigurationSpace;

  const currentSpaceHash = useMemo(
    () => computeConfigSpaceHash(strategy.id, draftConfig, optAlgorithm, activeAxes),
    [strategy.id, draftConfig, optAlgorithm, activeAxes]
  );

  const activeCheckpoint = optimisationSummary?.checkpoint ?? null;
  const canResume = useMemo(
    () => canResumeCheckpoint(activeCheckpoint, currentSpaceHash),
    [activeCheckpoint, currentSpaceHash]
  );
  const remainingCombinations = useMemo(() => {
    if (canResume && activeCheckpoint) return activeCheckpoint.remainingCombinations;
    return totalConfigurationSpace;
  }, [canResume, activeCheckpoint, totalConfigurationSpace]);

  const activeTicks = useMemo(() => {
    if (!validateDateWindow(draftDateFrom, draftDateTo).valid) return [];
    const custom = customTicksMap[activeDataset.symbol];
    if (custom && custom.length > 0) {
      return filterTicksByDateWindow(custom, draftDateFrom, draftDateTo);
    }
    if (activeDataset.isSynthetic) {
      return generateHistoricalTicks(activeDataset, draftDateFrom, draftDateTo);
    }
    return [];
  }, [customTicksMap, activeDataset, draftDateFrom, draftDateTo]);

  const resolveTicksForExecution = useCallback(async (): Promise<{
    ticks: TickRecord[];
    error: string | null;
  }> => {
    const dateCheck = validateDateWindow(draftDateFrom, draftDateTo);
    if (!dateCheck.valid) {
      return { ticks: [], error: dateCheck.error || 'Invalid date range.' };
    }
    let ticks = activeTicks;
    if (ticks.length === 0 && onEnsureTicksForRange) {
      try {
        const hydrated = await onEnsureTicksForRange(draftSymbol, draftDateFrom, draftDateTo);
        if (hydrated.length > 0) ticks = hydrated;
      } catch (err) {
        return {
          ticks: [],
          error: `Unable to load ticks for ${draftSymbol}: ${err instanceof Error ? err.message : 'fetch error'}`,
        };
      }
    }
    if (ticks.length === 0) {
      if (activeDataset.isSynthetic) {
        ticks = generateHistoricalTicks(activeDataset, draftDateFrom, draftDateTo);
      } else {
        return {
          ticks: [],
          error: `No authentic or uploaded ticks available for ${draftSymbol} inside ${draftDateFrom} → ${draftDateTo}. Adjust dates or import CSV ticks in Market Data.`,
        };
      }
    }
    return { ticks, error: null };
  }, [activeTicks, activeDataset, draftDateFrom, draftDateTo, draftSymbol, onEnsureTicksForRange]);

  const evaluateFullWithIsOos = useCallback(
    (
      paramsOverride: Record<string, StrategyParamValue>,
      ticks: TickRecord[],
      configOverride?: BacktestConfig
    ) => {
      const cleanParams = sanitizeParamsToStrategy(strategy, paramsOverride);
      const baseCfg = configOverride ?? draftConfig;
      const targetConfig: BacktestConfig = { ...baseCfg, params: cleanParams };
      const fullRes = runBacktest(strategy, activeDataset, ticks, targetConfig);

      const split = splitTicksInSampleOutOfSample(ticks, sampleSplitPct);
      let isRes: BacktestResult | null = null;
      let oosRes: BacktestResult | null = null;

      if (split.inSampleTicks.length >= 20 && split.outOfSampleTicks.length >= 20) {
        isRes = runBacktest(strategy, activeDataset, split.inSampleTicks, {
          ...targetConfig,
          dateFrom: split.inSampleDateFrom || targetConfig.dateFrom,
          dateTo: split.inSampleDateTo || targetConfig.dateTo,
        });
        oosRes = runBacktest(strategy, activeDataset, split.outOfSampleTicks, {
          ...targetConfig,
          dateFrom: split.oosDateFrom || targetConfig.dateFrom,
          dateTo: split.oosDateTo || targetConfig.dateTo,
        });
      }

      setActiveResult(fullRes);
      setInSampleResult(isRes);
      setOutOfSampleResult(oosRes);
      setSelectedTradeId(null);
      setFocusBarIndex(null);
      return { fullRes, isRes, oosRes };
    },
    [strategy, activeDataset, draftConfig, sampleSplitPct]
  );

  // Hydrate Section B/D chart, trades log, and Monte Carlo panels immediately when restoring a saved checkpoint
  useEffect(() => {
    if (!optimisationSummary || activeResult || isLoopBusy || previousManualResult) return;
    const candidate = selectedRun ?? optimisationSummary.top10ByProfitToDrawdown?.[0] ?? optimisationSummary.runs?.[0];
    if (!candidate || activeTicks.length < 20) return;
    evaluateFullWithIsOos(candidate.params, activeTicks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optimisationSummary, selectedRun, activeResult, isLoopBusy, activeTicks.length]);

  // Execute single Manual Mode backtest (always clears selectedRun & tracks previousManualResult delta)
  const handleRunManualBacktest = async (
    paramsOverride?: Record<string, StrategyParamValue>,
    options?: { skipPreviousCapture?: boolean }
  ) => {
    const resolved = await resolveTicksForExecution();
    if (resolved.error) {
      setStatusMessage({ ok: false, text: resolved.error });
      return;
    }

    const nextParams = paramsOverride
      ? sanitizeParamsToStrategy(strategy, paramsOverride)
      : draftParams;
    if (paramsOverride) setDraftParams(nextParams);

    const runCfg: BacktestConfig = { ...draftConfig, params: nextParams };
    const validation = validateBacktestInputs(
      strategy,
      activeDataset,
      resolved.ticks,
      runCfg
    );
    if (!validation.valid) {
      setStatusMessage({ ok: false, text: validation.error || 'Backtest configuration is invalid.' });
      return;
    }

    const prevSnapshot = options?.skipPreviousCapture ? null : activeResult;
    setSelectedRun(null);
    if (options?.skipPreviousCapture) {
      setPreviousManualResult(null);
    }
    setStatusMessage({
      ok: true,
      text: `Executing manual configuration on ${draftSymbol} (${draftDateFrom} → ${draftDateTo})...`,
    });

    try {
      const { fullRes, oosRes } = evaluateFullWithIsOos(nextParams, resolved.ticks, runCfg);
      if (prevSnapshot) {
        setPreviousManualResult(prevSnapshot);
      } else if (options?.skipPreviousCapture) {
        setPreviousManualResult(null);
      }
      const fp = computeConfigFingerprint(fullRes.config, strategy.id);
      onUpdateConfig({
        symbol: draftSymbol,
        timeframe: draftTimeframe,
        dateFrom: draftDateFrom,
        dateTo: draftDateTo,
        initialCapital: draftCapital,
        lotSize: draftLotSize,
        spreadPips: draftSpread,
        commissionPerLot: draftCommission,
        modellingMode: draftModelling,
        simulationMode: modellingToSimulationMode(draftModelling),
        params: nextParams,
      });
      setStatusMessage({
        ok: fullRes.executed,
        text: fullRes.executed
          ? `Manual run complete (${fp}). Net Profit: ${fullRes.analytics.netProfit >= 0 ? '+' : '-'}$${Math.abs(fullRes.analytics.netProfit).toFixed(2)} across ${fullRes.analytics.totalTrades} trades${oosRes ? ` · OOS: $${oosRes.analytics.netProfit.toFixed(2)}` : ''}.`
          : `Test not performed: ${fullRes.nonExecutionReason || 'unknown reason'}.`,
      });
    } catch (err) {
      setStatusMessage({
        ok: false,
        text: err instanceof Error ? err.message : 'Backtest execution failed.',
      });
    }
  };

  // Request AI Axis Plan from Gemini backend
  const handleRequestGeminiPlan = async (
    includeFeedback = false
  ): Promise<{ plan: GeminiCombinationPlan; nextAxes: GenericAxisConfig[] } | null> => {
    if (isGeminiLoading) return null;
    setIsGeminiLoading(true);
    setGeminiError(null);
    try {
      const feedback =
        includeFeedback && optimisationSummary?.top10ByProfitToDrawdown?.length
          ? optimisationSummary.top10ByProfitToDrawdown.slice(0, 5).map((r, idx) => ({
              rank: idx + 1,
              profitToDrawdownRatio: r.profitToDrawdownRatio,
              netProfit: Number(r.netProfit.toFixed(2)),
              maxDrawdownPct: Number(r.maxDrawdownPct.toFixed(2)),
              totalTrades: r.totalTrades,
              winRate: Number(r.winRate.toFixed(1)),
              params: r.params,
            }))
          : [];

      const resp = await fetch('/api/gemini/generate-combinations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          strategyName: strategy.name,
          engine: strategy.engine,
          symbol: draftSymbol,
          timeframe: draftTimeframe,
          dateFrom: draftDateFrom,
          dateTo: draftDateTo,
          criterion: optCriterion,
          timeBudgetMs,
          params: strategy.params,
          codeExcerpt: strategy.code.slice(0, 3500),
          topRunsFeedback: feedback,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        const errMsg = data?.error || `Gemini AI returned HTTP ${resp.status}.`;
        setGeminiError(errMsg);
        setStatusMessage({ ok: false, text: errMsg });
        return null;
      }
      const plan = data as GeminiCombinationPlan;
      const nextAxes = applyGeminiDirectivesToAxes(genericAxes, plan.axisDirectives || []);
      setGeminiPlan(plan);
      setGenericAxes(nextAxes);
      setOptAlgorithm('gemini_ai');
      setStatusMessage({
        ok: true,
        text: `Gemini AI proposed an untested axis hypothesis (${plan.priorityCombinations.length} priority candidates). Run the Testing Loop to verify against ticks.`,
      });
      return { plan, nextAxes };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to reach Gemini AI endpoint.';
      setGeminiError(msg);
      setStatusMessage({ ok: false, text: msg });
      return null;
    } finally {
      setIsGeminiLoading(false);
    }
  };

  // Central Testing Loop Execution (fresh start or cooperative resume from checkpoint)
  const handleStartTestingLoop = async (options?: {
    resume?: boolean;
    overridePlan?: {
      plan: GeminiCombinationPlan;
      nextAxes: GenericAxisConfig[];
      algorithm?: OptimizationAlgorithm;
    };
  }) => {
    if (isLoopBusy) return;

    let activeAlg = options?.overridePlan?.algorithm ?? optAlgorithm;
    let workingAxes = options?.overridePlan?.nextAxes ?? genericAxes;
    let workingPlan = options?.overridePlan?.plan ?? geminiPlan;

    if (activeAlg === 'gemini_ai' && !workingPlan && !options?.resume) {
      const generated = await handleRequestGeminiPlan(false);
      if (!generated) return;
      workingPlan = generated.plan;
      workingAxes = generated.nextAxes;
      activeAlg = 'gemini_ai';
    }

    if (timeBudgetMs < MIN_TIME_BUDGET_MS) {
      setTimeBudgetTouched(true);
      setStatusMessage({
        ok: false,
        text: 'Define the time-based length of the testing period (at least 1 second) before running the testing loop.',
      });
      window.requestAnimationFrame(() => timeBudgetInputRef.current?.focus());
      return;
    }

    const validation = validateTestingLoopConfiguration(
      strategy,
      workingAxes,
      activeAlg,
      timeBudgetMs
    );
    if (!validation.valid) {
      setTimeBudgetTouched(true);
      setLoopState('failed');
      setStatusMessage({
        ok: false,
        text: validation.error || 'Configuration space or time duration is invalid.',
      });
      return;
    }

    const resolved = await resolveTicksForExecution();
    if (resolved.error) {
      setLoopState('failed');
      setStatusMessage({ ok: false, text: resolved.error });
      return;
    }

    const split = splitTicksInSampleOutOfSample(resolved.ticks, sampleSplitPct);
    const sweepTicks =
      split.inSampleTicks.length >= 40 && split.outOfSampleTicks.length >= 20
        ? split.inSampleTicks
        : resolved.ticks;

    const spaceHash = computeConfigSpaceHash(
      strategy.id,
      draftConfig,
      activeAlg,
      validation.axes
    );
    const shouldResume =
      Boolean(options?.resume) &&
      canResumeCheckpoint(optimisationSummary?.checkpoint, spaceHash);

    const checkpointToUse = shouldResume ? optimisationSummary?.checkpoint : undefined;
    const priorRunsToUse = shouldResume ? optimisationSummary?.runs ?? [] : [];
    const testRunId = shouldResume && checkpointToUse
      ? checkpointToUse.testRunId
      : createTestRunId('loop');

    const priorElapsedMs = shouldResume ? checkpointToUse?.elapsedActiveMs ?? 0 : 0;
    const effectiveSessionBudgetMs = shouldResume
      ? checkpointToUse?.status === 'time_expired' || timeBudgetMs <= priorElapsedMs
        ? priorElapsedMs + timeBudgetMs
        : timeBudgetMs
      : timeBudgetMs;

    pauseRequestedRef.current = false;
    cancelRequestedRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;

    setLoopState(shouldResume ? 'resuming' : 'running');
    setAssistantTab('loop');

    const alreadyTestedCount = shouldResume && checkpointToUse
      ? checkpointToUse.testedFingerprints.length
      : 0;
    const initialRemainingTimeMs = Math.max(0, effectiveSessionBudgetMs - priorElapsedMs);
    activeClockAnchorRef.current = {
      sessionStartMono: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      priorElapsedMs,
      sessionBudgetMs: effectiveSessionBudgetMs,
    };

    setLoopProgress({
      executed: alreadyTestedCount,
      totalPlanned: validation.totalConfigurationSpace,
      profitableCount: shouldResume ? optimisationSummary?.profitableCount ?? 0 : 0,
      bestNetProfit: shouldResume
        ? optimisationSummary?.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity
        : -Infinity,
      bestScore: shouldResume
        ? optimisationSummary?.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity
        : -Infinity,
      generation: shouldResume
        ? checkpointToUse?.generation ?? 1
        : activeAlg === 'genetic'
          ? 1
          : undefined,
      elapsedActiveMs: priorElapsedMs,
      remainingTimeMs: initialRemainingTimeMs,
      timeBudgetMs: effectiveSessionBudgetMs,
      evaluationsPerSec: 0,
    });

    setStatusMessage({
      ok: true,
      text: shouldResume
        ? `Resuming loop ${testRunId}: ${formatDurationMs(initialRemainingTimeMs)} time budget remaining on ${draftSymbol}...`
        : `Starting testing loop ${testRunId}: running for ${formatDurationMs(effectiveSessionBudgetMs)} across ${validation.totalConfigurationSpace.toLocaleString()} configs on ${draftSymbol}...`,
    });

    onUpdateConfig({
      symbol: draftSymbol,
      timeframe: draftTimeframe,
      dateFrom: draftDateFrom,
      dateTo: draftDateTo,
      initialCapital: draftCapital,
      lotSize: draftLotSize,
      spreadPips: draftSpread,
      commissionPerLot: draftCommission,
      modellingMode: draftModelling,
      simulationMode: modellingToSimulationMode(draftModelling),
      params: draftConfig.params,
    });

    // Ensure 'running' state renders visibly before cooperative execution begins
    setLoopState('running');
    await new Promise((resolve) => setTimeout(resolve, 0));

    try {
      const summary = await runOptimisationSearchAsync(
        strategy,
        activeDataset,
        sweepTicks,
        draftConfig,
        {
          axes: validation.axes,
          algorithm: activeAlg,
          criterion: optCriterion,
          stopOnProfitable: false,
          minNetProfit,
          minWinningTrades,
          timeBudgetMs: effectiveSessionBudgetMs,
          totalConfigurationSpace: validation.totalConfigurationSpace,
          totalConfigurationSpaceBig: validation.totalConfigurationSpaceBig,
          configSpaceHash: spaceHash,
          testRunId,
          resumeCheckpoint: checkpointToUse,
          priorRuns: priorRunsToUse,
          shouldPause: () => pauseRequestedRef.current,
          shouldCancel: () => cancelRequestedRef.current,
          priorityCombinations:
            activeAlg === 'gemini_ai' && workingPlan
              ? workingPlan.priorityCombinations.map((p) => p.params)
              : undefined,
        },
        (prog) =>
          setLoopProgress((prev) => ({
            ...prev,
            ...prog,
            elapsedActiveMs: prog.elapsedActiveMs ?? prev.elapsedActiveMs,
            remainingTimeMs: prog.remainingTimeMs ?? prev.remainingTimeMs,
            timeBudgetMs: prog.timeBudgetMs ?? prev.timeBudgetMs,
            evaluationsPerSec: prog.evaluationsPerSec ?? prev.evaluationsPerSec,
          })),
        controller.signal
      );

      setCheckpointRecoveryError(null);
      settingsHydratedRef.current = true;
      setOptimisationSummary(summary);
      saveLocalOptimisationCheckpoint(
        persistenceUserKey,
        strategy.id,
        summary,
        undefined,
        buildSettingsSnapshot()
      );
      let cloudPersistError: string | null = null;
      if (onOptimisationComplete) {
        try {
          await onOptimisationComplete(summary);
        } catch (persistErr) {
          cloudPersistError =
            persistErr instanceof Error ? persistErr.message : 'Cloud archive persistence error';
        }
      }
      const topRun = summary.top10ByProfitToDrawdown[0] || summary.runs[0] || null;
      if (topRun) {
        setSelectedRun(topRun);
        setPreviousManualResult(null);
        setDraftParams(sanitizeParamsToStrategy(strategy, topRun.params));
        evaluateFullWithIsOos(topRun.params, resolved.ticks);
      }

      const finalElapsed = summary.elapsedActiveMs ?? summary.elapsedMs;
      const finalBudget = summary.timeBudgetMs ?? effectiveSessionBudgetMs;
      setLoopProgress({
        executed: summary.totalExecuted,
        totalPlanned: summary.totalPlanned,
        profitableCount: summary.profitableCount,
        bestNetProfit: summary.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity,
        bestScore: summary.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity,
        generation: summary.generationsCompleted,
        elapsedActiveMs: finalElapsed,
        remainingTimeMs: Math.max(0, finalBudget - finalElapsed),
        timeBudgetMs: finalBudget,
        evaluationsPerSec:
          summary.elapsedMs > 0
            ? Number(((summary.totalExecuted * 1000) / summary.elapsedMs).toFixed(2))
            : 0,
      });

      const terminalState: TestingLoopStatus =
        summary.loopStatus ??
        (pauseRequestedRef.current
          ? 'paused'
          : cancelRequestedRef.current || controller.signal.aborted
            ? 'cancelled'
            : summary.spaceExhausted
              ? 'exhausted'
              : 'completed');

      setLoopState(terminalState);
      if (cloudPersistError) {
        setStatusMessage({
          ok: false,
          text: `Loop ${terminalState} (${summary.totalExecuted.toLocaleString()} configs evaluated), but cloud archive persistence failed: ${cloudPersistError}. Results remain cached locally only.`,
        });
      } else {
        setStatusMessage({
          ok:
            terminalState === 'completed' ||
            terminalState === 'exhausted' ||
            terminalState === 'time_expired' ||
            terminalState === 'paused',
          text:
            summary.terminationReason ||
            `Loop ${terminalState}: ${summary.totalExecuted.toLocaleString()} configs evaluated in ${(finalElapsed / 1000).toFixed(2)}s (${summary.profitableCount} profitable).`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cancelRequestedRef.current || controller.signal.aborted || msg.toLowerCase().includes('abort')) {
        setLoopState('cancelled');
        setStatusMessage({ ok: false, text: 'Testing loop stopped.' });
      } else {
        setLoopState('failed');
        setStatusMessage({ ok: false, text: `Testing loop failed: ${msg}` });
      }
    } finally {
      activeClockAnchorRef.current = null;
      abortRef.current = null;
      pauseRequestedRef.current = false;
      cancelRequestedRef.current = false;
    }
  };

  useEffect(() => {
    if (autoRunTrigger > 0 && autoRunTrigger !== lastHandledTriggerRef.current && !isLoopBusy) {
      lastHandledTriggerRef.current = autoRunTrigger;
      void handleStartTestingLoop();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunTrigger, isLoopBusy]);

  const handlePauseLoop = () => {
    if (loopState !== 'running' && loopState !== 'resuming') return;
    pauseRequestedRef.current = true;
    setLoopState('pausing');
    setStatusMessage({
      ok: true,
      text: 'Pausing testing loop cleanly after current candidate evaluation...',
    });
  };

  const handleCancelLoop = () => {
    cancelRequestedRef.current = true;
    abortRef.current?.abort();
    setLoopState('cancelled');
    setStatusMessage({ ok: false, text: 'Stopping testing loop...' });
  };

  const handleResetCheckpoint = () => {
    clearLocalOptimisationCheckpoint(persistenceUserKey, strategy.id);
    setCheckpointRecoveryError(null);
    settingsHydratedRef.current = true;
    setOptimisationSummary(null);
    setSelectedRun(null);
    setActiveResult(null);
    setInSampleResult(null);
    setOutOfSampleResult(null);
    setPreviousManualResult(null);
    setLoopState('idle');
    setLoopProgress({
      executed: 0,
      totalPlanned: 0,
      profitableCount: 0,
      bestNetProfit: -Infinity,
      bestScore: -Infinity,
      generation: undefined,
      elapsedActiveMs: 0,
      remainingTimeMs: timeBudgetMs,
      timeBudgetMs,
      evaluationsPerSec: 0,
    });
    onResetCheckpoint?.();
    setStatusMessage({
      ok: true,
      text: 'Testing loop checkpoint and run table cleared. Ready for a fresh loop.',
    });
  };

  const handleSelectCandidateRun = async (run: OptimisationRun, targetChart?: ChartDisplayTab) => {
    setSelectedRun(run);
    setPreviousManualResult(null);
    const cleanParams = sanitizeParamsToStrategy(strategy, run.params);
    setDraftParams(cleanParams);
    const resolved = await resolveTicksForExecution();
    if (!resolved.error && resolved.ticks.length > 0) {
      evaluateFullWithIsOos(cleanParams, resolved.ticks);
    }
    if (targetChart) {
      setChartTab(targetChart);
    }
  };

  const handleResetDraftToDisplayed = () => {
    if (!activeResult) return;
    setDraftSymbol(activeResult.config.symbol);
    setDraftTimeframe(activeResult.config.timeframe);
    setDraftDateFrom(activeResult.config.dateFrom);
    setDraftDateTo(activeResult.config.dateTo);
    setDraftCapital(activeResult.config.initialCapital);
    setDraftLotSize(activeResult.config.lotSize);
    setDraftSpread(activeResult.config.spreadPips);
    setDraftCommission(activeResult.config.commissionPerLot);
    setDraftModelling(resolveModellingMode(activeResult.config));
    setDraftParams(sanitizeParamsToStrategy(strategy, activeResult.config.params));
    setStatusMessage({ ok: true, text: 'Draft inputs reverted to currently displayed chart configuration.' });
  };

  const handleRestorePreviousManual = () => {
    if (!previousManualResult) return;
    const targetCfg = previousManualResult.config;
    const restoredParams = sanitizeParamsToStrategy(strategy, targetCfg.params);
    setDraftParams(restoredParams);
    setSelectedRun(null);
    setPreviousManualResult(null);
    void handleRunManualBacktest(restoredParams, { skipPreviousCapture: true });
  };

  // Compute genuine mini equity curves for Top 10 passes (cached per summary+dataset+window)
  const topPassSparklines = useMemo(() => {
    const map: Record<string, number[]> = {};
    if (!optimisationSummary || activeTicks.length < 10) return map;
    const sampleRuns = optimisationSummary.top10ByProfitToDrawdown.slice(0, 10);
    for (const run of sampleRuns) {
      const res = runBacktest(strategy, activeDataset, activeTicks, {
        ...draftConfig,
        params: sanitizeParamsToStrategy(strategy, run.params),
      });
      if (res.equityCurve.length >= 2) {
        const step = Math.max(1, Math.floor((res.equityCurve.length - 1) / 24));
        const pts: number[] = [];
        for (let i = 0; i < res.equityCurve.length; i += step) {
          pts.push(res.equityCurve[i].equity);
        }
        pts.push(res.equityCurve[res.equityCurve.length - 1].equity);
        map[run.id] = pts;
      }
    }
    return map;
  }, [optimisationSummary, activeTicks, strategy, activeDataset, draftConfig]);

  // Displayed result 100% matches selected sample slice (Full / IS / OOS)
  const displayedResult = useMemo(() => {
    if (!activeResult) return null;
    if (sampleFocus === 'out_of_sample' && outOfSampleResult) return outOfSampleResult;
    if (sampleFocus === 'in_sample' && inSampleResult) return inSampleResult;
    return activeResult;
  }, [activeResult, inSampleResult, outOfSampleResult, sampleFocus]);

  const manualComparisonDelta = useMemo(() => {
    if (selectedRun || !activeResult || !previousManualResult) return null;
    return computeManualComparisonDelta(activeResult, previousManualResult);
  }, [selectedRun, activeResult, previousManualResult]);

  const dailyPnlSeries = useMemo(
    () => (displayedResult ? computeDailyPnlSeries(displayedResult.trades) : []),
    [displayedResult]
  );

  const weekdayPerfSeries = useMemo(
    () => (displayedResult ? computeWeekdayPerformance(displayedResult.trades) : []),
    [displayedResult]
  );

  // Mini IS + OOS combined sparkline for Section A card
  const assistantSplitCurve = useMemo(() => {
    if (!activeResult || activeResult.equityCurve.length < 4) {
      return { values: [] as number[], splitIndex: null as number | null };
    }
    const curve = activeResult.equityCurve;
    const step = Math.max(1, Math.floor((curve.length - 1) / 36));
    const sampled: number[] = [];
    for (let i = 0; i < curve.length; i += step) {
      sampled.push(curve[i].equity);
    }
    sampled.push(curve[curve.length - 1].equity);
    const splitIndex = Math.max(
      2,
      Math.min(sampled.length - 2, Math.round((sampled.length * sampleSplitPct) / 100))
    );
    return { values: sampled, splitIndex };
  }, [activeResult, sampleSplitPct]);

  const featuredAttempt = selectedRun || optimisationSummary?.top10ByProfitToDrawdown?.[0] || null;
  const featuredScore = useMemo(() => {
    if (featuredAttempt && selectedRun) {
      return computeAttemptQualityScore(featuredAttempt, outOfSampleResult);
    }
    if (activeResult && !selectedRun) {
      return computeAttemptQualityScore(
        {
          netProfit: activeResult.analytics.netProfit,
          profitFactor: activeResult.analytics.profitFactor,
          winRate: activeResult.analytics.winRate,
          maxDrawdownPct: activeResult.analytics.maxDrawdownPct,
          totalTrades: activeResult.analytics.totalTrades,
          profitToDrawdownRatio:
            activeResult.analytics.maxDrawdown > 0
              ? activeResult.analytics.netProfit / activeResult.analytics.maxDrawdown
              : 0,
        },
        outOfSampleResult
      );
    }
    if (featuredAttempt) {
      return computeAttemptQualityScore(featuredAttempt, outOfSampleResult);
    }
    return null;
  }, [featuredAttempt, selectedRun, activeResult, outOfSampleResult]);

  const visibleRuns: OptimisationRun[] = useMemo(() => {
    if (!optimisationSummary) return [];
    const base =
      resultsViewMode === 'top10'
        ? optimisationSummary.top10ByProfitToDrawdown
        : optimisationSummary.runs;
    const filtered = filterProfitableOnly
      ? base.filter((r) => r.netProfit > 0 && r.winningTrades >= minWinningTrades)
      : base;
    return resultsViewMode === 'top10' ? filtered.slice(0, 10) : filtered;
  }, [optimisationSummary, resultsViewMode, filterProfitableOnly, minWinningTrades]);

  const bestByCriteria = useMemo(() => {
    if (!optimisationSummary || optimisationSummary.runs.length === 0) return null;
    return (
      optimisationSummary.bestByCriteria ??
      extractBestRunsByCriteria(optimisationSummary.runs, draftCapital)
    );
  }, [optimisationSummary, draftCapital]);

  const sweptParamColumns = useMemo(
    () => activeAxes.filter((a) => a.values.length > 1).slice(0, 4),
    [activeAxes]
  );

  const watchlistGroups = useMemo(
    () => filterAndGroupWatchlist(datasets, watchlistQuery, watchlistFilter),
    [datasets, watchlistQuery, watchlistFilter]
  );

  const mcTradeRegimes = useMemo(() => {
    if (!displayedResult || displayedResult.bars.length === 0 || displayedResult.trades.length === 0) {
      return undefined;
    }
    const { barRegimes } = classifyBarRegimes(displayedResult.bars);
    return displayedResult.trades.map(
      (t) => barRegimes[Math.max(0, Math.min(barRegimes.length - 1, t.entryBarIndex))] || 'ranging_low_vol'
    );
  }, [displayedResult]);

  const neighboringRunProfits = useMemo(
    () => (optimisationSummary ? optimisationSummary.runs.slice(0, 15).map((r) => r.netProfit) : undefined),
    [optimisationSummary]
  );

  const handleAssistantCommand = async (rawCmd?: string) => {
    const cmd = (rawCmd ?? assistantInput).trim().toLowerCase();
    if (!cmd) return;
    setAssistantInput('');

    if (cmd.includes('/plan') || cmd.includes('ai') || cmd.includes('suggest')) {
      await handleRequestGeminiPlan(Boolean(optimisationSummary));
      return;
    }
    if (cmd.includes('/resume')) {
      await handleStartTestingLoop({ resume: true });
      return;
    }
    if (cmd.includes('/loop') || cmd.includes('run loop') || cmd.includes('optimize')) {
      await handleStartTestingLoop();
      return;
    }
    if (cmd.includes('/oos') || cmd.includes('sample') || cmd.includes('manual') || cmd.includes('test')) {
      await handleRunManualBacktest();
      return;
    }
    if (cmd.includes('/reset')) {
      setDraftParams(sanitizeParamsToStrategy(strategy, {}));
      setGenericAxes(buildGenericAxesConfig(strategy, 'deep'));
      setStatusMessage({ ok: true, text: 'Reset strategy parameters and axis ranges to defaults.' });
      return;
    }
    await handleRequestGeminiPlan(Boolean(optimisationSummary));
  };

  const applyQuickDateRange = (days: number) => {
    const endAnchor = activeDataset.dateTo || draftDateTo;
    const endMs = Date.parse(`${endAnchor}T00:00:00.000Z`);
    if (!Number.isFinite(endMs)) return;
    const startMs = endMs - days * 86_400_000;
    const minMs = activeDataset.dateFrom ? Date.parse(`${activeDataset.dateFrom}T00:00:00.000Z`) : startMs;
    const clampedStart = !activeDataset.isSynthetic && Number.isFinite(minMs) ? Math.max(startMs, minMs) : startMs;
    setDraftDateFrom(new Date(clampedStart).toISOString().slice(0, 10));
    setDraftDateTo(new Date(endMs).toISOString().slice(0, 10));
  };

  const loopStatusBadgeText = (() => {
    switch (loopState) {
      case 'running':
        return 'RUNNING';
      case 'pausing':
        return 'PAUSING...';
      case 'paused':
        return 'PAUSED';
      case 'resuming':
        return 'RESUMING...';
      case 'time_expired':
        return 'TIME EXPIRED';
      case 'exhausted':
        return 'EXHAUSTED';
      case 'completed':
        return 'DONE';
      case 'cancelled':
        return 'CANCELLED';
      case 'failed':
        return 'FAILED';
      default:
        return 'IDLE';
    }
  })();

  const liveClockValues = (() => {
    void liveWallClockTick;
    if (isLoopBusy && activeClockAnchorRef.current) {
      const anchor = activeClockAnchorRef.current;
      const nowMono = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = Math.max(0, Math.round(anchor.priorElapsedMs + Math.max(0, nowMono - anchor.sessionStartMono)));
      const remaining = Math.max(0, anchor.sessionBudgetMs - elapsed);
      return {
        elapsedMs: elapsed,
        remainingMs: remaining,
        budgetMs: anchor.sessionBudgetMs,
      };
    }
    if (loopState === 'idle' && !optimisationSummary) {
      return {
        elapsedMs: 0,
        remainingMs: timeBudgetMs,
        budgetMs: timeBudgetMs,
      };
    }
    const budget = loopProgress.timeBudgetMs || timeBudgetMs;
    const elapsed = loopProgress.elapsedActiveMs;
    return {
      elapsedMs: elapsed,
      remainingMs: Math.max(0, budget - elapsed),
      budgetMs: budget,
    };
  })();

  const displayedWindowLabel =
    sampleFocus === 'out_of_sample' && outOfSampleResult
      ? `OOS (${100 - sampleSplitPct}%)`
      : sampleFocus === 'in_sample' && inSampleResult
        ? `IS (${sampleSplitPct}%)`
        : 'Full Window';

  return (
    <div className="p-3 sm:p-5 space-y-4 text-slate-100">
      {/* Top Workspace Header Bar — Aligned Midnight Navy & Cyan Tokens */}
      <div className="card-spotlight-navy rounded-2xl px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-9 h-9 rounded-xl bg-gradient-to-br from-cyan-400 to-sky-600 text-[#05111E] flex items-center justify-center shrink-0 shadow-[0_0_20px_rgba(20,226,216,0.35)]">
            <Cpu className="w-4 h-4 stroke-[2.2]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
                {strategy.name} — Testing Loop &amp; Workspace
              </h1>
              <span className="px-2 py-0.5 rounded bg-cyan-400/15 border border-cyan-400/35 font-mono text-[10px] text-cyan-200 uppercase">
                {strategy.engine}{' '}
                {strategy.version.toLowerCase().startsWith('v')
                  ? strategy.version
                  : `v${strategy.version}`}
              </span>
              <span className="px-2 py-0.5 rounded bg-[#061322]/90 border border-cyan-400/20 font-mono text-[10px] text-slate-300">
                {currentFingerprint}
              </span>
            </div>
            <p className="text-[11px] text-slate-300 truncate">
              {draftSymbol} {draftTimeframe} · {draftDateFrom} → {draftDateTo} · {activeDataset.provider} (
              {activeDataset.isSynthetic ? 'Synthetic Sandbox' : 'Verified Archive'}) · Space{' '}
              {totalConfigurationSpace.toLocaleString()} configs
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRunManualBacktest()}
            disabled={isLoopBusy}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/30 text-white cursor-pointer disabled:opacity-40"
          >
            <Play className="w-3.5 h-3.5 text-cyan-300" />
            <span>Run Manual Test</span>
          </button>

          {isLoopBusy ? (
            <>
              <button
                type="button"
                onClick={handlePauseLoop}
                disabled={loopState === 'pausing'}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer disabled:opacity-60"
              >
                <Pause className="w-3.5 h-3.5 fill-current" />
                <span>{loopState === 'pausing' ? 'Pausing...' : 'Pause Loop'}</span>
              </button>
              <button
                type="button"
                onClick={handleCancelLoop}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>Stop Loop</span>
              </button>
            </>
          ) : canResume ? (
            <>
              <button
                type="button"
                onClick={() => void handleStartTestingLoop({ resume: true })}
                disabled={isGeminiLoading || isRunButtonBlocked}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] shadow-[0_4px_16px_rgba(20,226,216,0.28)] cursor-pointer disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>
                  {loopState === 'paused'
                    ? 'Resume Loop'
                    : loopState === 'time_expired'
                      ? 'Continue Loop'
                      : 'Continue Remaining'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => void handleStartTestingLoop({ resume: false })}
                disabled={isGeminiLoading || isRunButtonBlocked}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-full text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Fresh Run</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartTestingLoop({ resume: false })}
              disabled={isGeminiLoading || isRunButtonBlocked}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] shadow-[0_4px_16px_rgba(20,226,216,0.28)] cursor-pointer disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                {optAlgorithm === 'disabled' ? 'Run Single Loop Check' : 'Run Testing Loop'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Corrupt / Future-Version Checkpoint Recovery Banner */}
      {checkpointRecoveryError && (
        <div
          role="alert"
          data-testid="checkpoint-recovery-banner"
          className="rounded-xl px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3 border bg-amber-950/75 border-amber-400/50 text-amber-100"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-amber-200">
                {checkpointRecoveryError.status === 'incompatible_version'
                  ? 'Incompatible Checkpoint Schema Detected'
                  : 'Corrupted Testing Loop Checkpoint Detected'}
              </div>
              <p className="text-[11px] text-amber-100/90 mt-0.5">{checkpointRecoveryError.reason}</p>
            </div>
          </div>
          <button
            type="button"
            data-testid="reset-corrupted-checkpoint"
            onClick={handleResetCheckpoint}
            className="px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-semibold cursor-pointer shrink-0"
          >
            Reset Corrupted Checkpoint
          </button>
        </div>
      )}

      {/* Status Banner */}
      {statusMessage && (
        <div
          role="status"
          className={`rounded-xl px-4 py-2.5 text-xs flex items-center justify-between gap-3 border ${
            statusMessage.ok
              ? 'bg-[#0B2038] border-cyan-400/35 text-cyan-100'
              : 'bg-rose-950/60 border-rose-500/45 text-rose-100'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMessage.ok ? (
              <CheckCircle2 className="w-4 h-4 text-cyan-300 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            )}
            <span>{statusMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="text-[11px] text-slate-300 hover:text-white px-2 py-0.5 rounded bg-white/5 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 3-Column 4-Section Cohesive Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-[316px_minmax(0,1fr)_274px] gap-4 items-start">
        {/* LEFT COLUMN: SECTION A — TESTING LOOP & PLAN ASSISTANT */}
        <section
          aria-label="Section A — AI Assistant & Testing Loop"
          className="card-midnight rounded-2xl p-4 space-y-3.5 min-w-0"
        >
          {/* Header + Plan / Loop Segmented Control */}
          <div className="flex items-center justify-between gap-2 border-b border-cyan-400/15 pb-3">
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
              <h2 className="text-xs font-bold text-white uppercase tracking-wider truncate">
                Testing Loop
              </h2>
            </div>

            <div className="flex items-center p-0.5 bg-[#061322] border border-cyan-400/20 rounded-lg text-[11px]">
              <button
                type="button"
                onClick={() => setAssistantTab('plan')}
                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                  assistantTab === 'plan'
                    ? 'bg-cyan-400 text-[#051220] shadow-[0_2px_10px_rgba(20,226,216,0.25)]'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Plan
              </button>
              <button
                type="button"
                onClick={() => setAssistantTab('loop')}
                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                  assistantTab === 'loop'
                    ? 'bg-cyan-400 text-[#051220] shadow-[0_2px_10px_rgba(20,226,216,0.25)]'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Loop
              </button>
            </div>
          </div>

          {/* Live Loop Status Strip */}
          <div className="flex items-center justify-between text-[11px] bg-[#091829] border border-cyan-400/20 rounded-xl px-3 py-2 gap-2">
            <span className="text-slate-300 font-medium truncate">
              Backtest loop ·{' '}
              <strong
                data-testid="loop-status-badge"
                className={
                  loopState === 'running' || loopState === 'resuming'
                    ? 'text-emerald-300'
                    : loopState === 'pausing' || loopState === 'paused' || loopState === 'time_expired'
                      ? 'text-amber-300'
                      : loopState === 'exhausted' || loopState === 'completed'
                        ? 'text-cyan-300'
                        : loopState === 'failed' || loopState === 'cancelled'
                          ? 'text-rose-300'
                          : 'text-slate-200'
                }
              >
                {loopStatusBadgeText}
              </strong>
            </span>
            <span
              data-testid="loop-progress-counter"
              className="font-mono text-cyan-300 tabular-nums shrink-0"
            >
              {loopProgress.executed.toLocaleString()} evaluated
            </span>
          </div>

          {assistantTab === 'loop' ? (
            <div className="space-y-3.5">
              {/* Session Time Budget Telemetry & Search Space Status (No fake search % progress bar) */}
              <div className="space-y-1.5">
                <div className="flex justify-between text-[11px] font-mono tabular-nums text-slate-300">
                  <span data-testid="loop-time-telemetry">
                    {liveClockValues.budgetMs > 0
                      ? `Elapsed ${formatDurationMs(liveClockValues.elapsedMs)} / ${formatDurationMs(liveClockValues.budgetMs)}`
                      : 'Duration not set'}
                  </span>
                  <span className="text-cyan-300">
                    {liveClockValues.budgetMs > 0
                      ? `${formatDurationMs(liveClockValues.remainingMs)} left`
                      : 'Set length below'}
                  </span>
                </div>
                <div
                  className="w-full h-1.5 bg-cyan-400/15 rounded-full overflow-hidden"
                  aria-label="Session time budget elapsed"
                >
                  <div
                    className="h-full bg-gradient-to-r from-teal-300 via-cyan-400 to-sky-400 transition-all duration-300"
                    style={{
                      width:
                        liveClockValues.budgetMs > 0
                          ? `${Math.min(
                              100,
                              (liveClockValues.elapsedMs / Math.max(1, liveClockValues.budgetMs)) * 100
                            )}%`
                          : '0%',
                    }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-slate-400">
                  <span data-testid="loop-space-status">
                    {loopState === 'exhausted' || optimisationSummary?.spaceExhausted
                      ? `Space exhausted (${totalConfigurationSpace.toLocaleString()})`
                      : optimisationSummary
                        ? `${optimisationSummary.profitableCount} profitable · ${remainingCombinations.toLocaleString()} untested`
                        : nonDurationSpaceValidation.valid
                          ? `Space: ${totalConfigurationSpace.toLocaleString()} configs`
                          : 'Fix configuration in Plan'}
                  </span>
                  <span className="font-mono text-slate-200">
                    {loopProgress.bestNetProfit > -Infinity
                      ? `Best $${loopProgress.bestNetProfit.toFixed(0)}`
                      : loopProgress.evaluationsPerSec > 0
                        ? `${loopProgress.evaluationsPerSec.toFixed(1)}/s`
                        : '--'}
                  </span>
                </div>
              </div>

              {/* User-Defined Time Duration & Test Period Length (Directly editable on Loop tab) */}
              {!isLoopBusy && (
                <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5 space-y-2.5">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] text-slate-300">
                      <span className="font-semibold text-white">Loop Duration</span>
                      <span
                        className={`font-mono ${
                          timeBudgetMs >= MIN_TIME_BUDGET_MS ? 'text-cyan-300' : 'text-amber-300'
                        }`}
                      >
                        {timeBudgetMs >= MIN_TIME_BUDGET_MS
                          ? formatDurationMs(timeBudgetMs)
                          : 'Required'}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {TIME_BUDGET_PRESETS_MS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => {
                            setTimeBudgetTouched(true);
                            setDurationDraftRaw('valid');
                            if (preset.ms >= 3_600_000 && preset.ms % 3_600_000 === 0) {
                              setTimeUnit('hr');
                            } else {
                              setTimeUnit('min');
                            }
                            setTimeBudgetMs(preset.ms);
                          }}
                          className={`py-1 rounded text-[10px] font-mono font-semibold cursor-pointer border ${
                            timeBudgetMs === preset.ms
                              ? 'bg-cyan-400 text-[#051220] border-cyan-300'
                              : 'bg-white/[0.04] text-slate-300 border-white/10 hover:border-cyan-400/35'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-[1fr_72px] gap-1.5">
                      <input
                        ref={timeBudgetInputRef}
                        id="ws-time-budget"
                        aria-label="Custom time budget"
                        type="number"
                        min={0}
                        step={timeUnit === 'sec' ? 5 : 1}
                        placeholder="Enter duration"
                        value={
                          timeBudgetMs <= 0
                            ? durationDraftRaw === '0'
                              ? '0'
                              : ''
                            : timeUnit === 'hr'
                              ? String(Number((timeBudgetMs / 3_600_000).toFixed(2)))
                              : timeUnit === 'min'
                                ? String(Number((timeBudgetMs / 60_000).toFixed(2)))
                                : String(Math.round(timeBudgetMs / 1_000))
                        }
                        onChange={(e) => {
                          setTimeBudgetTouched(true);
                          const rawVal = e.target.value;
                          setDurationDraftRaw(rawVal);
                          if (rawVal === '') {
                            setTimeBudgetMs(0);
                            return;
                          }
                          const parsed = Number(rawVal);
                          if (!Number.isFinite(parsed) || parsed <= 0) {
                            setTimeBudgetMs(0);
                            return;
                          }
                          const mult =
                            timeUnit === 'hr' ? 3_600_000 : timeUnit === 'min' ? 60_000 : 1_000;
                          setTimeBudgetMs(Math.round(parsed * mult));
                        }}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white placeholder:text-slate-500 font-mono text-[11px]"
                      />
                      <select
                        id="ws-time-unit"
                        aria-label="Time budget unit"
                        value={timeUnit}
                        onChange={(e) => {
                          const nextUnit = e.target.value as 'sec' | 'min' | 'hr';
                          setTimeUnit(nextUnit);
                          if (timeBudgetMs > 0) {
                            setDurationDraftRaw('valid');
                          }
                        }}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-1.5 py-1 text-white text-[11px]"
                      >
                        <option value="sec">sec</option>
                        <option value="min">min</option>
                        <option value="hr">hr</option>
                      </select>
                    </div>
                  </div>

                  {/* Test Period Length Selector */}
                  <div className="pt-2 border-t border-cyan-400/15 space-y-1.5">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="font-semibold text-slate-300">Test Period</span>
                      <span className="font-mono text-cyan-300">
                        {testPeriodDays > 0 ? `${testPeriodDays}D` : 'Invalid'} · {draftDateFrom} → {draftDateTo}
                      </span>
                    </div>
                    <div className="grid grid-cols-6 gap-1">
                      {CHART_RANGE_PRESETS.map((r) => (
                        <button
                          key={r.label}
                          type="button"
                          onClick={() => applyQuickDateRange(r.days)}
                          className={`py-0.5 rounded text-[10px] font-mono cursor-pointer border ${
                            testPeriodDays === r.days
                              ? 'bg-cyan-400 text-[#051220] border-cyan-300 font-semibold'
                              : 'bg-white/[0.04] text-slate-300 border-white/10 hover:border-cyan-400/35'
                          }`}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {showValidationError && spaceValidation.error && (
                    <div
                      role="alert"
                      data-testid="testing-loop-validation-error"
                      className="rounded-lg bg-rose-950/55 border border-rose-500/40 px-2 py-1.5 text-[10px] text-rose-200 flex items-start gap-1.5"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      <span>{spaceValidation.error}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Checkpoint / Reset Bar */}
              {optimisationSummary && !isLoopBusy && (
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-400 px-1">
                  <span className="truncate">
                    Run: {optimisationSummary.testRunId || 'local'}
                  </span>
                  <button
                    type="button"
                    onClick={handleResetCheckpoint}
                    className="text-cyan-300 hover:text-cyan-200 hover:underline shrink-0 cursor-pointer"
                  >
                    Reset Loop
                  </button>
                </div>
              )}

              {/* Execution & Best-So-Far Card */}
              <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <span className="text-cyan-300 font-semibold whitespace-nowrap truncate">
                    {selectedRun
                      ? `Pass #${selectedRun.passNumber}${selectedRun.configFingerprint ? ` · ${selectedRun.configFingerprint}` : ''}`
                      : activeResult
                        ? `Manual · ${activeResultFingerprint}`
                        : featuredAttempt
                          ? `Top Pass #${featuredAttempt.passNumber}`
                          : 'Pending run'}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setChartTab('performance')}
                      disabled={!activeResult}
                      className="px-2 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-slate-100 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Open report
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartTab('candlestick')}
                      disabled={!activeResult}
                      className="px-2 py-1 rounded-md bg-cyan-400/20 border border-cyan-400/40 hover:bg-cyan-400/30 text-cyan-100 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Add to chart
                    </button>
                  </div>
                </div>

                {/* Score Ring + Verdict */}
                {featuredScore ? (
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-12 h-12 rounded-full border-2 flex items-center justify-center font-mono font-bold text-sm shrink-0 ${
                        featuredScore.tone === 'emerald'
                          ? 'border-emerald-400 text-emerald-300 bg-emerald-500/10'
                          : featuredScore.tone === 'amber'
                            ? 'border-amber-400 text-amber-300 bg-amber-500/10'
                            : featuredScore.tone === 'rose'
                              ? 'border-rose-400 text-rose-300 bg-rose-500/10'
                              : 'border-slate-500 text-slate-300 bg-white/5'
                      }`}
                    >
                      {featuredScore.score}
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white leading-snug">
                        {featuredScore.verdict}
                      </div>
                      <p className="text-[11px] text-slate-400 leading-snug mt-0.5">
                        {featuredScore.explanation}
                      </p>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Run a manual configuration or launch the Testing Loop to evaluate In-Sample vs Out-of-Sample robustness.
                  </p>
                )}

                {/* In-Sample / Out-Of-Sample Mini Split Equity Curve */}
                <div className="bg-[#061322] border border-cyan-400/15 rounded-lg p-2 space-y-1">
                  <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                    <span>In sample {sampleSplitPct}%</span>
                    <span>Out of sample {100 - sampleSplitPct}%</span>
                  </div>
                  <SparklineSvg
                    values={assistantSplitCurve.values}
                    width={240}
                    height={54}
                    baseline={draftCapital}
                    splitIndex={assistantSplitCurve.splitIndex}
                    className="w-full h-14"
                  />
                </div>

                {/* IS vs OOS Comparison Table */}
                <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px] font-mono pt-1 border-t border-cyan-400/15">
                  <div>
                    <div className="text-[10px] text-slate-400">Net profit (IS / OOS)</div>
                    <div className="font-bold text-emerald-300 tabular-nums">
                      {inSampleResult
                        ? `$${inSampleResult.analytics.netProfit.toFixed(0)}`
                        : activeResult
                          ? `$${activeResult.analytics.netProfit.toFixed(0)}`
                          : '--'}{' '}
                      <span className="text-slate-400 font-normal">
                        / {outOfSampleResult ? `$${outOfSampleResult.analytics.netProfit.toFixed(0)}` : '--'}
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Profit factor</div>
                    <div className="font-bold text-white tabular-nums">
                      {inSampleResult
                        ? inSampleResult.analytics.profitFactor.toFixed(2)
                        : activeResult
                          ? activeResult.analytics.profitFactor.toFixed(2)
                          : '--'}{' '}
                      <span className="text-slate-400 font-normal">
                        / {outOfSampleResult ? outOfSampleResult.analytics.profitFactor.toFixed(2) : '--'}
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Closed trades</div>
                    <div className="font-bold text-white tabular-nums">
                      {inSampleResult
                        ? inSampleResult.analytics.totalTrades
                        : activeResult
                          ? activeResult.analytics.totalTrades
                          : '--'}{' '}
                      <span className="text-slate-400 font-normal">
                        / {outOfSampleResult ? outOfSampleResult.analytics.totalTrades : '--'}
                      </span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Win rate / Max DD</div>
                    <div className="font-bold text-cyan-300 tabular-nums">
                      {activeResult ? `${activeResult.analytics.winRate.toFixed(1)}%` : '--'}{' '}
                      <span className="text-rose-400">
                        / {activeResult ? `${activeResult.analytics.maxDrawdownPct.toFixed(1)}%` : '--'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Gemini AI Hypothesis Plan Summary (explicitly labelled untested until loop verifies it) */}
              {geminiPlan && (
                <div className="bg-cyan-400/10 border border-cyan-400/35 rounded-xl p-3 space-y-1 text-[11px]">
                  <div className="font-semibold text-cyan-200 flex items-center justify-between gap-2">
                    <span>AI Director Hypothesis</span>
                    <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-cyan-400/20 text-cyan-100">
                      Untested · {geminiPlan.model}
                    </span>
                  </div>
                  <p className="text-slate-300 leading-relaxed">{geminiPlan.strategyDiagnosis}</p>
                </div>
              )}
              {geminiError && (
                <div className="bg-rose-950/45 border border-rose-500/35 rounded-xl p-2.5 text-[11px] text-rose-200">
                  {geminiError}
                </div>
              )}

              {/* Assistant Quick Chips & Command Input */}
              <div className="space-y-2 pt-1">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleRequestGeminiPlan(Boolean(optimisationSummary))}
                    disabled={isGeminiLoading}
                    className="px-2.5 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/25 text-[10px] font-medium text-cyan-200 cursor-pointer disabled:opacity-40"
                  >
                    {isGeminiLoading ? 'Thinking...' : 'AI Axis Plan'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    disabled={isLoopBusy}
                    className="px-2.5 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/20 text-[10px] font-medium text-slate-200 cursor-pointer disabled:opacity-40"
                  >
                    Verify IS/OOS
                  </button>
                  <button
                    type="button"
                    onClick={() => setAssistantTab('plan')}
                    className="px-2.5 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/20 text-[10px] font-medium text-slate-200 cursor-pointer"
                  >
                    Edit Plan
                  </button>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAssistantCommand();
                  }}
                  className="flex items-center gap-1.5 bg-[#061322] border border-cyan-400/25 rounded-xl px-2.5 py-1.5"
                >
                  <input
                    type="text"
                    value={assistantInput}
                    onChange={(e) => setAssistantInput(e.target.value)}
                    placeholder="Command (/loop, /resume, /plan, /oos, /reset)..."
                    aria-label="Testing loop command input"
                    className="flex-1 bg-transparent text-xs text-white placeholder:text-slate-500 focus:outline-none min-w-0"
                  />
                  <button
                    type="submit"
                    aria-label="Send assistant command"
                    className="p-1.5 rounded-lg bg-cyan-400 text-[#051220] hover:bg-cyan-300 cursor-pointer shrink-0"
                  >
                    <Send className="w-3 h-3" />
                  </button>
                </form>
              </div>
            </div>
          ) : (
            /* PLAN TAB — Full Manual Config + Space-Driven Testing Loop Axes */
            <div className="space-y-3.5 text-xs max-h-[680px] overflow-y-auto pr-1">
              {/* Manual vs Testing Loop Mode Switch */}
              <div className="grid grid-cols-2 gap-1 p-1 bg-[#061322] border border-cyan-400/20 rounded-xl">
                <button
                  type="button"
                  onClick={() => setPlanMode('manual')}
                  className={`py-1.5 rounded-lg font-semibold cursor-pointer ${
                    planMode === 'manual'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Manual Config
                </button>
                <button
                  type="button"
                  onClick={() => setPlanMode('automated')}
                  className={`py-1.5 rounded-lg font-semibold cursor-pointer ${
                    planMode === 'automated'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Testing Loop
                </button>
              </div>

              {/* Execution Settings (Always editable) */}
              <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3 space-y-2.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-200">
                  <span className="flex items-center gap-1.5">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-cyan-400" />
                    Execution &amp; Split Plan
                  </span>
                  <span className="font-mono text-[10px] text-cyan-300">{draftSymbol}</span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="ws-tf" className="block text-[10px] text-slate-400 mb-0.5">
                      Timeframe
                    </label>
                    <select
                      id="ws-tf"
                      value={draftTimeframe}
                      onChange={(e) => setDraftTimeframe(e.target.value as Timeframe)}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]"
                    >
                      {(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'] as Timeframe[]).map((tf) => (
                        <option key={tf} value={tf}>
                          {tf}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="ws-split" className="block text-[10px] text-slate-400 mb-0.5">
                      In-Sample Split %
                    </label>
                    <input
                      id="ws-split"
                      type="number"
                      min={50}
                      max={90}
                      value={sampleSplitPct}
                      onChange={(e) =>
                        setSampleSplitPct(Math.max(50, Math.min(90, Number(e.target.value) || 68)))
                      }
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <span>Test Period</span>
                    <span className="font-mono text-cyan-300">
                      {testPeriodDays > 0 ? `${testPeriodDays}D` : 'Invalid'}
                    </span>
                  </div>
                  <div className="grid grid-cols-6 gap-1">
                    {CHART_RANGE_PRESETS.map((r) => (
                      <button
                        key={r.label}
                        type="button"
                        onClick={() => applyQuickDateRange(r.days)}
                        className={`py-0.5 rounded text-[10px] font-mono cursor-pointer border ${
                          testPeriodDays === r.days
                            ? 'bg-cyan-400 text-[#051220] border-cyan-300 font-semibold'
                            : 'bg-white/[0.04] text-slate-300 border-white/10 hover:border-cyan-400/35'
                        }`}
                      >
                        {r.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="ws-from" className="block text-[10px] text-slate-400 mb-0.5">
                      From Date
                    </label>
                    <input
                      id="ws-from"
                      type="date"
                      value={draftDateFrom}
                      onChange={(e) => setDraftDateFrom(e.target.value)}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ws-to" className="block text-[10px] text-slate-400 mb-0.5">
                      To Date
                    </label>
                    <input
                      id="ws-to"
                      type="date"
                      value={draftDateTo}
                      onChange={(e) => setDraftDateTo(e.target.value)}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label htmlFor="ws-cap" className="block text-[10px] text-slate-400 mb-0.5">
                      Capital ($)
                    </label>
                    <input
                      id="ws-cap"
                      type="number"
                      min={100}
                      step={500}
                      value={draftCapital}
                      onChange={(e) => setDraftCapital(Math.max(100, Number(e.target.value) || 10000))}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ws-lot" className="block text-[10px] text-slate-400 mb-0.5">
                      Lots
                    </label>
                    <input
                      id="ws-lot"
                      type="number"
                      min={0.01}
                      step={0.01}
                      value={draftLotSize}
                      onChange={(e) => setDraftLotSize(Math.max(0.01, Number(e.target.value) || 0.1))}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ws-spread" className="block text-[10px] text-slate-400 mb-0.5">
                      Spread (p)
                    </label>
                    <input
                      id="ws-spread"
                      type="number"
                      min={0}
                      step={0.1}
                      value={draftSpread}
                      onChange={(e) => setDraftSpread(Math.max(0, Number(e.target.value) || 0))}
                      className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="ws-mod" className="block text-[10px] text-slate-400 mb-0.5">
                    Modelling Precision
                  </label>
                  <select
                    id="ws-mod"
                    value={draftModelling}
                    onChange={(e) => setDraftModelling(e.target.value as ModellingMode)}
                    className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1.5 text-white text-[11px]"
                  >
                    {MODELLING_OPTIONS.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {planMode === 'manual' ? (
                /* Manual Parameter Inputs */
                <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">Strategy Inputs ({strategy.params.length})</span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftParams(
                          Object.fromEntries(strategy.params.map((p) => [p.key, p.defaultValue]))
                        )
                      }
                      className="text-[10px] text-cyan-300 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Defaults
                    </button>
                  </div>

                  <div className="space-y-2">
                    {strategy.params.map((p) => {
                      const val = draftParams[p.key] ?? p.value;
                      return (
                        <div key={p.key} className="flex items-center justify-between gap-2">
                          <label htmlFor={`param-${p.key}`} className="text-[11px] text-slate-300 truncate">
                            {p.label}
                          </label>
                          {p.type === 'bool' ? (
                            <input
                              id={`param-${p.key}`}
                              type="checkbox"
                              checked={Boolean(val)}
                              onChange={(e) =>
                                setDraftParams((prev) => ({ ...prev, [p.key]: e.target.checked }))
                              }
                              className="w-4 h-4 accent-cyan-400"
                            />
                          ) : p.type === 'string' ? (
                            <input
                              id={`param-${p.key}`}
                              type="text"
                              value={String(val)}
                              onChange={(e) =>
                                setDraftParams((prev) => ({ ...prev, [p.key]: e.target.value }))
                              }
                              className="w-28 bg-[#061322] border border-cyan-400/20 rounded px-2 py-1 text-white font-mono text-[11px]"
                            />
                          ) : (
                            <input
                              id={`param-${p.key}`}
                              type="number"
                              step={p.step ?? (p.type === 'float' ? 0.1 : 1)}
                              value={Number(val)}
                              onChange={(e) =>
                                setDraftParams((prev) => ({
                                  ...prev,
                                  [p.key]:
                                    p.type === 'int'
                                      ? Math.round(Number(e.target.value) || 0)
                                      : Number(e.target.value) || 0,
                                }))
                              }
                              className="w-24 bg-[#061322] border border-cyan-400/20 rounded px-2 py-1 text-right text-white font-mono text-[11px]"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    disabled={isLoopBusy}
                    className="w-full py-2 rounded-full bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] font-semibold cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Run Manual Backtest</span>
                  </button>
                </div>
              ) : (
                /* Time-Bounded Continuous Testing Loop Settings & Axis Ranges */
                <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-[10px] font-mono bg-[#061322] border border-cyan-400/20 rounded-lg px-2.5 py-1.5">
                    <span className="text-slate-300">
                      Space:{' '}
                      <strong className="text-cyan-300">
                        {totalConfigurationSpace.toLocaleString()}
                      </strong>
                    </span>
                    <span className="text-slate-400">
                      Unbounded runs
                    </span>
                  </div>

                  {showValidationError && spaceValidation.error && (
                    <div
                      role="alert"
                      data-testid="testing-loop-validation-error"
                      className="rounded-lg bg-rose-950/55 border border-rose-500/40 px-2.5 py-2 text-[11px] text-rose-200 flex items-start gap-1.5"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      <span>{spaceValidation.error}</span>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2">
                    <div>
                      <label htmlFor="ws-alg" className="block text-[10px] text-slate-400 mb-0.5">
                        Search Algorithm
                      </label>
                      <select
                        id="ws-alg"
                        value={optAlgorithm}
                        onChange={(e) => setOptAlgorithm(e.target.value as OptimizationAlgorithm)}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1.5 text-white text-[11px]"
                      >
                        {OPTIMIZATION_ALGORITHM_OPTIONS.map((a) => (
                          <option key={a.value} value={a.value}>
                            {a.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="ws-crit" className="block text-[10px] text-slate-400 mb-0.5">
                        Ranking Criterion
                      </label>
                      <select
                        id="ws-crit"
                        value={optCriterion}
                        onChange={(e) => setOptCriterion(e.target.value as OptimizationCriterion)}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1.5 text-white text-[11px]"
                      >
                        {OPTIMIZATION_CRITERION_OPTIONS.map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Time Budget Controls (Presets + Custom Duration) */}
                  <div className="space-y-1.5 bg-[#061322] border border-cyan-400/20 rounded-lg p-2">
                    <div className="flex items-center justify-between text-[10px] text-slate-300">
                      <span>Loop Duration</span>
                      <span
                        className={`font-mono ${
                          timeBudgetMs >= MIN_TIME_BUDGET_MS ? 'text-cyan-300' : 'text-amber-300'
                        }`}
                      >
                        {timeBudgetMs >= MIN_TIME_BUDGET_MS ? formatDurationMs(timeBudgetMs) : 'Required'}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {TIME_BUDGET_PRESETS_MS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => {
                            setTimeBudgetTouched(true);
                            setDurationDraftRaw('valid');
                            if (preset.ms >= 3_600_000 && preset.ms % 3_600_000 === 0) {
                              setTimeUnit('hr');
                            } else {
                              setTimeUnit('min');
                            }
                            setTimeBudgetMs(preset.ms);
                          }}
                          className={`py-1 rounded text-[10px] font-mono font-semibold cursor-pointer border ${
                            timeBudgetMs === preset.ms
                              ? 'bg-cyan-400 text-[#051220] border-cyan-300'
                              : 'bg-white/[0.04] text-slate-300 border-white/10 hover:border-cyan-400/35'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-[1fr_72px] gap-1.5 pt-0.5">
                      <input
                        ref={timeBudgetInputRef}
                        id="ws-time-budget"
                        aria-label="Custom time budget"
                        type="number"
                        min={0}
                        step={timeUnit === 'sec' ? 5 : 1}
                        placeholder="Enter duration"
                        value={
                          timeBudgetMs <= 0
                            ? durationDraftRaw === '0'
                              ? '0'
                              : ''
                            : timeUnit === 'hr'
                              ? String(Number((timeBudgetMs / 3_600_000).toFixed(2)))
                              : timeUnit === 'min'
                                ? String(Number((timeBudgetMs / 60_000).toFixed(2)))
                                : String(Math.round(timeBudgetMs / 1_000))
                        }
                        onChange={(e) => {
                          setTimeBudgetTouched(true);
                          const rawVal = e.target.value;
                          setDurationDraftRaw(rawVal);
                          if (rawVal === '') {
                            setTimeBudgetMs(0);
                            return;
                          }
                          const parsed = Number(rawVal);
                          if (!Number.isFinite(parsed) || parsed <= 0) {
                            setTimeBudgetMs(0);
                            return;
                          }
                          const mult =
                            timeUnit === 'hr' ? 3_600_000 : timeUnit === 'min' ? 60_000 : 1_000;
                          setTimeBudgetMs(Math.round(parsed * mult));
                        }}
                        className="w-full bg-[#091829] border border-cyan-400/20 rounded-lg px-2 py-1 text-white placeholder:text-slate-500 font-mono text-[11px]"
                      />
                      <select
                        id="ws-time-unit"
                        aria-label="Time budget unit"
                        value={timeUnit}
                        onChange={(e) => {
                          const nextUnit = e.target.value as 'sec' | 'min' | 'hr';
                          setTimeUnit(nextUnit);
                          if (timeBudgetMs > 0) {
                            setDurationDraftRaw('valid');
                          }
                        }}
                        className="w-full bg-[#091829] border border-cyan-400/20 rounded-lg px-1.5 py-1 text-white text-[11px]"
                      >
                        <option value="sec">sec</option>
                        <option value="min">min</option>
                        <option value="hr">hr</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label htmlFor="ws-min-p" className="block text-[10px] text-slate-400 mb-0.5">
                        Min Profit ($)
                      </label>
                      <input
                        id="ws-min-p"
                        type="number"
                        value={minNetProfit}
                        onChange={(e) => setMinNetProfit(Number(e.target.value) || 0)}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                      />
                    </div>
                    <div>
                      <label htmlFor="ws-min-w" className="block text-[10px] text-slate-400 mb-0.5">
                        Min Wins
                      </label>
                      <input
                        id="ws-min-w"
                        type="number"
                        min={0}
                        value={minWinningTrades}
                        onChange={(e) => setMinWinningTrades(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                      />
                    </div>
                  </div>

                  {/* Scale Mode & Axis Toggle */}
                  <div className="flex items-center justify-between pt-1 border-t border-cyan-400/15">
                    <div className="flex items-center gap-1">
                      {(['standard', 'deep', 'exhaustive'] as GenericScaleMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            setScaleMode(m);
                            setGenericAxes(buildGenericAxesConfig(strategy, m));
                          }}
                          className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase cursor-pointer ${
                            scaleMode === m
                              ? 'bg-cyan-400 text-[#051220]'
                              : 'bg-white/5 text-slate-400 hover:text-white'
                          }`}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setGenericAxes((prev) => setAllTunableAxesEnabled(prev, !allTunableSelected))
                      }
                      className="text-[10px] text-cyan-300 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      {allTunableSelected ? <XSquare className="w-3 h-3" /> : <CheckSquare className="w-3 h-3" />}
                      {allTunableSelected ? 'Clear all' : 'Enable all'}
                    </button>
                  </div>

                  {/* Tunable Parameter Axes */}
                  <div className="space-y-1.5">
                    {genericAxes.map((ax) => (
                      <div
                        key={ax.key}
                        className="bg-[#061322] border border-cyan-400/15 rounded-lg p-2 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-white cursor-pointer truncate">
                            <input
                              type="checkbox"
                              disabled={ax.type === 'string'}
                              checked={ax.enabled}
                              onChange={(e) =>
                                setGenericAxes((prev) =>
                                  prev.map((item) =>
                                    item.key === ax.key ? { ...item, enabled: e.target.checked } : item
                                  )
                                )
                              }
                              className="accent-cyan-400"
                            />
                            <span className="truncate">{ax.label}</span>
                          </label>
                          <span className="font-mono text-[10px] text-slate-400">{ax.type}</span>
                        </div>

                        {ax.enabled && (ax.type === 'int' || ax.type === 'float') && (
                          <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px]">
                            <div>
                              <span className="block text-[9px] text-slate-400 mb-0.5">Start</span>
                              <input
                                type="number"
                                aria-label={`${ax.label} start`}
                                value={ax.start}
                                step={ax.step}
                                onChange={(e) =>
                                  setGenericAxes((prev) =>
                                    prev.map((item) =>
                                      item.key === ax.key
                                        ? { ...item, start: Number(e.target.value) || 0 }
                                        : item
                                    )
                                  )
                                }
                                className="w-full bg-black/45 border border-white/10 rounded px-1.5 py-1 text-slate-200"
                              />
                            </div>
                            <div>
                              <span className="block text-[9px] text-slate-400 mb-0.5">Step</span>
                              <input
                                type="number"
                                aria-label={`${ax.label} step`}
                                value={ax.step}
                                step={ax.type === 'float' ? 0.1 : 1}
                                onChange={(e) =>
                                  setGenericAxes((prev) =>
                                    prev.map((item) =>
                                      item.key === ax.key
                                        ? { ...item, step: Number(e.target.value) || 0 }
                                        : item
                                    )
                                  )
                                }
                                className="w-full bg-black/45 border border-white/10 rounded px-1.5 py-1 text-slate-200"
                              />
                            </div>
                            <div>
                              <span className="block text-[9px] text-slate-400 mb-0.5">End</span>
                              <input
                                type="number"
                                aria-label={`${ax.label} end`}
                                value={ax.end}
                                step={ax.step}
                                onChange={(e) =>
                                  setGenericAxes((prev) =>
                                    prev.map((item) =>
                                      item.key === ax.key
                                        ? { ...item, end: Number(e.target.value) || 0 }
                                        : item
                                    )
                                  )
                                }
                                className="w-full bg-black/45 border border-white/10 rounded px-1.5 py-1 text-slate-200"
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* CENTER COLUMN: SECTION B — MAIN CHART + SECTION D — BACKTEST RESULTS */}
        <div className="space-y-4 min-w-0">
          {/* SECTION B — MAIN CHART */}
          <section
            aria-label="Section B — Main Chart"
            className="card-midnight rounded-2xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-400/15 pb-3">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <TrendingUp className="w-4 h-4 text-cyan-400 shrink-0" />
                <h2 className="text-sm font-bold text-white truncate">
                  {displayedResult ? displayedResult.config.symbol : draftSymbol} ·{' '}
                  {displayedResult ? displayedResult.config.timeframe : draftTimeframe} Main Chart
                </h2>
                {selectedRun ? (
                  <span className="px-2 py-0.5 rounded-full bg-cyan-400/15 border border-cyan-400/40 text-cyan-200 font-mono text-[10px]">
                    Pass #{selectedRun.passNumber} · {selectedRun.configFingerprint || activeResultFingerprint}
                  </span>
                ) : activeResultFingerprint ? (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 text-emerald-200 font-mono text-[10px]">
                    Manual Run · {activeResultFingerprint}
                  </span>
                ) : null}
                {displayedResult && (
                  <span className="px-2 py-0.5 rounded-full bg-white/[0.06] border border-white/10 font-mono text-[10px] text-slate-300">
                    {displayedWindowLabel}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 p-0.5 bg-[#061322] border border-cyan-400/20 rounded-full text-[11px]">
                <button
                  type="button"
                  onClick={() => setChartTab('performance')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-semibold cursor-pointer ${
                    chartTab === 'performance'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <BarChart3 className="w-3 h-3" />
                  Performance
                </button>
                <button
                  type="button"
                  onClick={() => setChartTab('candlestick')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-semibold cursor-pointer ${
                    chartTab === 'candlestick'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <CandlestickIcon className="w-3 h-3" />
                  Candlestick
                </button>
                <button
                  type="button"
                  onClick={() => setChartTab('equity')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-semibold cursor-pointer ${
                    chartTab === 'equity'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  <Activity className="w-3 h-3" />
                  Equity
                </button>
              </div>
            </div>

            {isStale && (
              <div className="rounded-xl px-3.5 py-2 bg-amber-500/10 border border-amber-400/35 text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>
                    Draft modified ({currentFingerprint}) — displayed chart shows {activeResultFingerprint}.
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleResetDraftToDisplayed}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-slate-100 font-medium cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset Draft
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-semibold cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Recalculate
                  </button>
                </div>
              </div>
            )}

            {/* Quick Date Window & Synchronized Full / IS / OOS Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-1">
                {CHART_RANGE_PRESETS.map((r) => (
                  <button
                    key={r.label}
                    type="button"
                    onClick={() => applyQuickDateRange(r.days)}
                    className="px-2 py-0.5 rounded bg-white/[0.04] hover:bg-cyan-400/20 border border-cyan-400/20 font-mono text-slate-300 cursor-pointer"
                  >
                    {r.label}
                  </button>
                ))}
              </div>

              {inSampleResult && outOfSampleResult && (
                <div className="flex items-center gap-1 p-0.5 bg-[#061322] border border-cyan-400/20 rounded-full text-[10px]">
                  <button
                    type="button"
                    onClick={() => setSampleFocus('full')}
                    className={`px-2.5 py-0.5 rounded-full font-semibold cursor-pointer ${
                      sampleFocus === 'full'
                        ? 'bg-cyan-400 text-[#051220]'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Full Window
                  </button>
                  <button
                    type="button"
                    onClick={() => setSampleFocus('in_sample')}
                    className={`px-2.5 py-0.5 rounded-full font-semibold cursor-pointer ${
                      sampleFocus === 'in_sample'
                        ? 'bg-cyan-400 text-[#051220]'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    In-Sample ({sampleSplitPct}%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setSampleFocus('out_of_sample')}
                    className={`px-2.5 py-0.5 rounded-full font-semibold cursor-pointer ${
                      sampleFocus === 'out_of_sample'
                        ? 'bg-emerald-400 text-[#051220]'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Out of Sample ({100 - sampleSplitPct}%)
                  </button>
                </div>
              )}
            </div>

            {displayedResult ? (
              chartTab === 'performance' ? (
                <div className="space-y-3">
                  <div className="bg-[#061322] border border-cyan-400/20 rounded-xl p-2 overflow-hidden">
                    <D3EquityChart
                      points={displayedResult.equityCurve}
                      trades={displayedResult.trades}
                      initialCapital={displayedResult.config.initialCapital}
                      pipSize={activeDataset.pipSize}
                      height={300}
                      theme="dark"
                    />
                  </div>

                  {/* 5-KPI Performance Strip (100% synced to displayedResult slice) */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono tabular-nums">
                    <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Net Profit</div>
                      <div
                        className={`text-sm font-bold mt-0.5 ${
                          displayedResult.analytics.netProfit >= 0 ? 'text-emerald-300' : 'text-rose-400'
                        }`}
                      >
                        {displayedResult.analytics.netProfit >= 0 ? '+' : '-'}$
                        {Math.abs(displayedResult.analytics.netProfit).toFixed(2)}
                      </div>
                    </div>
                    <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Trades</div>
                      <div className="text-sm font-bold text-white mt-0.5">
                        {displayedResult.analytics.totalTrades}
                      </div>
                    </div>
                    <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Win Rate</div>
                      <div className="text-sm font-bold text-cyan-300 mt-0.5">
                        {displayedResult.analytics.winRate.toFixed(2)}%
                      </div>
                    </div>
                    <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Max Drawdown</div>
                      <div className="text-sm font-bold text-rose-400 mt-0.5 whitespace-nowrap">
                        -${displayedResult.analytics.maxDrawdown.toFixed(0)}{' '}
                        <span className="text-[11px] font-normal text-rose-300/80">
                          ({displayedResult.analytics.maxDrawdownPct.toFixed(1)}%)
                        </span>
                      </div>
                    </div>
                    <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Profit Factor</div>
                      <div className="text-sm font-bold text-white mt-0.5">
                        {displayedResult.analytics.profitFactor.toFixed(2)}
                      </div>
                    </div>
                  </div>

                  {/* Manual Mode Delta Comparison Strip */}
                  {manualComparisonDelta && (
                    <div className="bg-[#0B2038] border border-cyan-400/35 rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-cyan-200 font-semibold font-sans">
                          Manual Delta vs {manualComparisonDelta.prevFingerprint}:
                        </span>
                        <span
                          className={
                            manualComparisonDelta.netProfitDelta >= 0
                              ? 'text-emerald-300'
                              : 'text-rose-400'
                          }
                        >
                          Net {manualComparisonDelta.netProfitDelta >= 0 ? '+' : '-'}$
                          {Math.abs(manualComparisonDelta.netProfitDelta).toFixed(2)}
                        </span>
                        <span className="text-slate-300">
                          PF {manualComparisonDelta.profitFactorDelta >= 0 ? '+' : ''}
                          {manualComparisonDelta.profitFactorDelta.toFixed(2)}
                        </span>
                        <span className="text-slate-300">
                          Win {manualComparisonDelta.winRateDelta >= 0 ? '+' : ''}
                          {manualComparisonDelta.winRateDelta.toFixed(1)}%
                        </span>
                        <span
                          className={
                            manualComparisonDelta.maxDrawdownPctDelta <= 0
                              ? 'text-emerald-300'
                              : 'text-rose-400'
                          }
                        >
                          DD {manualComparisonDelta.maxDrawdownPctDelta >= 0 ? '+' : ''}
                          {manualComparisonDelta.maxDrawdownPctDelta.toFixed(2)}%
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 font-sans">
                        <button
                          type="button"
                          onClick={handleRestorePreviousManual}
                          className="px-2 py-0.5 rounded bg-cyan-400/20 border border-cyan-400/40 text-cyan-100 hover:bg-cyan-400/30 text-[10px] font-semibold cursor-pointer"
                        >
                          Restore Previous
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreviousManualResult(null)}
                          className="px-2 py-0.5 rounded bg-white/5 text-slate-300 hover:text-white text-[10px] cursor-pointer"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Net Daily P&L & Weekday Performance Charts */}
                  <DailyWeekdayCharts
                    dailyPnl={dailyPnlSeries}
                    weekdayPerf={weekdayPerfSeries}
                  />
                </div>
              ) : chartTab === 'candlestick' ? (
                <div className="h-[420px] bg-[#061322] border border-cyan-400/20 rounded-xl overflow-hidden flex flex-col">
                  <CandlestickChart
                    bars={displayedResult.bars}
                    indicators={displayedResult.indicators}
                    trades={displayedResult.trades}
                    selectedTradeId={selectedTradeId}
                    replayIndex={null}
                    focusBarIndex={focusBarIndex}
                    symbol={displayedResult.config.symbol}
                    pipSize={activeDataset.pipSize}
                    onSelectTrade={(tr) => {
                      setSelectedTradeId(tr.id);
                      setFocusBarIndex(tr.entryBarIndex);
                    }}
                  />
                </div>
              ) : (
                <div className="bg-[#061322] border border-cyan-400/20 rounded-xl p-2 overflow-hidden">
                  <EquityChart
                    points={displayedResult.equityCurve}
                    initialCapital={displayedResult.config.initialCapital}
                    height={360}
                  />
                </div>
              )
            ) : (
              <div className="h-80 bg-[#061322] border border-cyan-400/20 rounded-xl flex flex-col items-center justify-center p-6 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-cyan-400/15 border border-cyan-400/30 flex items-center justify-center text-cyan-300">
                  <TrendingUp className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md">
                  <h3 className="text-sm font-bold text-white">Ready to Test {strategy.name}</h3>
                  <p className="text-xs text-slate-400">
                    Run a manual configuration or launch the Testing Loop to inspect Equity, Daily P&amp;L, Weekday Performance, and Candlestick Trade Entries on {draftSymbol}.
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/30 text-white cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current text-cyan-300" />
                    Run Manual Test
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStartTestingLoop({ resume: canResume })}
                    disabled={isRunButtonBlocked}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] shadow-[0_4px_16px_rgba(20,226,216,0.28)] cursor-pointer disabled:opacity-40"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Start Testing Loop
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* SECTION D — BACKTEST RESULTS & TESTING LOOP PASSES */}
          <section
            aria-label="Section D — Backtest Results"
            className="card-midnight rounded-2xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-400/15 pb-3">
              <div className="flex flex-wrap items-center gap-1 p-0.5 bg-[#061322] border border-cyan-400/20 rounded-2xl sm:rounded-full text-[11px]">
                <button
                  type="button"
                  onClick={() => setResultsTab('passes')}
                  className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                    resultsTab === 'passes'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Strategies ({visibleRuns.length}
                  {optimisationSummary && optimisationSummary.totalExecuted !== visibleRuns.length
                    ? ` / ${optimisationSummary.totalExecuted}`
                    : ''}
                  )
                </button>
                <button
                  type="button"
                  onClick={() => setResultsTab('trades')}
                  className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                    resultsTab === 'trades'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Trades Log ({displayedResult?.trades.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setResultsTab('monte_carlo')}
                  className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                    resultsTab === 'monte_carlo'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Monte Carlo
                </button>
                <button
                  type="button"
                  onClick={() => setResultsTab('prop_evaluation')}
                  className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                    resultsTab === 'prop_evaluation'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Prop Firm Evaluation
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {resultsTab === 'passes' && optimisationSummary && (
                  <>
                    <button
                      type="button"
                      onClick={() => setFilterProfitableOnly((v) => !v)}
                      className={`px-2.5 py-1 rounded-full border cursor-pointer ${
                        filterProfitableOnly
                          ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                          : 'bg-white/5 border-white/10 text-slate-300'
                      }`}
                    >
                      Profitable Only
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setResultsViewMode((m) => (m === 'top10' ? 'all' : 'top10'))
                      }
                      className="px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-slate-300 hover:text-white cursor-pointer"
                    >
                      {resultsViewMode === 'top10'
                        ? 'Top 10'
                        : `All (${optimisationSummary.runs.length})`}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const csv = exportOptimisationCsv(
                          optimisationSummary,
                          visibleRuns,
                          sweptParamColumns.map((a) => a.key),
                          {
                            strategyName: strategy.name,
                            symbol: draftSymbol,
                            timeframe: draftTimeframe,
                            dateFrom: draftDateFrom,
                            dateTo: draftDateTo,
                          }
                        );
                        downloadTextFile(
                          csv,
                          `${strategy.name.replace(/\s+/g, '_')}_passes.csv`,
                          'text/csv'
                        );
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/[0.08] hover:bg-white/[0.14] text-cyan-200 border border-cyan-400/25 cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const json = exportOptimisationJson(optimisationSummary, visibleRuns);
                        downloadTextFile(
                          json,
                          `${strategy.name.replace(/\s+/g, '_')}_passes.json`,
                          'application/json'
                        );
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 text-slate-200 border border-white/15 cursor-pointer"
                    >
                      JSON
                    </button>
                  </>
                )}
              </div>
            </div>

            {resultsTab === 'passes' ? (
              optimisationSummary && visibleRuns.length > 0 ? (
                <div className="space-y-3">
                  {bestByCriteria && (
                    <div
                      data-testid="best-inputs-breakdown"
                      className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2"
                    >
                      {[
                        {
                          key: 'pf',
                          label: 'Best Profit Factor',
                          run: bestByCriteria.bestProfitFactor,
                          headline: bestByCriteria.bestProfitFactor
                            ? `PF ${bestByCriteria.bestProfitFactor.profitFactor.toFixed(2)}`
                            : '--',
                          tone: 'text-sky-300',
                        },
                        {
                          key: 'bal',
                          label: 'Best Final Balance',
                          run: bestByCriteria.bestBalance,
                          headline: bestByCriteria.bestBalance
                            ? `$${(draftCapital + bestByCriteria.bestBalance.netProfit).toFixed(2)}`
                            : '--',
                          tone: 'text-emerald-300',
                        },
                        {
                          key: 'dd',
                          label: 'Lowest Drawdown',
                          run: bestByCriteria.lowestDrawdown,
                          headline: bestByCriteria.lowestDrawdown
                            ? `${bestByCriteria.lowestDrawdown.maxDrawdownPct.toFixed(2)}% DD`
                            : '--',
                          tone: 'text-cyan-300',
                        },
                        {
                          key: 'net',
                          label: 'Best Net Profit',
                          run: bestByCriteria.bestNetProfit,
                          headline: bestByCriteria.bestNetProfit
                            ? `${bestByCriteria.bestNetProfit.netProfit >= 0 ? '+' : '-'}$${Math.abs(bestByCriteria.bestNetProfit.netProfit).toFixed(2)}`
                            : '--',
                          tone:
                            bestByCriteria.bestNetProfit && bestByCriteria.bestNetProfit.netProfit >= 0
                              ? 'text-emerald-300'
                              : 'text-rose-400',
                        },
                      ].map((card) => {
                        const r = card.run;
                        if (!r) return null;
                        const inputsText = activeAxes
                          .slice(0, 3)
                          .map((ax) => `${ax.key}=${String(r.params[ax.key])}`)
                          .join(' · ');
                        return (
                          <button
                            key={card.key}
                            type="button"
                            onClick={() => void handleSelectCandidateRun(r)}
                            className="text-left bg-[#091829] hover:bg-cyan-400/10 border border-cyan-400/20 rounded-xl p-2.5 space-y-1 transition-colors cursor-pointer"
                          >
                            <div className="flex items-center justify-between gap-1 text-[10px] text-slate-400">
                              <span className="truncate">{card.label}</span>
                              <span className="font-mono text-slate-500">#{r.passNumber}</span>
                            </div>
                            <div className={`text-sm font-bold font-mono tabular-nums ${card.tone}`}>
                              {card.headline}
                            </div>
                            <div className="text-[10px] font-mono text-slate-300 truncate">
                              {inputsText || 'Default params'}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="overflow-x-auto max-h-80">
                    <table
                      data-testid="passes-results-table"
                      className="w-full text-left text-[11px] font-mono tabular-nums"
                    >
                    <thead>
                      <tr className="border-b border-cyan-400/15 text-slate-400 bg-[#061322]/85">
                        <th className="py-2 px-1.5">Attempt</th>
                        <th className="py-2 px-1.5">Equity</th>
                        <th className="py-2 px-1.5 text-right">Score</th>
                        <th className="py-2 px-1.5 text-right">IS Profit</th>
                        <th className="py-2 px-1.5 text-right">PF</th>
                        <th className="py-2 px-1.5 text-right">Win %</th>
                        <th className="py-2 px-1.5 text-right">DD %</th>
                        <th className="py-2 px-1.5 text-right">Trd</th>
                        <th className="py-2 px-1.5 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {visibleRuns.map((run) => {
                        const isSelected = selectedRun?.id === run.id;
                        const sparkValues = topPassSparklines[run.id] || [];
                        const scoreObj = computeAttemptQualityScore(
                          run,
                          isSelected ? outOfSampleResult : undefined
                        );
                        const paramSummary = sweptParamColumns
                          .slice(0, 2)
                          .map((ax) => `${ax.key}=${String(run.params[ax.key])}`)
                          .join(' ');
                        return (
                          <tr
                            key={run.id}
                            className={`transition-colors hover:bg-cyan-400/10 ${
                              isSelected ? 'bg-cyan-400/15' : ''
                            }`}
                          >
                            <td className="py-2 px-1.5">
                              <button
                                type="button"
                                onClick={() => void handleSelectCandidateRun(run)}
                                className="text-left cursor-pointer group"
                              >
                                <div className="font-bold text-white group-hover:text-cyan-300 whitespace-nowrap">
                                  #{run.passNumber} {run.isOverfitWarning ? '⚠' : ''}
                                </div>
                                {paramSummary && (
                                  <div className="text-[9px] text-slate-400 truncate max-w-[105px]">
                                    {paramSummary}
                                  </div>
                                )}
                              </button>
                            </td>
                            <td className="py-2 px-1.5">
                              <SparklineSvg
                                values={sparkValues}
                                width={58}
                                height={20}
                                baseline={draftCapital}
                              />
                            </td>
                            <td className="py-2 px-1.5 text-right">
                              <span
                                className={`px-1.5 py-0.5 rounded font-bold ${
                                  scoreObj.tone === 'emerald'
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : scoreObj.tone === 'amber'
                                      ? 'bg-amber-500/20 text-amber-300'
                                      : 'bg-rose-500/20 text-rose-300'
                                }`}
                              >
                                {scoreObj.score}
                              </span>
                            </td>
                            <td
                              className={`py-2 px-1.5 text-right font-bold whitespace-nowrap ${
                                run.netProfit >= 0 ? 'text-emerald-300' : 'text-rose-400'
                              }`}
                            >
                              {run.netProfit >= 0 ? '+' : '-'}${Math.abs(run.netProfit).toFixed(2)}
                            </td>
                            <td className="py-2 px-1.5 text-right text-slate-200">
                              {run.profitFactor.toFixed(2)}
                            </td>
                            <td className="py-2 px-1.5 text-right text-slate-200">
                              {run.winRate.toFixed(1)}%
                            </td>
                            <td className="py-2 px-1.5 text-right text-rose-400">
                              {run.maxDrawdownPct.toFixed(2)}%
                            </td>
                            <td className="py-2 px-1.5 text-right text-slate-300">
                              {run.totalTrades}
                            </td>
                            <td className="py-2 px-1.5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void handleSelectCandidateRun(run, 'candlestick')}
                                  className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-cyan-200 text-[10px] cursor-pointer"
                                  title="Inspect candidate trades & equity"
                                >
                                  Chart
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const setText = generateMt5SetFile(
                                      strategy,
                                      { ...draftConfig, params: run.params },
                                      null
                                    );
                                    downloadTextFile(
                                      setText,
                                      `${strategy.name.replace(/\s+/g, '_')}_pass${run.passNumber}.set`,
                                      'text/plain'
                                    );
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-slate-200 text-[10px] cursor-pointer"
                                  title="Export MT5 .set file"
                                >
                                  .set
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAppliedWorkspaceRunId(run.id);
                                    onApplyParamsToWorkspace(run.params, {
                                      symbol: draftSymbol,
                                      timeframe: draftTimeframe,
                                      dateFrom: draftDateFrom,
                                      dateTo: draftDateTo,
                                      modellingMode: draftModelling,
                                      simulationMode: modellingToSimulationMode(draftModelling),
                                    });
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-cyan-400 text-[#051220] font-semibold hover:bg-cyan-300 text-[10px] inline-flex items-center gap-0.5 cursor-pointer"
                                  title="Apply to Backtest Workspace"
                                >
                                  {appliedWorkspaceRunId === run.id ? 'Applied' : 'Use'}
                                  <ArrowUpRight className="w-2.5 h-2.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  </div>
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-slate-400">
                  No loop passes recorded yet. Click <strong>Run Testing Loop</strong> above to evaluate parameter configurations.
                </div>
              )
            ) : resultsTab === 'trades' ? (
              displayedResult && displayedResult.trades.length > 0 ? (
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-left text-[11px] font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-cyan-400/15 text-slate-400 bg-[#061322]/85">
                        <th className="py-2 px-2.5">#</th>
                        <th className="py-2 px-2">Side</th>
                        <th className="py-2 px-2">Entry UTC</th>
                        <th className="py-2 px-2 text-right">Entry</th>
                        <th className="py-2 px-2 text-right">Exit</th>
                        <th className="py-2 px-2 text-right">Net P&amp;L</th>
                        <th className="py-2 px-2 text-right">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {displayedResult.trades.map((t, i) => (
                        <tr
                          key={t.id}
                          className={`hover:bg-cyan-400/10 ${
                            selectedTradeId === t.id ? 'bg-cyan-400/15' : ''
                          }`}
                        >
                          <td className="py-1.5 px-2.5 text-slate-400">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedTradeId(t.id);
                                setFocusBarIndex(t.entryBarIndex);
                                setChartTab('candlestick');
                              }}
                              className="text-cyan-300 hover:underline cursor-pointer"
                            >
                              #{i + 1}
                            </button>
                          </td>
                          <td
                            className={`py-1.5 px-2 font-semibold uppercase ${
                              t.direction === 'long' ? 'text-emerald-300' : 'text-rose-300'
                            }`}
                          >
                            {t.direction}
                          </td>
                          <td className="py-1.5 px-2 text-slate-300">
                            {new Date(t.entryTime).toISOString().slice(5, 16).replace('T', ' ')}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-200">
                            {t.entryPrice.toFixed(activeDataset.pipSize < 0.001 ? 5 : 2)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-200">
                            {t.exitPrice.toFixed(activeDataset.pipSize < 0.001 ? 5 : 2)}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-bold ${
                              t.netPnl >= 0 ? 'text-emerald-300' : 'text-rose-400'
                            }`}
                          >
                            {t.netPnl >= 0 ? '+' : '-'}${Math.abs(t.netPnl).toFixed(2)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-400">{t.exitReason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-slate-400">
                  No executed trades to inspect. Run a manual backtest or select a loop pass first.
                </div>
              )
            ) : resultsTab === 'monte_carlo' ? (
              displayedResult && displayedResult.trades.length >= 2 ? (
                <div className="bg-white text-slate-900 rounded-xl p-3.5 border border-cyan-400/25 shadow-sm">
                  <MonteCarloPanel
                    trades={displayedResult.trades}
                    initialCapital={displayedResult.config.initialCapital}
                    tradeRegimes={mcTradeRegimes}
                    neighboringRunProfits={neighboringRunProfits}
                    title={`Monte Carlo Robustness — ${displayedResult.config.symbol} ${selectedRun ? `(Pass #${selectedRun.passNumber})` : `(${displayedWindowLabel})`}`}
                  />
                </div>
              ) : (
                <div className="p-6 text-center text-xs text-slate-400">
                  Execute a backtest with at least 2 closed trades to run Monte Carlo simulations.
                </div>
              )
            ) : (
              <PropFirmEvaluationPanel
                displayedResult={displayedResult}
                displayedWindowLabel={displayedWindowLabel}
                selectedRun={selectedRun}
                persistenceUserKey={persistenceUserKey}
                userEmail={userEmail}
                userDisplayName={userDisplayName}
                isAdmin={isAdmin}
                isE2eFixture={isE2eFixture}
                strategyId={strategy.id}
                strategyName={strategy.name}
              />
            )}
          </section>
        </div>

        {/* RIGHT COLUMN: SECTION C — SYMBOLS WATCHLIST */}
        <section
          aria-label="Section C — Symbols Watchlist"
          className="card-midnight rounded-2xl p-4 space-y-3 min-w-0"
        >
          <div className="flex items-center justify-between border-b border-cyan-400/15 pb-3">
            <div className="flex items-center gap-1.5">
              <Database className="w-4 h-4 text-cyan-400" />
              <h2 className="text-xs font-bold text-white uppercase tracking-wider">
                Watchlist
              </h2>
            </div>
            <span className="font-mono text-[11px] text-cyan-300">{datasets.length} Feeds</span>
          </div>

          {/* Search Input */}
          <div className="flex items-center gap-2 bg-[#061322] border border-cyan-400/20 rounded-xl px-2.5 py-1.5">
            <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <input
              type="search"
              value={watchlistQuery}
              onChange={(e) => setWatchlistQuery(e.target.value)}
              placeholder="Search symbol or name..."
              aria-label="Search watchlist symbols"
              className="flex-1 bg-transparent text-xs text-white placeholder:text-slate-500 focus:outline-none min-w-0"
            />
          </div>

          {/* Filter Pills */}
          <div className="flex flex-wrap gap-1 text-[10px]">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'archives', label: 'Archives' },
                { id: 'cloud', label: 'Cloud' },
                { id: 'synthetic', label: 'Synth' },
              ] as { id: WatchlistFilterTab; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setWatchlistFilter(tab.id)}
                className={`px-2.5 py-1 rounded-full font-semibold cursor-pointer border ${
                  watchlistFilter === tab.id
                    ? 'bg-cyan-400/20 border-cyan-400/55 text-cyan-100'
                    : 'bg-white/[0.03] border-white/10 text-slate-400 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Grouped Instrument Watchlist */}
          <div className="space-y-3 max-h-[640px] overflow-y-auto pr-1">
            {watchlistGroups.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-500">
                No matching instruments found.
              </div>
            ) : (
              watchlistGroups.map((group) => (
                <div key={group.assetClass} className="space-y-1.5">
                  <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400 px-1">
                    {group.assetClass} · {group.items.length}
                  </div>
                  {group.items.map((ds) => {
                    const isSelected = ds.symbol === draftSymbol;
                    const spark = buildWatchlistSparkline(ds, customTicksMap[ds.symbol]);
                    const isPositive = (spark.changePct ?? 0) >= 0;
                    const decimals = ds.pipSize < 0.001 ? 4 : ds.pipSize < 0.05 ? 2 : 1;
                    return (
                      <button
                        key={ds.symbol}
                        type="button"
                        onClick={() => {
                          setDraftSymbol(ds.symbol);
                          setDraftSpread(ds.avgSpreadPips);
                          if (!ds.isSynthetic && ds.dateFrom && ds.dateTo) {
                            setDraftDateFrom(ds.dateFrom);
                            setDraftDateTo(ds.dateTo);
                          }
                        }}
                        className={`w-full text-left p-2.5 rounded-xl border transition-all cursor-pointer grid grid-cols-12 items-center gap-2 ${
                          isSelected
                            ? 'bg-cyan-400/15 border-cyan-400/60 shadow-[0_0_14px_rgba(20,226,216,0.18)]'
                            : 'bg-white/[0.02] border-white/10 hover:bg-white/[0.05] hover:border-cyan-400/30'
                        }`}
                      >
                        <div className="col-span-5 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-bold text-white text-xs truncate">
                              {ds.symbol}
                            </span>
                            <span
                              className={`px-1 py-0.2 rounded text-[8px] font-mono font-semibold ${
                                ds.isSynthetic
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : 'bg-emerald-500/20 text-emerald-300'
                              }`}
                            >
                              {ds.isSynthetic ? 'SIM' : 'REAL'}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-400 truncate">{ds.provider}</div>
                        </div>

                        <div className="col-span-3 flex justify-center">
                          <SparklineSvg
                            values={spark.prices}
                            width={56}
                            height={22}
                          />
                        </div>

                        <div className="col-span-4 text-right font-mono tabular-nums">
                          {spark.lastPrice !== null && spark.changePct !== null ? (
                            <>
                              <div className="text-[11px] font-semibold text-white">
                                {spark.lastPrice.toFixed(decimals)}
                              </div>
                              <div
                                className={`text-[10px] ${
                                  isPositive ? 'text-emerald-300' : 'text-rose-400'
                                }`}
                              >
                                {isPositive ? '+' : ''}
                                {spark.changePct.toFixed(2)}%
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="text-[11px] font-semibold text-slate-400">--</div>
                              <div className="text-[9px] text-amber-300/90">{spark.statusLabel}</div>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
