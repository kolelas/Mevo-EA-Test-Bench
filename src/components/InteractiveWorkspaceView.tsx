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
  TickRecord,
  Timeframe,
} from '../types/quant';
import {
  generateMonteCarloCombinations,
  generateParameterCombinations,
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
  axesConfigToOptimisationAxes,
  buildGenericAxesConfig,
  estimateTotalCombinationSpace,
  GenericScaleMode,
  sanitizeParamsToStrategy,
  setAllTunableAxesEnabled,
} from '../engine/genericOptimiser';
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
import { SparklineSvg } from './workspace/SparklineSvg';

interface InteractiveWorkspaceViewProps {
  strategy: StrategyDefinition;
  datasets: DatasetInfo[];
  customTicksMap: Record<string, TickRecord[]>;
  config: BacktestConfig;
  savedSummary?: OptimisationSearchSummary | null;
  autoRunTrigger?: number;
  onEnsureTicksForRange?: (
    symbol: string,
    dateFrom: string,
    dateTo: string
  ) => Promise<TickRecord[]>;
  onOptimisationComplete?: (summary: OptimisationSearchSummary) => void;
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
type LoopState = 'idle' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed' | 'exhausted';
type ChartDisplayTab = 'performance' | 'candlestick' | 'equity';
type ResultsTab = 'passes' | 'trades' | 'monte_carlo';
type SampleFilterTab = 'in_sample' | 'out_of_sample';

const PASS_BUDGET_PRESETS = [100, 500, 1000, 2000, 5000];
const CHART_RANGE_PRESETS = [
  { label: '7D', days: 7 },
  { label: '14D', days: 14 },
  { label: '1M', days: 30 },
  { label: '3M', days: 90 },
  { label: '6M', days: 180 },
  { label: '1Y', days: 365 },
] as const;

export const InteractiveWorkspaceView: React.FC<InteractiveWorkspaceViewProps> = ({
  strategy,
  datasets,
  customTicksMap,
  config,
  savedSummary = null,
  autoRunTrigger = 0,
  onEnsureTicksForRange,
  onOptimisationComplete,
  onUpdateConfig,
  onApplyParamsToWorkspace,
}) => {
  // Section A tabs & modes
  const [assistantTab, setAssistantTab] = useState<AssistantTab>('loop');
  const [planMode, setPlanMode] = useState<PlanMode>('automated');
  const [loopState, setLoopState] = useState<LoopState>(
    savedSummary && savedSummary.totalExecuted > 0 ? 'completed' : 'idle'
  );
  const [assistantInput, setAssistantInput] = useState('');
  const [isGeminiLoading, setIsGeminiLoading] = useState(false);
  const [geminiPlan, setGeminiPlan] = useState<GeminiCombinationPlan | null>(null);
  const [geminiError, setGeminiError] = useState<string | null>(null);

  // Section B & D tabs
  const [chartTab, setChartTab] = useState<ChartDisplayTab>('performance');
  const [resultsTab, setResultsTab] = useState<ResultsTab>('passes');
  const [sampleSplitPct, setSampleSplitPct] = useState<number>(68);
  const [sampleFocus, setSampleFocus] = useState<SampleFilterTab>('in_sample');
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

  // Automated sweep configuration
  const [optAlgorithm, setOptAlgorithm] = useState<OptimizationAlgorithm>('genetic');
  const [optCriterion, setOptCriterion] = useState<OptimizationCriterion>('profit_to_drawdown_max');
  const [scaleMode, setScaleMode] = useState<GenericScaleMode>('deep');
  const [maxPasses, setMaxPasses] = useState<number>(500);
  const [minNetProfit, setMinNetProfit] = useState<number>(1);
  const [minWinningTrades, setMinWinningTrades] = useState<number>(1);
  const [genericAxes, setGenericAxes] = useState<GenericAxisConfig[]>(() =>
    buildGenericAxesConfig(strategy, 'deep')
  );

  // Active execution, IS/OOS splits & sweep results
  const [activeResult, setActiveResult] = useState<BacktestResult | null>(null);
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

  // Automated loop live telemetry
  const [loopProgress, setLoopProgress] = useState<{
    executed: number;
    totalPlanned: number;
    profitableCount: number;
    bestNetProfit: number;
    bestScore: number;
    generation?: number;
  }>({
    executed: savedSummary?.totalExecuted ?? 0,
    totalPlanned: savedSummary?.totalPlanned ?? 0,
    profitableCount: savedSummary?.profitableCount ?? 0,
    bestNetProfit: savedSummary?.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity,
    bestScore: savedSummary?.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity,
    generation: savedSummary?.generationsCompleted,
  });
  const [statusMessage, setStatusMessage] = useState<{ text: string; ok: boolean } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const lastHandledTriggerRef = useRef<number>(0);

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

  // Sync savedSummary & axes when strategy changes
  useEffect(() => {
    abortRef.current?.abort();
    setGenericAxes(buildGenericAxesConfig(strategy, scaleMode));
    setOptimisationSummary(savedSummary ?? null);
    setSelectedRun(savedSummary?.top10ByProfitToDrawdown?.[0] ?? null);
    setGeminiPlan(null);
    setGeminiError(null);
    setLoopState(savedSummary && savedSummary.totalExecuted > 0 ? 'completed' : 'idle');
    setLoopProgress({
      executed: savedSummary?.totalExecuted ?? 0,
      totalPlanned: savedSummary?.totalPlanned ?? 0,
      profitableCount: savedSummary?.profitableCount ?? 0,
      bestNetProfit: savedSummary?.top10ByProfitToDrawdown?.[0]?.netProfit ?? -Infinity,
      bestScore: savedSummary?.top10ByProfitToDrawdown?.[0]?.criterionScore ?? -Infinity,
      generation: savedSummary?.generationsCompleted,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strategy.id, paramSchemaSignature]);

  useEffect(() => {
    if (loopState !== 'running' && savedSummary) {
      setOptimisationSummary(savedSummary);
      if (!selectedRun && savedSummary.top10ByProfitToDrawdown[0]) {
        setSelectedRun(savedSummary.top10ByProfitToDrawdown[0]);
      }
    }
  }, [savedSummary, loopState, selectedRun]);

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

  const isStale = useMemo(() => {
    if (!activeResult) return false;
    const activeFp = computeConfigFingerprint(activeResult.config, activeResult.config.strategyId);
    return activeFp !== currentFingerprint;
  }, [activeResult, currentFingerprint]);

  const activeAxes = useMemo(() => axesConfigToOptimisationAxes(genericAxes), [genericAxes]);
  const tunableCount = useMemo(
    () => genericAxes.filter((a) => a.type !== 'string').length,
    [genericAxes]
  );
  const enabledCount = useMemo(
    () => genericAxes.filter((a) => a.enabled && a.type !== 'string').length,
    [genericAxes]
  );
  const allTunableSelected = tunableCount > 0 && enabledCount === tunableCount;
  const totalGridSpace = useMemo(
    () => (optAlgorithm === 'disabled' ? 1 : estimateTotalCombinationSpace(activeAxes)),
    [activeAxes, optAlgorithm]
  );

  const plannedCombinations = useMemo(() => {
    if (optAlgorithm === 'disabled' || activeAxes.length === 0) return 1;
    if (optAlgorithm === 'genetic') return Math.min(maxPasses, totalGridSpace);
    if (optAlgorithm === 'monte_carlo' || optAlgorithm === 'gemini_ai') {
      return generateMonteCarloCombinations(
        activeAxes,
        draftConfig.params,
        maxPasses,
        optAlgorithm === 'gemini_ai' ? 88421 : 777123,
        geminiPlan?.priorityCombinations.map((p) => p.params)
      ).length;
    }
    return generateParameterCombinations(activeAxes, draftConfig.params, maxPasses).length;
  }, [activeAxes, draftConfig.params, maxPasses, optAlgorithm, totalGridSpace, geminiPlan]);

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
    (paramsOverride: Record<string, StrategyParamValue>, ticks: TickRecord[]) => {
      const cleanParams = sanitizeParamsToStrategy(strategy, paramsOverride);
      const targetConfig: BacktestConfig = { ...draftConfig, params: cleanParams };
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

  // Execute single manual backtest
  const handleRunManualBacktest = async (paramsOverride?: Record<string, StrategyParamValue>) => {
    const resolved = await resolveTicksForExecution();
    if (resolved.error) {
      setStatusMessage({ ok: false, text: resolved.error });
      return;
    }

    const nextParams = paramsOverride ? sanitizeParamsToStrategy(strategy, paramsOverride) : draftParams;
    if (paramsOverride) setDraftParams(nextParams);

    const validation = validateBacktestInputs(
      strategy,
      activeDataset,
      resolved.ticks,
      { ...draftConfig, params: nextParams }
    );
    if (!validation.valid) {
      setStatusMessage({ ok: false, text: validation.error || 'Backtest configuration is invalid.' });
      return;
    }

    setStatusMessage({
      ok: true,
      text: `Executing deterministic backtest on ${draftSymbol} (${draftDateFrom} → ${draftDateTo})...`,
    });

    try {
      const { fullRes, oosRes } = evaluateFullWithIsOos(nextParams, resolved.ticks);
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
          ? `Completed run (${currentFingerprint}). Net Profit: ${fullRes.analytics.netProfit >= 0 ? '+' : '-'}$${Math.abs(fullRes.analytics.netProfit).toFixed(2)} across ${fullRes.analytics.totalTrades} trades${oosRes ? ` · OOS: $${oosRes.analytics.netProfit.toFixed(2)}` : ''}.`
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
          budget: maxPasses,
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
        text: `Gemini AI proposed a parameter search plan (${plan.priorityCombinations.length} priority candidates). Ready to run loop.`,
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

  // Automated Loop Execution
  const handleStartAutomatedLoop = async (overridePlan?: {
    plan: GeminiCombinationPlan;
    nextAxes: GenericAxisConfig[];
    algorithm?: OptimizationAlgorithm;
  }) => {
    if (loopState === 'running') return;

    if (!strategy.compiledValid) {
      setStatusMessage({
        ok: false,
        text: `Strategy "${strategy.name}" has unresolved compile errors. Fix it in Strategy Lab before starting the loop.`,
      });
      return;
    }

    let activeAlg = overridePlan?.algorithm ?? optAlgorithm;
    let workingAxes = overridePlan?.nextAxes ?? genericAxes;
    let workingPlan = overridePlan?.plan ?? geminiPlan;

    if (activeAlg === 'gemini_ai' && !workingPlan) {
      const generated = await handleRequestGeminiPlan(false);
      if (!generated) return;
      workingPlan = generated.plan;
      workingAxes = generated.nextAxes;
      activeAlg = 'gemini_ai';
    }

    for (const ax of workingAxes) {
      if (ax.enabled && (ax.type === 'int' || ax.type === 'float')) {
        if (!Number.isFinite(ax.step) || ax.step <= 0) {
          setStatusMessage({
            ok: false,
            text: `Parameter "${ax.label}" must have step > 0.`,
          });
          return;
        }
        if (!Number.isFinite(ax.start) || !Number.isFinite(ax.end) || ax.end < ax.start) {
          setStatusMessage({
            ok: false,
            text: `Parameter "${ax.label}" end (${ax.end}) must be >= start (${ax.start}).`,
          });
          return;
        }
      }
    }

    const optAxes = axesConfigToOptimisationAxes(workingAxes);
    if (activeAlg !== 'disabled' && optAxes.length === 0) {
      setStatusMessage({
        ok: false,
        text: 'Enable at least one parameter axis in Plan before starting the automated loop.',
      });
      return;
    }

    const resolved = await resolveTicksForExecution();
    if (resolved.error) {
      setStatusMessage({ ok: false, text: resolved.error });
      return;
    }

    const split = splitTicksInSampleOutOfSample(resolved.ticks, sampleSplitPct);
    const sweepTicks =
      split.inSampleTicks.length >= 40 && split.outOfSampleTicks.length >= 20
        ? split.inSampleTicks
        : resolved.ticks;

    const controller = new AbortController();
    abortRef.current = controller;
    setLoopState('running');
    setAssistantTab('loop');
    setLoopProgress({
      executed: 0,
      totalPlanned: plannedCombinations,
      profitableCount: 0,
      bestNetProfit: -Infinity,
      bestScore: -Infinity,
      generation: activeAlg === 'genetic' ? 1 : undefined,
    });
    setStatusMessage({
      ok: true,
      text: `Running ${activeAlg.replace('_', ' ')} loop (${plannedCombinations.toLocaleString()} planned passes on ${draftSymbol} In-Sample)...`,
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

    try {
      const summary = await runOptimisationSearchAsync(
        strategy,
        activeDataset,
        sweepTicks,
        draftConfig,
        {
          axes: optAxes,
          algorithm: activeAlg,
          criterion: optCriterion,
          stopOnProfitable: false,
          minNetProfit,
          minWinningTrades,
          maxCombinations: maxPasses,
          priorityCombinations:
            activeAlg === 'gemini_ai' && workingPlan
              ? workingPlan.priorityCombinations.map((p) => p.params)
              : undefined,
        },
        (prog) => setLoopProgress(prog),
        controller.signal
      );

      setOptimisationSummary(summary);
      onOptimisationComplete?.(summary);
      const topRun = summary.top10ByProfitToDrawdown[0] || summary.runs[0] || null;
      if (topRun) {
        setSelectedRun(topRun);
        setDraftParams(sanitizeParamsToStrategy(strategy, topRun.params));
        evaluateFullWithIsOos(topRun.params, resolved.ticks);
      }

      if (controller.signal.aborted) {
        setLoopState('cancelled');
        setStatusMessage({
          ok: false,
          text: `Automated loop stopped early after ${summary.totalExecuted.toLocaleString()} passes (${summary.profitableCount} profitable).`,
        });
      } else {
        setLoopState(summary.totalExecuted >= summary.totalPlanned ? 'completed' : 'exhausted');
        setStatusMessage({
          ok: true,
          text: `Loop finished: ${summary.totalExecuted.toLocaleString()} passes evaluated in ${(summary.elapsedMs / 1000).toFixed(2)}s (${summary.profitableCount} profitable).`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted || msg.toLowerCase().includes('abort')) {
        setLoopState('cancelled');
        setStatusMessage({ ok: false, text: 'Automated loop cancelled.' });
      } else {
        setLoopState('failed');
        setStatusMessage({ ok: false, text: `Automated loop failed: ${msg}` });
      }
    } finally {
      abortRef.current = null;
    }
  };

  useEffect(() => {
    if (autoRunTrigger > 0 && autoRunTrigger !== lastHandledTriggerRef.current && loopState !== 'running') {
      lastHandledTriggerRef.current = autoRunTrigger;
      void handleStartAutomatedLoop();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunTrigger, loopState]);

  const handlePauseLoop = () => {
    abortRef.current?.abort();
    setLoopState('paused');
    setStatusMessage({ ok: true, text: 'Automated loop paused; partial candidates preserved below.' });
  };

  const handleCancelLoop = () => {
    abortRef.current?.abort();
    setLoopState('cancelled');
    setStatusMessage({ ok: false, text: 'Automated loop cancelled.' });
  };

  const handleSelectCandidateRun = async (run: OptimisationRun, targetChart?: ChartDisplayTab) => {
    setSelectedRun(run);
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

  // Displayed result respects In-Sample / Out-Of-Sample / Full view
  const displayedResult = useMemo(() => {
    if (!activeResult) return null;
    if (sampleFocus === 'out_of_sample' && outOfSampleResult) return outOfSampleResult;
    if (sampleFocus === 'in_sample' && inSampleResult && outOfSampleResult) {
      // Allow full equity curve when full run is preferred, or IS when segmented
      return activeResult;
    }
    return activeResult;
  }, [activeResult, inSampleResult, outOfSampleResult, sampleFocus]);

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
    const splitIndex = Math.max(2, Math.min(sampled.length - 2, Math.round((sampled.length * sampleSplitPct) / 100)));
    return { values: sampled, splitIndex };
  }, [activeResult, sampleSplitPct]);

  const featuredAttempt = selectedRun || optimisationSummary?.top10ByProfitToDrawdown?.[0] || null;
  const featuredScore = useMemo(() => {
    if (featuredAttempt) {
      return computeAttemptQualityScore(featuredAttempt, outOfSampleResult);
    }
    if (activeResult) {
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
    return null;
  }, [featuredAttempt, activeResult, outOfSampleResult]);

  const visibleRuns: OptimisationRun[] = useMemo(() => {
    if (!optimisationSummary) return [];
    const base =
      resultsViewMode === 'top10'
        ? optimisationSummary.top10ByProfitToDrawdown
        : optimisationSummary.runs;
    const filtered = filterProfitableOnly
      ? base.filter((r) => r.netProfit > 0 && r.winningTrades >= minWinningTrades)
      : base;
    return filtered.slice(0, resultsViewMode === 'top10' ? 10 : 200);
  }, [optimisationSummary, resultsViewMode, filterProfitableOnly, minWinningTrades]);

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
    if (cmd.includes('/loop') || cmd.includes('run loop') || cmd.includes('optimize')) {
      await handleStartAutomatedLoop();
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

  return (
    <div className="p-3 sm:p-5 space-y-4 text-slate-100 min-h-screen bg-[#06111E]">
      {/* Top Workspace Header Bar */}
      <div className="card-spotlight-navy rounded-2xl px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-9 h-9 rounded-xl bg-gradient-to-br from-cyan-400 to-sky-500 text-[#05111E] flex items-center justify-center shrink-0 shadow-[0_0_16px_rgba(20,226,216,0.3)]">
            <Cpu className="w-4 h-4 stroke-[2.5]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
                {strategy.name} — Interactive Backtest &amp; Optimisation Lab
              </h1>
              <span className="px-2 py-0.5 rounded bg-white/10 font-mono text-[10px] text-cyan-300 uppercase">
                {strategy.engine} v{strategy.version}
              </span>
              <span className="px-2 py-0.5 rounded bg-black/30 border border-white/10 font-mono text-[10px] text-slate-300">
                {currentFingerprint}
              </span>
            </div>
            <p className="text-[11px] text-slate-300 truncate">
              {draftSymbol} {draftTimeframe} · {draftDateFrom} → {draftDateTo} · {activeDataset.provider} (
              {activeDataset.isSynthetic ? 'Synthetic Sandbox' : 'Verified Archive'}) · Split {sampleSplitPct}% IS /{' '}
              {100 - sampleSplitPct}% OOS
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRunManualBacktest()}
            disabled={loopState === 'running'}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-white/10 hover:bg-white/15 border border-white/20 text-white cursor-pointer disabled:opacity-40"
          >
            <Play className="w-3.5 h-3.5 text-cyan-300" />
            <span>Run Manual Test</span>
          </button>

          {loopState === 'running' ? (
            <>
              <button
                type="button"
                onClick={handlePauseLoop}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
              >
                <Pause className="w-3.5 h-3.5 fill-current" />
                <span>Pause Loop</span>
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
          ) : (
            <button
              type="button"
              onClick={() => void handleStartAutomatedLoop()}
              disabled={isGeminiLoading}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-gradient-to-r from-teal-400 to-cyan-400 hover:from-teal-300 hover:to-cyan-300 text-[#051220] shadow-[0_6px_18px_rgba(20,226,216,0.28)] cursor-pointer disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Run {plannedCombinations.toLocaleString()} Loop Passes</span>
            </button>
          )}
        </div>
      </div>

      {/* Status & Stale Banners */}
      {statusMessage && (
        <div
          role="status"
          className={`rounded-xl px-4 py-2.5 text-xs flex items-center justify-between gap-3 border ${
            statusMessage.ok
              ? 'bg-[#0B2538] border-cyan-400/30 text-cyan-100'
              : 'bg-rose-950/50 border-rose-500/40 text-rose-100'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMessage.ok ? (
              <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0" />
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
      <div className="grid grid-cols-1 xl:grid-cols-[310px_minmax(0,1fr)_270px] gap-4 items-start">
        {/* LEFT COLUMN: SECTION A — AI ASSISTANT */}
        <section
          aria-label="Section A — AI Assistant"
          className="card-midnight rounded-2xl p-4 space-y-3.5 border border-cyan-400/20 min-w-0"
        >
          {/* Header + Plan / Loop Segmented Control */}
          <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
              <h2 className="text-xs font-bold text-white uppercase tracking-wider truncate">
                AI Assistant
              </h2>
            </div>

            <div className="flex items-center p-0.5 bg-[#061220] border border-white/10 rounded-lg text-[11px]">
              <button
                type="button"
                onClick={() => setAssistantTab('plan')}
                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                  assistantTab === 'plan'
                    ? 'bg-cyan-400 text-[#051220]'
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
                    ? 'bg-cyan-400 text-[#051220]'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                Loop
              </button>
            </div>
          </div>

          {/* Live Loop Status Strip */}
          <div className="flex items-center justify-between text-[11px] bg-[#071525] border border-white/10 rounded-xl px-3 py-2">
            <span className="text-slate-300 font-medium">
              Backtest loop ·{' '}
              <strong
                className={
                  loopState === 'running'
                    ? 'text-emerald-300'
                    : loopState === 'completed'
                      ? 'text-cyan-300'
                      : loopState === 'failed' || loopState === 'cancelled'
                        ? 'text-rose-300'
                        : 'text-slate-200'
                }
              >
                {loopState === 'completed' ? 'Done' : loopState.toUpperCase()}
              </strong>
            </span>
            <span className="font-mono text-cyan-300 tabular-nums">
              {loopProgress.executed}/{loopProgress.totalPlanned || plannedCombinations}
            </span>
          </div>

          {assistantTab === 'loop' ? (
            <div className="space-y-3.5">
              {/* Progress Bar */}
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-slate-400">
                  <span>
                    {loopState === 'running'
                      ? `Evaluating Gen ${loopProgress.generation ?? 1}`
                      : optimisationSummary
                        ? `Found ${optimisationSummary.profitableCount} profitable`
                        : 'Awaiting execution'}
                  </span>
                  <span className="font-mono text-slate-300">
                    {loopProgress.bestNetProfit > -Infinity
                      ? `Best $${loopProgress.bestNetProfit.toFixed(0)}`
                      : '--'}
                  </span>
                </div>
                <div className="w-full h-1.5 bg-white/10 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-teal-400 to-cyan-400 transition-all duration-300"
                    style={{
                      width: `${Math.min(
                        100,
                        (loopProgress.executed / Math.max(1, loopProgress.totalPlanned || plannedCombinations)) * 100
                      )}%`,
                    }}
                  />
                </div>
              </div>

              {/* Execution & Best-So-Far Card (Matches Reference Screenshots 1-3) */}
              <div className="bg-[#071525] border border-white/10 rounded-xl p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <span className="text-amber-300 font-semibold whitespace-nowrap">
                    {featuredAttempt
                      ? `Pass #${featuredAttempt.passNumber}`
                      : activeResult
                        ? `Manual · ${currentFingerprint}`
                        : 'Pending run'}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setChartTab('performance')}
                      disabled={!activeResult}
                      className="px-2 py-1 rounded-md bg-white/10 hover:bg-white/15 text-slate-100 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Open report
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartTab('candlestick')}
                      disabled={!activeResult}
                      className="px-2 py-1 rounded-md bg-cyan-400/20 border border-cyan-400/40 hover:bg-cyan-400/30 text-cyan-200 text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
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
                    Run a manual backtest or launch the automated loop to score In-Sample vs Out-of-Sample robustness.
                  </p>
                )}

                {/* In-Sample / Out-Of-Sample Mini Split Equity Curve */}
                <div className="bg-[#05101D] border border-white/5 rounded-lg p-2 space-y-1">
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
                <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[11px] font-mono pt-1 border-t border-white/10">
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

              {/* Gemini AI Hypothesis Plan Summary (if loaded) */}
              {geminiPlan && (
                <div className="bg-cyan-500/10 border border-cyan-400/30 rounded-xl p-3 space-y-1 text-[11px]">
                  <div className="font-semibold text-cyan-200 flex items-center justify-between">
                    <span>AI Director Hypothesis</span>
                    <span className="font-mono text-[10px]">{geminiPlan.model}</span>
                  </div>
                  <p className="text-slate-300 leading-relaxed">{geminiPlan.strategyDiagnosis}</p>
                </div>
              )}
              {geminiError && (
                <div className="bg-rose-950/40 border border-rose-500/30 rounded-xl p-2.5 text-[11px] text-rose-200">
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
                    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 border border-white/10 text-[10px] font-medium text-cyan-200 cursor-pointer disabled:opacity-40"
                  >
                    {isGeminiLoading ? 'Thinking...' : 'AI Axis Plan'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 border border-white/10 text-[10px] font-medium text-slate-200 cursor-pointer"
                  >
                    Verify IS/OOS
                  </button>
                  <button
                    type="button"
                    onClick={() => setAssistantTab('plan')}
                    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 border border-white/10 text-[10px] font-medium text-slate-200 cursor-pointer"
                  >
                    Edit Plan
                  </button>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAssistantCommand();
                  }}
                  className="flex items-center gap-1.5 bg-[#061220] border border-white/15 rounded-xl px-2.5 py-1.5"
                >
                  <input
                    type="text"
                    value={assistantInput}
                    onChange={(e) => setAssistantInput(e.target.value)}
                    placeholder="Command (/loop, /plan, /oos, /reset)..."
                    aria-label="AI Assistant command input"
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
            /* PLAN TAB — Full Manual Config + Automated Sweep Parameter Axes */
            <div className="space-y-3.5 text-xs max-h-[680px] overflow-y-auto pr-1">
              {/* Manual vs Automated Sweep Switch */}
              <div className="grid grid-cols-2 gap-1 p-1 bg-[#061220] border border-white/10 rounded-xl">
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
                  Automated Loop
                </button>
              </div>

              {/* Execution Settings (Always editable) */}
              <div className="bg-[#071525] border border-white/10 rounded-xl p-3 space-y-2.5">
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]"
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1.5 text-white font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ws-from" className="block text-[10px] text-slate-400 mb-0.5">
                      From Date
                    </label>
                    <input
                      id="ws-from"
                      type="date"
                      value={draftDateFrom}
                      onChange={(e) => setDraftDateFrom(e.target.value)}
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                      className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                    className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1.5 text-white text-[11px]"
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
                <div className="bg-[#071525] border border-white/10 rounded-xl p-3 space-y-2.5">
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
                              className="w-28 bg-[#05101D] border border-white/15 rounded px-2 py-1 text-white font-mono text-[11px]"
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
                              className="w-24 bg-[#05101D] border border-white/15 rounded px-2 py-1 text-right text-white font-mono text-[11px]"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="w-full py-2 rounded-full bg-gradient-to-r from-teal-400 to-cyan-400 text-[#051220] font-semibold cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Run Manual Backtest</span>
                  </button>
                </div>
              ) : (
                /* Automated Sweep Settings & Axis Ranges */
                <div className="bg-[#071525] border border-white/10 rounded-xl p-3 space-y-2.5">
                  <div className="grid grid-cols-1 gap-2">
                    <div>
                      <label htmlFor="ws-alg" className="block text-[10px] text-slate-400 mb-0.5">
                        Search Algorithm
                      </label>
                      <select
                        id="ws-alg"
                        value={optAlgorithm}
                        onChange={(e) => setOptAlgorithm(e.target.value as OptimizationAlgorithm)}
                        className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1.5 text-white text-[11px]"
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
                        className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1.5 text-white text-[11px]"
                      >
                        {OPTIMIZATION_CRITERION_OPTIONS.map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label htmlFor="ws-budget" className="block text-[10px] text-slate-400 mb-0.5">
                        Pass Budget
                      </label>
                      <select
                        id="ws-budget"
                        value={maxPasses}
                        onChange={(e) => setMaxPasses(Number(e.target.value) || 500)}
                        className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                      >
                        {PASS_BUDGET_PRESETS.map((n) => (
                          <option key={n} value={n}>
                            {n.toLocaleString()}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="ws-min-p" className="block text-[10px] text-slate-400 mb-0.5">
                        Min Profit ($)
                      </label>
                      <input
                        id="ws-min-p"
                        type="number"
                        value={minNetProfit}
                        onChange={(e) => setMinNetProfit(Number(e.target.value) || 0)}
                        className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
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
                        className="w-full bg-[#05101D] border border-white/15 rounded-lg px-2 py-1 text-white font-mono text-[11px]"
                      />
                    </div>
                  </div>

                  {/* Scale Mode & Axis Toggle */}
                  <div className="flex items-center justify-between pt-1 border-t border-white/10">
                    <div className="flex items-center gap-1">
                      {(['quick', 'standard', 'deep'] as GenericScaleMode[]).map((m) => (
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
                        className="bg-[#05101D] border border-white/10 rounded-lg p-2 space-y-1.5"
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
                                className="w-full bg-black/40 border border-white/10 rounded px-1.5 py-1 text-slate-200"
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
                                        ? { ...item, step: Number(e.target.value) || 1 }
                                        : item
                                    )
                                  )
                                }
                                className="w-full bg-black/40 border border-white/10 rounded px-1.5 py-1 text-slate-200"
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
                                className="w-full bg-black/40 border border-white/10 rounded px-1.5 py-1 text-slate-200"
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
            className="card-midnight rounded-2xl p-4 space-y-3 border border-cyan-400/20"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2 min-w-0">
                <TrendingUp className="w-4 h-4 text-cyan-400 shrink-0" />
                <h2 className="text-sm font-bold text-white truncate">
                  {draftSymbol} · {draftTimeframe} Main Chart
                </h2>
                {selectedRun && (
                  <span className="px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/40 text-cyan-200 font-mono text-[10px]">
                    Pass #{selectedRun.passNumber}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 p-0.5 bg-[#061220] border border-white/10 rounded-full text-[11px]">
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
              <div className="rounded-xl px-3.5 py-2 bg-amber-500/10 border border-amber-400/35 text-amber-200 text-xs flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Configuration modified ({currentFingerprint}). Displayed chart is stale.</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRunManualBacktest()}
                  className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-semibold cursor-pointer shrink-0"
                >
                  <RefreshCw className="w-3 h-3" />
                  Recalculate
                </button>
              </div>
            )}

            {/* Quick Date Window & Sample Split Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-1">
                {CHART_RANGE_PRESETS.map((r) => (
                  <button
                    key={r.label}
                    type="button"
                    onClick={() => applyQuickDateRange(r.days)}
                    className="px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/10 border border-white/10 font-mono text-slate-300 cursor-pointer"
                  >
                    {r.label}
                  </button>
                ))}
              </div>

              {outOfSampleResult && (
                <div className="flex items-center gap-1 p-0.5 bg-[#061220] border border-white/10 rounded-full text-[10px]">
                  <button
                    type="button"
                    onClick={() => setSampleFocus('in_sample')}
                    className={`px-2.5 py-0.5 rounded-full font-semibold cursor-pointer ${
                      sampleFocus === 'in_sample'
                        ? 'bg-cyan-400/20 text-cyan-200'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Full + IS ({sampleSplitPct}%)
                  </button>
                  <button
                    type="button"
                    onClick={() => setSampleFocus('out_of_sample')}
                    className={`px-2.5 py-0.5 rounded-full font-semibold cursor-pointer ${
                      sampleFocus === 'out_of_sample'
                        ? 'bg-emerald-400/20 text-emerald-200'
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
                  <div className="bg-[#05101D] border border-white/10 rounded-xl p-2 overflow-hidden">
                    <D3EquityChart
                      points={displayedResult.equityCurve}
                      trades={displayedResult.trades}
                      initialCapital={displayedResult.config.initialCapital}
                      pipSize={activeDataset.pipSize}
                      height={300}
                      theme="dark"
                    />
                  </div>

                  {/* 5-KPI Performance Strip (Matches Screenshot 2) */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs font-mono tabular-nums">
                    <div className="bg-[#071525] border border-white/10 rounded-xl p-2.5">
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
                    <div className="bg-[#071525] border border-white/10 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Trades</div>
                      <div className="text-sm font-bold text-white mt-0.5">
                        {displayedResult.analytics.totalTrades}
                      </div>
                    </div>
                    <div className="bg-[#071525] border border-white/10 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Win Rate</div>
                      <div className="text-sm font-bold text-cyan-300 mt-0.5">
                        {displayedResult.analytics.winRate.toFixed(2)}%
                      </div>
                    </div>
                    <div className="bg-[#071525] border border-white/10 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Max Drawdown</div>
                      <div className="text-sm font-bold text-rose-400 mt-0.5 whitespace-nowrap">
                        -${displayedResult.analytics.maxDrawdown.toFixed(0)}{' '}
                        <span className="text-[11px] font-normal text-rose-300/80">
                          ({displayedResult.analytics.maxDrawdownPct.toFixed(1)}%)
                        </span>
                      </div>
                    </div>
                    <div className="bg-[#071525] border border-white/10 rounded-xl p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Profit Factor</div>
                      <div className="text-sm font-bold text-white mt-0.5">
                        {displayedResult.analytics.profitFactor.toFixed(2)}
                      </div>
                    </div>
                  </div>

                  {/* Net Daily P&L & Weekday Performance Charts */}
                  <DailyWeekdayCharts
                    dailyPnl={dailyPnlSeries}
                    weekdayPerf={weekdayPerfSeries}
                  />
                </div>
              ) : chartTab === 'candlestick' ? (
                <div className="h-[420px] bg-[#0B0F17] border border-white/10 rounded-xl overflow-hidden flex flex-col">
                  <CandlestickChart
                    bars={displayedResult.bars}
                    indicators={displayedResult.indicators}
                    trades={displayedResult.trades}
                    selectedTradeId={selectedTradeId}
                    replayIndex={null}
                    focusBarIndex={focusBarIndex}
                    symbol={draftSymbol}
                    pipSize={activeDataset.pipSize}
                    onSelectTrade={(tr) => {
                      setSelectedTradeId(tr.id);
                      setFocusBarIndex(tr.entryBarIndex);
                    }}
                  />
                </div>
              ) : (
                <div className="bg-[#0B0F17] border border-white/10 rounded-xl p-2 overflow-hidden">
                  <EquityChart
                    points={displayedResult.equityCurve}
                    initialCapital={displayedResult.config.initialCapital}
                    height={360}
                  />
                </div>
              )
            ) : (
              <div className="h-80 bg-[#05101D] border border-white/10 rounded-xl flex flex-col items-center justify-center p-6 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center text-cyan-300">
                  <TrendingUp className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md">
                  <h3 className="text-sm font-bold text-white">Ready to Execute {strategy.name}</h3>
                  <p className="text-xs text-slate-400">
                    Run a manual backtest or launch the automated optimisation loop to inspect Equity, Daily P&amp;L, Weekday Performance, and Candlestick Trade Entries on {draftSymbol}.
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-white/10 hover:bg-white/15 border border-white/20 text-white cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current text-cyan-300" />
                    Run Single Backtest
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStartAutomatedLoop()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold bg-gradient-to-r from-teal-400 to-cyan-400 text-[#051220] cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Start Automated Loop
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* SECTION D — BACKTEST RESULTS & OPTIMISATION PASSES */}
          <section
            aria-label="Section D — Backtest Results"
            className="card-midnight rounded-2xl p-4 space-y-3 border border-cyan-400/20"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div className="flex items-center gap-1 p-0.5 bg-[#061220] border border-white/10 rounded-full text-[11px]">
                <button
                  type="button"
                  onClick={() => setResultsTab('passes')}
                  className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                    resultsTab === 'passes'
                      ? 'bg-cyan-400 text-[#051220]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Strategies ({visibleRuns.length})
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
                      {resultsViewMode === 'top10' ? 'Top 10' : 'All (200)'}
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
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/15 text-cyan-200 border border-white/15 cursor-pointer"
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
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-left text-[11px] font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-white/10 text-slate-400 bg-black/25">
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
                            className={`transition-colors hover:bg-white/[0.04] ${
                              isSelected ? 'bg-cyan-500/15' : ''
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
              ) : (
                <div className="p-6 text-center text-xs text-slate-400">
                  No optimisation passes recorded yet. Click <strong>Run Loop Passes</strong> above to evaluate parameter combinations.
                </div>
              )
            ) : resultsTab === 'trades' ? (
              displayedResult && displayedResult.trades.length > 0 ? (
                <div className="overflow-x-auto max-h-80">
                  <table className="w-full text-left text-[11px] font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-white/10 text-slate-400 bg-black/25">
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
                      {displayedResult.trades.slice(0, 200).map((t, i) => (
                        <tr
                          key={t.id}
                          className={`hover:bg-white/[0.04] ${
                            selectedTradeId === t.id ? 'bg-cyan-500/15' : ''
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
                  No executed trades to inspect. Run a backtest or select an optimisation pass first.
                </div>
              )
            ) : displayedResult && displayedResult.trades.length >= 2 ? (
              <div className="bg-white text-slate-900 rounded-xl p-3">
                <MonteCarloPanel
                  trades={displayedResult.trades}
                  initialCapital={displayedResult.config.initialCapital}
                  tradeRegimes={mcTradeRegimes}
                  neighboringRunProfits={neighboringRunProfits}
                  title={`Monte Carlo Robustness — ${draftSymbol} ${selectedRun ? `(Pass #${selectedRun.passNumber})` : ''}`}
                />
              </div>
            ) : (
              <div className="p-6 text-center text-xs text-slate-400">
                Execute a backtest with at least 2 closed trades to run Monte Carlo simulations.
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN: SECTION C — SYMBOLS WATCHLIST */}
        <section
          aria-label="Section C — Symbols Watchlist"
          className="card-midnight rounded-2xl p-4 space-y-3 border border-cyan-400/20 min-w-0"
        >
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="flex items-center gap-1.5">
              <Database className="w-4 h-4 text-cyan-400" />
              <h2 className="text-xs font-bold text-white uppercase tracking-wider">
                Watchlist
              </h2>
            </div>
            <span className="font-mono text-[11px] text-cyan-300">{datasets.length} Feeds</span>
          </div>

          {/* Search Input */}
          <div className="flex items-center gap-2 bg-[#061220] border border-white/15 rounded-xl px-2.5 py-1.5">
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
                    ? 'bg-cyan-400/20 border-cyan-400/50 text-cyan-200'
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
                    const isPositive = spark.changePct >= 0;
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
                            ? 'bg-cyan-500/15 border-cyan-400/60 shadow-[0_0_12px_rgba(20,226,216,0.14)]'
                            : 'bg-white/[0.02] border-white/10 hover:bg-white/[0.05] hover:border-white/20'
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
