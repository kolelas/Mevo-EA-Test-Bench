import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  CheckSquare,
  Download,
  Play,
  RotateCcw,
  Sparkles,
  Square,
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
  OptimisationAxis,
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
import {
  filterTicksByDateWindow,
  validateDateWindow,
} from '../engine/archiveManagement';
import {
  MODELLING_OPTIONS,
  modellingToSimulationMode,
  OPTIMIZATION_ALGORITHM_OPTIONS,
  OPTIMIZATION_CRITERION_OPTIONS,
  resolveModellingMode,
} from '../engine/mt5Bridge';
import {
  axesConfigToOptimisationAxes,
  buildAxisValuesFromConfig,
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
} from '../engine/reportExports';
import { MonteCarloPanel } from './MonteCarloPanel';

interface OptimisationViewProps {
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
      simulationMode: SimulationMode;
      modellingMode?: ModellingMode;
    }
  ) => void;
}

const PASS_BUDGET_PRESETS = [1000, 2000, 5000, 10000];

export const OptimisationView: React.FC<OptimisationViewProps> = ({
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
  const [optSymbol, setOptSymbol] = useState<string>(config.symbol);
  const [optTimeframe, setOptTimeframe] = useState<Timeframe>(config.timeframe);
  const [optDateFrom, setOptDateFrom] = useState<string>(config.dateFrom);
  const [optDateTo, setOptDateTo] = useState<string>(config.dateTo);
  const [optModelling, setOptModelling] = useState<ModellingMode>(resolveModellingMode(config));

  const [optAlgorithm, setOptAlgorithm] = useState<OptimizationAlgorithm>('genetic');
  const [optCriterion, setOptCriterion] = useState<OptimizationCriterion>('profit_to_drawdown_max');

  const [scaleMode, setScaleMode] = useState<GenericScaleMode>('deep');
  const [minNetProfit, setMinNetProfit] = useState<number>(1);
  const [minWinningTrades, setMinWinningTrades] = useState<number>(1);
  const [maxCombinations, setMaxCombinations] = useState<number>(2000);

  const [genericAxes, setGenericAxes] = useState<GenericAxisConfig[]>(() =>
    buildGenericAxesConfig(strategy, 'deep')
  );

  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [progress, setProgress] = useState<{
    executed: number;
    totalPlanned: number;
    profitableCount: number;
    bestNetProfit: number;
    bestScore: number;
    generation?: number;
  } | null>(null);
  const [summary, setSummary] = useState<OptimisationSearchSummary | null>(savedSummary);
  const [resultsViewMode, setResultsViewMode] = useState<'top10' | 'all'>('top10');
  const [filterProfitableOnly, setFilterProfitableOnly] = useState<boolean>(false);
  const [appliedId, setAppliedId] = useState<string | null>(null);
  const [geminiPlan, setGeminiPlan] = useState<GeminiCombinationPlan | null>(null);
  const [isGeminiLoading, setIsGeminiLoading] = useState<boolean>(false);
  const [geminiError, setGeminiError] = useState<string | null>(null);
  const [optError, setOptError] = useState<string | null>(null);
  const [mcTargetRun, setMcTargetRun] = useState<OptimisationRun | null>(null);
  const [mcTargetResult, setMcTargetResult] = useState<BacktestResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastHandledTriggerRef = useRef<number>(0);

  useEffect(() => {
    setOptSymbol(config.symbol);
    setOptTimeframe(config.timeframe);
    setOptDateFrom(config.dateFrom);
    setOptDateTo(config.dateTo);
    setOptModelling(resolveModellingMode(config));
  }, [config.symbol, config.timeframe, config.dateFrom, config.dateTo, config.modellingMode, config.simulationMode]);

  const paramSchemaSignature = useMemo(
    () => strategy.params.map((p) => `${p.key}:${p.type}`).join('|'),
    [strategy.params]
  );

  useEffect(() => {
    if (!isSearching) {
      setSummary(savedSummary ?? null);
    }
  }, [savedSummary, isSearching]);

  useEffect(() => {
    abortRef.current?.abort();
    setSummary(savedSummary ?? null);
    setProgress(null);
    setAppliedId(null);
    setGeminiPlan(null);
    setGeminiError(null);
    setMcTargetRun(null);
    setMcTargetResult(null);
    setGenericAxes(buildGenericAxesConfig(strategy, scaleMode));
  }, [strategy.id, paramSchemaSignature]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeAxes: OptimisationAxis[] = useMemo(
    () => axesConfigToOptimisationAxes(genericAxes),
    [genericAxes]
  );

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

  const cleanBaseParams = useMemo(
    () => sanitizeParamsToStrategy(strategy, config.params),
    [strategy, config.params]
  );

  const plannedCombinations = useMemo(() => {
    if (optAlgorithm === 'disabled' || activeAxes.length === 0) return 1;
    if (optAlgorithm === 'genetic') return Math.min(maxCombinations, totalGridSpace);
    if (optAlgorithm === 'monte_carlo' || optAlgorithm === 'gemini_ai') {
      return generateMonteCarloCombinations(
        activeAxes,
        cleanBaseParams,
        maxCombinations,
        optAlgorithm === 'gemini_ai' ? 88421 : 777123,
        geminiPlan?.priorityCombinations.map((p) => p.params)
      ).length;
    }
    return generateParameterCombinations(activeAxes, cleanBaseParams, maxCombinations).length;
  }, [activeAxes, cleanBaseParams, maxCombinations, optAlgorithm, totalGridSpace, geminiPlan]);

  const handleApplyGenericScale = (nextScale: GenericScaleMode, nextBudget?: number) => {
    setScaleMode(nextScale);
    setGenericAxes(buildGenericAxesConfig(strategy, nextScale));
    if (nextBudget !== undefined) setMaxCombinations(nextBudget);
  };

  const handleSelectAllInputs = () => {
    setGenericAxes((prev) => setAllTunableAxesEnabled(prev, true));
  };

  const handleClearAllInputs = () => {
    setGenericAxes((prev) => setAllTunableAxesEnabled(prev, false));
  };

  const updateAxisField = (key: string, patch: Partial<GenericAxisConfig>) => {
    setGenericAxes((prev) =>
      prev.map((ax) => (ax.key === key ? { ...ax, ...patch } : ax))
    );
  };

  const evaluateRunForMonteCarlo = (
    run: OptimisationRun,
    dsOverride?: DatasetInfo,
    ticksOverride?: TickRecord[]
  ) => {
    const ds = dsOverride || datasets.find((d) => d.symbol === optSymbol) || datasets[0];
    const rawTicks = ticksOverride || customTicksMap[ds.symbol];
    const filteredTicks =
      rawTicks && rawTicks.length > 0
        ? filterTicksByDateWindow(rawTicks, optDateFrom, optDateTo)
        : [];
    const ticks =
      filteredTicks.length > 0
        ? filteredTicks
        : ds.isSynthetic
          ? generateHistoricalTicks(ds, optDateFrom, optDateTo)
          : [];
    if (ticks.length === 0) {
      setOptError(
        `No real ticks available for ${ds.symbol} (${ds.provider}) inside ${optDateFrom} → ${optDateTo} to run Monte Carlo validation.`
      );
      return;
    }
    const optSimMode = modellingToSimulationMode(optModelling);
    const res = runBacktest(strategy, ds, ticks, {
      ...config,
      symbol: optSymbol,
      timeframe: optTimeframe,
      dateFrom: optDateFrom,
      dateTo: optDateTo,
      provider: ds.provider,
      modellingMode: optModelling,
      simulationMode: optSimMode,
      params: sanitizeParamsToStrategy(strategy, run.params),
    });
    setMcTargetRun(run);
    setMcTargetResult(res);
  };

  const requestGeminiPlan = async (
    includeFeedback = false
  ): Promise<{ plan: GeminiCombinationPlan; nextAxes: GenericAxisConfig[] } | null> => {
    if (isGeminiLoading) return null;
    setIsGeminiLoading(true);
    setGeminiError(null);
    try {
      const feedback =
        includeFeedback && summary?.top10ByProfitToDrawdown?.length
          ? summary.top10ByProfitToDrawdown.slice(0, 5).map((r, idx) => ({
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
          symbol: optSymbol,
          timeframe: optTimeframe,
          dateFrom: optDateFrom,
          dateTo: optDateTo,
          criterion: optCriterion,
          budget: maxCombinations,
          params: strategy.params,
          codeExcerpt: strategy.code.slice(0, 3500),
          topRunsFeedback: feedback,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setGeminiError(data?.error || `Gemini AI returned status ${resp.status}.`);
        return null;
      }
      const plan = data as GeminiCombinationPlan;
      const nextAxes = applyGeminiDirectivesToAxes(genericAxes, plan.axisDirectives || []);
      setGeminiPlan(plan);
      setGenericAxes(nextAxes);
      setOptAlgorithm('gemini_ai');
      return { plan, nextAxes };
    } catch (err) {
      setGeminiError(
        err instanceof Error ? err.message : 'Unable to reach Gemini AI endpoint.'
      );
      return null;
    } finally {
      setIsGeminiLoading(false);
    }
  };

  const handleStartSearch = async (overridePlan?: {
    plan: GeminiCombinationPlan;
    nextAxes: GenericAxisConfig[];
    algorithm?: OptimizationAlgorithm;
  }) => {
    if (isSearching) return;
    setOptError(null);

    if (!strategy.compiledValid) {
      setOptError(
        `Strategy "${strategy.name}" has unresolved compilation errors. Fix and save it in Strategy Lab before running optimisation.`
      );
      return;
    }

    const dateCheck = validateDateWindow(optDateFrom, optDateTo);
    if (!dateCheck.valid) {
      setOptError(dateCheck.error || 'Invalid optimisation date window.');
      return;
    }

    let activeAlgorithm = overridePlan?.algorithm ?? optAlgorithm;
    let workingAxes = overridePlan?.nextAxes ?? genericAxes;
    let workingPlan = overridePlan?.plan ?? geminiPlan;

    // If user chose Gemini AI Director and no plan is loaded yet, let Gemini design combinations first
    if (activeAlgorithm === 'gemini_ai' && !workingPlan) {
      const generated = await requestGeminiPlan(false);
      if (!generated) return;
      workingPlan = generated.plan;
      workingAxes = generated.nextAxes;
      activeAlgorithm = 'gemini_ai';
    }

    for (const ax of workingAxes) {
      if (ax.enabled && (ax.type === 'int' || ax.type === 'float')) {
        if (!Number.isFinite(ax.step) || ax.step <= 0) {
          setOptError(`Parameter "${ax.label}" must have a positive step > 0.`);
          return;
        }
        if (!Number.isFinite(ax.start) || !Number.isFinite(ax.end) || ax.end < ax.start) {
          setOptError(`Parameter "${ax.label}" range End (${ax.end}) must be >= Start (${ax.start}).`);
          return;
        }
      }
    }

    const optAxesForSearch = axesConfigToOptimisationAxes(workingAxes);
    if (activeAlgorithm !== 'disabled' && optAxesForSearch.length === 0) {
      setOptError('Enable at least one parameter axis with valid range values before running optimisation.');
      return;
    }

    const ds = datasets.find((d) => d.symbol === optSymbol) || datasets[0];
    const rawLocal = customTicksMap[ds.symbol];
    let ticks =
      rawLocal && rawLocal.length > 0
        ? filterTicksByDateWindow(rawLocal, optDateFrom, optDateTo)
        : [];
    if (onEnsureTicksForRange && (!rawLocal || ticks.length === 0)) {
      const hydrated = await onEnsureTicksForRange(ds.symbol, optDateFrom, optDateTo).catch(
        (err) => {
          setOptError(
            `Unable to hydrate ticks for ${ds.symbol}: ${err instanceof Error ? err.message : 'fetch error'}`
          );
          return [] as TickRecord[];
        }
      );
      if (hydrated.length > 0) ticks = hydrated;
    }
    if (ticks.length === 0) {
      if (ds.isSynthetic) {
        ticks = generateHistoricalTicks(ds, optDateFrom, optDateTo);
      } else {
        setOptError(
          `No real or uploaded ticks found for ${ds.symbol} (${ds.provider}) inside ${optDateFrom} → ${optDateTo}. Adjust the date range or upload CSV ticks in Market Data.`
        );
        return;
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsSearching(true);
    setSummary(null);
    setAppliedId(null);
    setMcTargetRun(null);
    setMcTargetResult(null);
    setProgress({
      executed: 0,
      totalPlanned: plannedCombinations,
      profitableCount: 0,
      bestNetProfit: -Infinity,
      bestScore: -Infinity,
      generation: activeAlgorithm === 'genetic' ? 1 : undefined,
    });

    const optSimMode = modellingToSimulationMode(optModelling);
    onUpdateConfig({
      symbol: optSymbol,
      timeframe: optTimeframe,
      dateFrom: optDateFrom,
      dateTo: optDateTo,
      provider: ds.provider,
      modellingMode: optModelling,
      simulationMode: optSimMode,
      params: cleanBaseParams,
    });

    const result = await runOptimisationSearchAsync(
      strategy,
      ds,
      ticks,
      {
        ...config,
        symbol: optSymbol,
        timeframe: optTimeframe,
        dateFrom: optDateFrom,
        dateTo: optDateTo,
        provider: ds.provider,
        modellingMode: optModelling,
        simulationMode: optSimMode,
        params: cleanBaseParams,
      },
      {
        axes: optAxesForSearch,
        algorithm: activeAlgorithm,
        criterion: optCriterion,
        stopOnProfitable: false,
        minNetProfit,
        minWinningTrades,
        maxCombinations,
        priorityCombinations:
          activeAlgorithm === 'gemini_ai' && workingPlan
            ? workingPlan.priorityCombinations.map((p) => p.params)
            : undefined,
      },
      (p) => setProgress(p),
      controller.signal
    );

    setSummary(result);
    onOptimisationComplete?.(result);
    setResultsViewMode('top10');
    setIsSearching(false);
    abortRef.current = null;

    if (result.top10ByProfitToDrawdown.length > 0) {
      evaluateRunForMonteCarlo(result.top10ByProfitToDrawdown[0], ds, ticks);
    }
  };

  useEffect(() => {
    if (autoRunTrigger > 0 && autoRunTrigger !== lastHandledTriggerRef.current && !isSearching) {
      lastHandledTriggerRef.current = autoRunTrigger;
      void handleStartSearch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunTrigger, isSearching]);

  const handleCancelSearch = () => {
    abortRef.current?.abort();
  };

  const visibleRuns: OptimisationRun[] = useMemo(() => {
    if (!summary) return [];
    if (resultsViewMode === 'top10') {
      const baseTop = filterProfitableOnly
        ? summary.top10ByProfitToDrawdown.filter(
            (r) => r.netProfit > 0 && r.winningTrades >= minWinningTrades
          )
        : summary.top10ByProfitToDrawdown;
      return baseTop.slice(0, 10);
    }
    const list = filterProfitableOnly
      ? summary.runs.filter((r) => r.netProfit > 0 && r.winningTrades >= minWinningTrades)
      : summary.runs;
    return list.slice(0, 200);
  }, [summary, resultsViewMode, filterProfitableOnly, minWinningTrades]);

  const sweptParamColumns = useMemo(
    () => activeAxes.filter((a) => a.values.length > 1).slice(0, 10),
    [activeAxes]
  );

  const mcTradeRegimes = useMemo(() => {
    if (!mcTargetResult || mcTargetResult.bars.length === 0 || mcTargetResult.trades.length === 0) {
      return undefined;
    }
    const { barRegimes } = classifyBarRegimes(mcTargetResult.bars);
    return mcTargetResult.trades.map(
      (t) => barRegimes[Math.max(0, Math.min(barRegimes.length - 1, t.entryBarIndex))] || 'ranging_low_vol'
    );
  }, [mcTargetResult]);

  const neighboringRunProfits = useMemo(
    () => (summary ? summary.runs.slice(0, 15).map((r) => r.netProfit) : undefined),
    [summary]
  );

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Dark Spotlight Hero Banner (Panel 2 Hybrid Accent) */}
      <section className="card-spotlight-navy rounded-2xl p-5 text-white flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-[11px] font-mono uppercase tracking-wider text-cyan-300">
            Generic EA Multi-Pass Sweep · {strategy.engine === 'pine' ? 'Pine Script' : 'MQL5 EA'}
          </div>
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-white">
            {strategy.name} — Optimisation Lab
          </h2>
          <p className="text-xs text-slate-300 max-w-2xl">
            Tests 1,000s of parameter combinations strictly from the {strategy.params.length} inputs declared inside {strategy.name}. Ranked Top 10 by Profit-to-Drawdown ratio.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 shrink-0">
          <div className="text-xs font-mono tabular-nums text-right">
            <div className="text-slate-200">
              Planned: <strong className="text-cyan-300">{plannedCombinations.toLocaleString()}</strong> passes
            </div>
            <div className="text-[11px] text-slate-400">
              Enabled: {enabledCount}/{tunableCount} inputs · Space: {totalGridSpace.toLocaleString()}
            </div>
          </div>
          {isSearching ? (
            <button
              type="button"
              onClick={handleCancelSearch}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>Stop Search</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartSearch()}
              disabled={isGeminiLoading}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full whitespace-nowrap shrink-0 cursor-pointer shadow-[0_6px_18px_rgba(20,226,216,0.3)] disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Run {plannedCombinations.toLocaleString()} Tests</span>
            </button>
          )}
        </div>
      </section>

      {/* White Bento Cards: Test Period & Match Criteria */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="card-white-bento rounded-2xl p-5 space-y-3.5">
          <h3 className="text-sm font-bold text-slate-900">User-Defined Test Period &amp; Modelling</h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div>
              <label htmlFor="opt-symbol" className="block text-slate-600 font-medium mb-1">
                Symbol
              </label>
              <select
                id="opt-symbol"
                value={optSymbol}
                onChange={(e) => setOptSymbol(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono"
              >
                {datasets.map((d) => (
                  <option key={d.symbol} value={d.symbol}>
                    {d.symbol}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="opt-tf" className="block text-slate-600 font-medium mb-1">
                Timeframe
              </label>
              <select
                id="opt-tf"
                value={optTimeframe}
                onChange={(e) => setOptTimeframe(e.target.value as Timeframe)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono"
              >
                {(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'] as Timeframe[]).map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2">
              <label htmlFor="opt-modelling" className="block text-slate-600 font-medium mb-1">
                Modelling:
              </label>
              <select
                id="opt-modelling"
                value={optModelling}
                onChange={(e) => setOptModelling(e.target.value as ModellingMode)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 text-xs"
              >
                {MODELLING_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <label htmlFor="opt-from" className="block text-slate-600 font-medium mb-1">
                From Date
              </label>
              <input
                id="opt-from"
                type="date"
                value={optDateFrom}
                onChange={(e) => setOptDateFrom(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono text-xs"
              />
            </div>
            <div>
              <label htmlFor="opt-to" className="block text-slate-600 font-medium mb-1">
                To Date
              </label>
              <input
                id="opt-to"
                type="date"
                value={optDateTo}
                onChange={(e) => setOptDateTo(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono text-xs"
              />
            </div>
          </div>
        </div>

        <div className="card-white-bento rounded-2xl p-5 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900">Optimization &amp; Match Criteria</h3>
            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-50 border border-emerald-200 text-emerald-700">
              Full Sweep · Never Stops on First Match
            </span>
          </div>

          <div className="space-y-1 text-xs">
            <span className="block text-slate-600 font-medium">Optimization:</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <select
                id="opt-algorithm"
                aria-label="Optimization algorithm"
                value={optAlgorithm}
                onChange={(e) => setOptAlgorithm(e.target.value as OptimizationAlgorithm)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 text-xs"
              >
                {OPTIMIZATION_ALGORITHM_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                id="opt-criterion"
                aria-label="Optimization criterion"
                value={optCriterion}
                onChange={(e) => setOptCriterion(e.target.value as OptimizationCriterion)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 text-xs"
              >
                {OPTIMIZATION_CRITERION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3 text-xs">
            <div>
              <label htmlFor="opt-min-profit" className="block text-slate-600 font-medium mb-1">
                Min Net Profit ($)
              </label>
              <input
                id="opt-min-profit"
                type="number"
                step={50}
                value={minNetProfit}
                onChange={(e) => setMinNetProfit(Number(e.target.value) || 0)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="opt-min-wins" className="block text-slate-600 font-medium mb-1">
                Min Winning Trades
              </label>
              <input
                id="opt-min-wins"
                type="number"
                min={1}
                value={minWinningTrades}
                onChange={(e) => setMinWinningTrades(Math.max(1, Number(e.target.value) || 1))}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="opt-max-combos" className="block text-slate-600 font-medium mb-1">
                Max Passes (up to 25k)
              </label>
              <input
                id="opt-max-combos"
                type="number"
                min={20}
                max={25000}
                step={250}
                value={maxCombinations}
                onChange={(e) =>
                  setMaxCombinations(Math.max(20, Math.min(25000, Number(e.target.value) || 2000)))
                }
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-slate-900 font-mono tabular-nums"
              />
            </div>
          </div>
        </div>
      </section>

      {/* Gemini AI Combination Director (Free · gemini-4-hydrogen) */}
      <section className="card-white-bento rounded-2xl p-5 space-y-3.5 border border-sky-200/80">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#0F233C] text-cyan-300">
                <Sparkles className="w-3 h-3" />
                <span>Gemini AI Combination Director</span>
              </span>
              <span className="text-[11px] font-mono text-slate-500">
                Model: gemini-4-hydrogen (Free Tier) · Strict Single-EA Input Control
              </span>
            </div>
            <p className="text-xs text-slate-600">
              Let Gemini AI analyze {strategy.name}&apos;s code and {strategy.params.length} inputs to set parameter bounds and high-conviction priority combinations, then expand with Monte Carlo sampling.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void requestGeminiPlan(false)}
              disabled={isGeminiLoading || isSearching}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#0F233C] bg-sky-100 hover:bg-sky-200 border border-sky-300 rounded-full cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5 text-sky-700" />
              <span>
                {isGeminiLoading
                  ? 'Gemini Designing Combos...'
                  : 'Ask Gemini AI to Direct Grid'}
              </span>
            </button>

            <button
              type="button"
              onClick={async () => {
                const res = await requestGeminiPlan(Boolean(summary));
                if (res) {
                  await handleStartSearch({
                    plan: res.plan,
                    nextAxes: res.nextAxes,
                    algorithm: 'gemini_ai',
                  });
                }
              }}
              disabled={isGeminiLoading || isSearching}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full cursor-pointer disabled:opacity-50 whitespace-nowrap shadow-xs"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>
                {summary ? 'Refine Top 10 & Re-Run AI' : 'Gemini Generate & Run'}
              </span>
            </button>
          </div>
        </div>

        {geminiError && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{geminiError}</span>
          </div>
        )}

        {geminiPlan && (
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-900">
                  AI Diagnosis ({geminiPlan.model}):
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                    summary?.algorithm === 'gemini_ai'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {summary?.algorithm === 'gemini_ai'
                    ? 'Deterministically Swept'
                    : 'Research Hypothesis (Untested Until Swept)'}
                </span>
              </div>
              <span className="font-mono text-[11px] text-sky-700 font-semibold">
                {geminiPlan.priorityCombinations.length} priority sets queued ·{' '}
                {geminiPlan.axisDirectives.filter((d) => d.enabled).length} AI-selected inputs
              </span>
            </div>
            <p className="text-slate-700 leading-relaxed">{geminiPlan.strategyDiagnosis}</p>
            <p className="text-slate-600 leading-relaxed">{geminiPlan.rationale}</p>
          </div>
        )}
      </section>

      {/* White Bento Card: EA Input Combination Matrix with ONE-CLICK SELECT ALL */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              EA Input Combination Grid ({strategy.params.length} Inputs from {strategy.name})
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Select all tunable inputs at once or pick individual parameters. Enabled:{' '}
              <strong className="font-mono tabular-nums text-sky-700">
                {enabledCount} / {tunableCount}
              </strong>{' '}
              tunable inputs.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {/* One-Click Select All / Clear All / Trading Only Controls */}
            <button
              type="button"
              onClick={handleSelectAllInputs}
              disabled={tunableCount === 0}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full font-semibold border transition-colors cursor-pointer disabled:opacity-40 ${
                allTunableSelected
                  ? 'bg-sky-600 border-sky-600 text-white shadow-xs'
                  : 'bg-sky-50 border-sky-300 text-sky-800 hover:bg-sky-100'
              }`}
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>Select All ({tunableCount})</span>
            </button>

            <button
              type="button"
              onClick={handleClearAllInputs}
              disabled={enabledCount === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full font-medium bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <XSquare className="w-3.5 h-3.5" />
              <span>Clear All</span>
            </button>

            <button
              type="button"
              onClick={() => handleApplyGenericScale(scaleMode)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full font-medium bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Trading Only</span>
            </button>

            <span className="text-slate-300 hidden sm:inline" aria-hidden="true">
              |
            </span>

            {PASS_BUDGET_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setMaxCombinations(preset);
                  if (!allTunableSelected) {
                    const targetScale: GenericScaleMode =
                      preset >= 5000 ? 'exhaustive' : preset >= 2000 ? 'deep' : 'standard';
                    setScaleMode(targetScale);
                  }
                }}
                className={`px-2.5 py-1.5 rounded-full border font-mono tabular-nums cursor-pointer ${
                  maxCombinations === preset
                    ? 'bg-[#0F233C] border-[#0F233C] text-cyan-300'
                    : 'bg-white border-slate-300 text-slate-700 hover:border-slate-400'
                }`}
              >
                {preset.toLocaleString()} Passes
              </button>
            ))}

            {totalGridSpace <= 25000 && (
              <button
                type="button"
                onClick={() => {
                  setOptAlgorithm('slow_complete');
                  setMaxCombinations(Math.max(20, totalGridSpace));
                }}
                className={`px-2.5 py-1.5 rounded-full border font-mono tabular-nums cursor-pointer ${
                  optAlgorithm === 'slow_complete' && maxCombinations >= totalGridSpace
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:border-slate-400'
                }`}
              >
                Test All ({totalGridSpace.toLocaleString()})
              </button>
            )}
          </div>
        </div>

        {genericAxes.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            This EA declares zero tunable input parameters. Only the default configuration (1 pass) can be executed.
          </div>
        ) : (
          <div className="overflow-auto max-h-[360px]">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-slate-100 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-4 font-semibold">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label="Toggle all tunable EA inputs"
                        checked={allTunableSelected}
                        onChange={(e) =>
                          e.target.checked ? handleSelectAllInputs() : handleClearAllInputs()
                        }
                        className="h-4 w-4 accent-sky-600 cursor-pointer"
                      />
                      <span>Optimize</span>
                    </label>
                  </th>
                  <th className="py-2.5 px-3 font-semibold">EA Input</th>
                  <th className="py-2.5 px-3 font-semibold">Type</th>
                  <th className="py-2.5 px-3 font-semibold text-right">EA Default</th>
                  <th className="py-2.5 px-3 font-semibold">Generic Start / Options</th>
                  <th className="py-2.5 px-3 font-semibold">Step</th>
                  <th className="py-2.5 px-3 font-semibold">End</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Steps</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {genericAxes.map((ax) => {
                  const vals = buildAxisValuesFromConfig(ax);
                  return (
                    <tr key={ax.key} className="hover:bg-sky-50/50">
                      <td className="py-2 px-4">
                        <input
                          type="checkbox"
                          aria-label={`Optimize ${ax.key}`}
                          disabled={ax.type === 'string'}
                          checked={ax.enabled}
                          onChange={(e) => updateAxisField(ax.key, { enabled: e.target.checked })}
                          className="h-4 w-4 accent-sky-600 cursor-pointer disabled:opacity-40"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <div className="font-mono font-medium text-slate-900">{ax.key}</div>
                        <div className="text-[11px] text-slate-500">{ax.label}</div>
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-600">{ax.type}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700">
                        {String(ax.defaultValue)}
                      </td>

                      {ax.type === 'bool' ? (
                        <td className="py-2 px-3" colSpan={3}>
                          <div className={`flex items-center gap-4 ${!ax.enabled ? 'opacity-40' : ''}`}>
                            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
                              <input
                                type="checkbox"
                                disabled={!ax.enabled}
                                checked={ax.includeFalse}
                                onChange={(e) =>
                                  updateAxisField(ax.key, { includeFalse: e.target.checked })
                                }
                                className="accent-sky-600"
                              />
                              <span className="font-mono">false</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
                              <input
                                type="checkbox"
                                disabled={!ax.enabled}
                                checked={ax.includeTrue}
                                onChange={(e) =>
                                  updateAxisField(ax.key, { includeTrue: e.target.checked })
                                }
                                className="accent-sky-600"
                              />
                              <span className="font-mono">true</span>
                            </label>
                          </div>
                        </td>
                      ) : ax.type === 'string' ? (
                        <td className="py-2 px-3 text-slate-400 italic" colSpan={3}>
                          Fixed string input ({String(ax.defaultValue)})
                        </td>
                      ) : (
                        <>
                          <td className="py-2 px-3">
                            <input
                              type="number"
                              aria-label={`${ax.key} start`}
                              disabled={!ax.enabled}
                              step={ax.type === 'float' ? 0.1 : 1}
                              value={ax.start}
                              onChange={(e) =>
                                updateAxisField(ax.key, { start: Number(e.target.value) })
                              }
                              className="w-20 bg-slate-50 border border-slate-300 rounded-md px-2 py-1 font-mono tabular-nums text-slate-900 disabled:opacity-40"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="number"
                              aria-label={`${ax.key} step`}
                              disabled={!ax.enabled}
                              min={ax.type === 'float' ? 0.05 : 1}
                              step={ax.type === 'float' ? 0.1 : 1}
                              value={ax.step}
                              onChange={(e) =>
                                updateAxisField(ax.key, {
                                  step: Math.max(ax.type === 'float' ? 0.05 : 1, Number(e.target.value)),
                                })
                              }
                              className="w-20 bg-slate-50 border border-slate-300 rounded-md px-2 py-1 font-mono tabular-nums text-slate-900 disabled:opacity-40"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="number"
                              aria-label={`${ax.key} end`}
                              disabled={!ax.enabled}
                              step={ax.type === 'float' ? 0.1 : 1}
                              value={ax.end}
                              onChange={(e) =>
                                updateAxisField(ax.key, { end: Number(e.target.value) })
                              }
                              className="w-20 bg-slate-50 border border-slate-300 rounded-md px-2 py-1 font-mono tabular-nums text-slate-900 disabled:opacity-40"
                            />
                          </td>
                        </>
                      )}

                      <td className="py-2 px-4 text-right font-mono tabular-nums font-medium text-slate-800">
                        {ax.enabled ? vals.length : 1}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Dark Spotlight Progress & Summary Banner */}
      {(isSearching || summary) && (
        <section className="card-spotlight-navy rounded-2xl p-4 space-y-2.5 text-white">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-slate-100 font-medium">
              {summary?.foundProfitable ? (
                <CheckCircle2 className="w-4 h-4 text-teal-300 shrink-0" />
              ) : null}
              {isSearching && progress ? (
                <span>
                  {optAlgorithm === 'genetic' && progress.generation
                    ? `Genetic Gen ${progress.generation} · `
                    : ''}
                  Testing all combinations ({progress.executed.toLocaleString()} /{' '}
                  {progress.totalPlanned.toLocaleString()} tried ·{' '}
                  {progress.profitableCount.toLocaleString()} profitable matches so far)...
                </span>
              ) : summary ? (
                <span>
                  Tried{' '}
                  <strong className="text-cyan-300 font-mono tabular-nums">
                    {summary.totalExecuted.toLocaleString()}
                  </strong>{' '}
                  of{' '}
                  <strong className="text-white font-mono tabular-nums">
                    {summary.totalPlanned.toLocaleString()}
                  </strong>{' '}
                  combinations
                  {summary.generationsCompleted
                    ? ` (${summary.generationsCompleted} genetic generations)`
                    : ''}{' '}
                  in {summary.elapsedMs}ms ·{' '}
                  <span className="text-teal-300 font-mono tabular-nums">
                    {summary.profitableCount.toLocaleString()} profitable matches found
                  </span>
                  {' · '}
                  <span className="text-slate-400">
                    {(summary.totalExecuted - summary.profitableCount).toLocaleString()} non-matching
                  </span>
                </span>
              ) : null}
            </div>
            {progress && (
              <div className="font-mono tabular-nums text-xs text-slate-200 flex items-center gap-3">
                <span>
                  Best Score:{' '}
                  <strong className="text-cyan-300">
                    {Number.isFinite(progress.bestScore) ? progress.bestScore.toFixed(2) : '—'}
                  </strong>
                </span>
                <span>
                  Best Net:{' '}
                  <span className={progress.bestNetProfit >= 0 ? 'text-teal-300' : 'text-rose-400'}>
                    {Number.isFinite(progress.bestNetProfit)
                      ? `${progress.bestNetProfit >= 0 ? '+' : ''}$${progress.bestNetProfit.toFixed(2)}`
                      : '—'}
                  </span>
                </span>
              </div>
            )}
          </div>
          {progress && (
            <div className="w-full h-1.5 bg-slate-900/90 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-sky-400 to-teal-300 transition-all duration-150"
                style={{
                  width: `${Math.min(
                    100,
                    Math.round((progress.executed / Math.max(1, progress.totalPlanned)) * 100)
                  )}%`,
                }}
              />
            </div>
          )}
        </section>
      )}

      {/* White Bento Card: Top 10 Ranked Strategy Sets & All Tried Combinations */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              {resultsViewMode === 'top10'
                ? 'Top 10 Strategy Sets — Ranked Best Profit-to-Drawdown Ratio (#1 → #10)'
                : `All Tried Combinations (showing top ${visibleRuns.length} of ${
                    summary ? summary.totalExecuted.toLocaleString() : 0
                  })`}
            </h3>
            {summary && (
              <p className="text-xs text-slate-600 mt-0.5 font-mono tabular-nums">
                Combinations Tried: {summary.totalExecuted.toLocaleString()} /{' '}
                {summary.totalPlanned.toLocaleString()} (Grid Space:{' '}
                {totalGridSpace.toLocaleString()}) · Profitable Matches:{' '}
                <span className="text-emerald-700 font-semibold">
                  {summary.profitableCount.toLocaleString()}
                </span>
                {summary.symbol && (
                  <>
                    {' · '}
                    <span className="text-slate-700">
                      {summary.symbol} {summary.timeframe ?? ''} ({summary.dateFrom ?? optDateFrom} →{' '}
                      {summary.dateTo ?? optDateTo} · {summary.provider ?? 'Dataset'})
                    </span>
                  </>
                )}
                {summary.pboEstimatePct !== null && summary.pboEstimatePct !== undefined && (
                  <>
                    {' · '}PBO Est:{' '}
                    <span
                      className={
                        summary.pboEstimatePct >= 50 ? 'text-amber-700 font-semibold' : 'text-slate-700'
                      }
                    >
                      {summary.pboEstimatePct.toFixed(1)}%
                    </span>
                  </>
                )}
                {summary.top10ByProfitToDrawdown.length > 0 && (
                  <>
                    {' · '}Top 10 P/DD:{' '}
                    <span className="text-sky-700 font-semibold">
                      {summary.top10ByProfitToDrawdown[0].profitToDrawdownRatio.toFixed(2)}x
                    </span>
                    {' → '}
                    <span className="text-slate-700">
                      {summary.top10ByProfitToDrawdown[
                        summary.top10ByProfitToDrawdown.length - 1
                      ].profitToDrawdownRatio.toFixed(2)}
                      x
                    </span>
                  </>
                )}
              </p>
            )}
            {optError && (
              <div
                role="alert"
                className="mt-2 rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-800 flex items-center gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{optError}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-full text-xs">
              <button
                type="button"
                onClick={() => setResultsViewMode('top10')}
                className={`px-3 py-1 rounded-full transition-colors cursor-pointer whitespace-nowrap ${
                  resultsViewMode === 'top10'
                    ? 'bg-[#0F233C] text-cyan-300 font-medium'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Top 10 (Profit/DD)
              </button>
              <button
                type="button"
                onClick={() => setResultsViewMode('all')}
                className={`px-3 py-1 rounded-full transition-colors cursor-pointer whitespace-nowrap ${
                  resultsViewMode === 'all'
                    ? 'bg-[#0F233C] text-cyan-300 font-medium'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                All Tried ({summary ? summary.totalExecuted.toLocaleString() : 0})
              </button>
            </div>

            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={filterProfitableOnly}
                onChange={(e) => setFilterProfitableOnly(e.target.checked)}
                className="accent-sky-600"
              />
              <span>Profitable Only</span>
            </label>

            {summary && visibleRuns.length > 0 && (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const ds =
                      datasets.find((d) => d.symbol === (summary.symbol || optSymbol)) ||
                      datasets[0];
                    const csv = exportOptimisationCsv(
                      summary,
                      visibleRuns,
                      sweptParamColumns.map((c) => c.key),
                      {
                        strategyName: strategy.name,
                        symbol: optSymbol,
                        timeframe: optTimeframe,
                        dateFrom: optDateFrom,
                        dateTo: optDateTo,
                        provider: ds.provider,
                        provenanceType: ds.provenanceType,
                        isSyntheticData: ds.isSynthetic,
                        datasetFingerprint: ds.dataQualityReport?.fingerprint ?? ds.cloudFingerprint,
                      }
                    );
                    const safeName = (summary.strategyName || strategy.name).replace(
                      /[^a-zA-Z0-9_-]+/g,
                      '_'
                    );
                    downloadTextFile(
                      csv,
                      `${safeName}_${summary.symbol || optSymbol}_sweep.csv`,
                      'text/csv;charset=utf-8'
                    );
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-full cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3 h-3" />
                  <span>Sweep CSV</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const json = exportOptimisationJson(summary, visibleRuns);
                    const safeName = (summary.strategyName || strategy.name).replace(
                      /[^a-zA-Z0-9_-]+/g,
                      '_'
                    );
                    downloadTextFile(
                      json,
                      `${safeName}_${summary.symbol || optSymbol}_sweep.json`,
                      'application/json'
                    );
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-full cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3 h-3" />
                  <span>Sweep JSON</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {!summary || visibleRuns.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-600">
              {summary
                ? 'No combinations met the profitability filter on this test period. Widen ranges or adjust dates.'
                : 'Select EA inputs to sweep (or click Select All) and click Run to rank the Top 10 strategy sets by Profit-to-Drawdown ratio.'}
            </p>
            {!isSearching && (
              <button
                type="button"
                onClick={() => void handleStartSearch()}
                className="px-5 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-[#173558] rounded-full cursor-pointer"
              >
                Run {plannedCombinations.toLocaleString()} Passes
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[520px]">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="sticky top-0 z-20 bg-slate-100 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="sticky left-0 z-30 bg-slate-100 py-2.5 px-3 font-semibold border-r border-slate-200 whitespace-nowrap">
                    Rank
                  </th>
                  <th className="py-2.5 px-2.5 font-semibold whitespace-nowrap">Pass</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap text-sky-700">
                    Profit / DD
                  </th>
                  {sweptParamColumns.map((col) => (
                    <th key={col.key} className="py-2.5 px-2.5 font-semibold font-mono whitespace-nowrap">
                      {col.key}
                    </th>
                  ))}
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">Trades</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">Win %</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">PF</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">DSR</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">Max DD</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">Net Profit</th>
                  <th className="sticky right-0 z-30 bg-slate-100 py-2.5 px-3 font-semibold text-right border-l border-slate-200">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                {visibleRuns.map((r, idx) => (
                  <tr key={r.id} className="group hover:bg-sky-50/60">
                    <td className="sticky left-0 z-10 bg-white group-hover:bg-sky-50 py-2 px-3 font-bold text-slate-900 border-r border-slate-200 whitespace-nowrap">
                      #{idx + 1}
                    </td>
                    <td className="py-2 px-2.5 text-slate-500 whitespace-nowrap">
                      #{r.passNumber}
                    </td>
                    <td className="py-2 px-2.5 text-right font-bold text-sky-700 whitespace-nowrap">
                      {r.profitToDrawdownRatio.toFixed(2)}x
                    </td>
                    {sweptParamColumns.map((col) => (
                      <td key={col.key} className="py-2 px-2.5 text-slate-800 whitespace-nowrap">
                        {String(r.params[col.key] ?? '')}
                      </td>
                    ))}
                    <td className="py-2 px-2.5 text-right text-slate-700 whitespace-nowrap">{r.totalTrades}</td>
                    <td className="py-2 px-2.5 text-right text-slate-700 whitespace-nowrap">{r.winRate.toFixed(1)}%</td>
                    <td className="py-2 px-2.5 text-right text-slate-700 whitespace-nowrap">{r.profitFactor.toFixed(2)}</td>
                    <td className="py-2 px-2.5 text-right whitespace-nowrap">
                      <span className={r.isOverfitWarning ? 'text-amber-700 font-semibold' : 'text-slate-700'}>
                        {r.deflatedSharpeRatio !== undefined
                          ? `${(r.deflatedSharpeRatio * 100).toFixed(0)}%`
                          : '—'}
                      </span>
                    </td>
                    <td className="py-2 px-2.5 text-right text-rose-600 whitespace-nowrap">
                      -${r.maxDrawdown.toFixed(2)} ({r.maxDrawdownPct.toFixed(2)}%)
                    </td>
                    <td
                      className={`py-2 px-2.5 text-right font-bold whitespace-nowrap ${
                        r.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                      }`}
                    >
                      {r.netProfit >= 0 ? '+' : '-'}${Math.abs(r.netProfit).toFixed(2)}
                    </td>
                    <td className="sticky right-0 z-10 bg-white group-hover:bg-sky-50 py-2 px-3 text-right font-sans border-l border-slate-200 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const ds = datasets.find((d) => d.symbol === optSymbol) || datasets[0];
                            const setText = generateMt5SetFile(
                              strategy,
                              {
                                ...config,
                                symbol: optSymbol,
                                timeframe: optTimeframe,
                                dateFrom: optDateFrom,
                                dateTo: optDateTo,
                                provider: ds.provider,
                                modellingMode: optModelling,
                                simulationMode: modellingToSimulationMode(optModelling),
                                params: r.params,
                              },
                              null,
                              r.params
                            );
                            const safeName = strategy.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
                            downloadTextFile(
                              setText,
                              `${safeName}_${optSymbol}_pass${r.passNumber}.set`,
                              'text/plain'
                            );
                          }}
                          aria-label={`Export pass ${r.passNumber} .set file`}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          <span>.set</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => evaluateRunForMonteCarlo(r)}
                          aria-label={`Run Monte Carlo on pass ${r.passNumber}`}
                          className={`inline-flex items-center gap-1 px-2 py-1 text-xs font-medium border rounded-md cursor-pointer ${
                            mcTargetRun?.id === r.id
                              ? 'bg-sky-600 border-sky-600 text-white'
                              : 'bg-sky-50 border-sky-200 text-sky-700 hover:bg-sky-100'
                          }`}
                        >
                          <Activity className="w-3 h-3" />
                          <span>MC</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onApplyParamsToWorkspace(r.params, {
                              symbol: optSymbol,
                              timeframe: optTimeframe,
                              dateFrom: optDateFrom,
                              dateTo: optDateTo,
                              modellingMode: optModelling,
                              simulationMode: modellingToSimulationMode(optModelling),
                            });
                            setAppliedId(r.id);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-md cursor-pointer whitespace-nowrap"
                        >
                          {appliedId === r.id ? <Check className="w-3 h-3" /> : null}
                          <span>{appliedId === r.id ? 'Applied' : 'Load to Tester'}</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Monte Carlo Simulation Panel on Selected / #1 Strategy Set */}
      {mcTargetRun && mcTargetResult && (
        <MonteCarloPanel
          trades={mcTargetResult.trades}
          initialCapital={config.initialCapital}
          tradeRegimes={mcTradeRegimes}
          neighboringRunProfits={neighboringRunProfits}
          title={`Monte Carlo Validation — Pass #${mcTargetRun.passNumber} (${optSymbol} ${optTimeframe})`}
          subtitle={`Simulating ${mcTargetResult.trades.length} realized trades from Pass #${mcTargetRun.passNumber} (Profit/DD ${mcTargetRun.profitToDrawdownRatio.toFixed(2)}x) across randomized equity paths.`}
        />
      )}
    </div>
  );
};
