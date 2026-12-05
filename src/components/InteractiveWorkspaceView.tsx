import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Download,
  Filter,
  Layers,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  TrendingUp,
} from 'lucide-react';
import {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  OptimisationRun,
  OptimisationSearchSummary,
  StrategyDefinition,
  StrategyParamValue,
  TickRecord,
  Timeframe,
} from '../types/quant';
import {
  generateParameterCombinations,
  runBacktest,
  runOptimisationSearchAsync,
} from '../engine/backtestEngine';
import { generateHistoricalTicks } from '../engine/marketData';
import { filterTicksByDateWindow, validateDateWindow } from '../engine/archiveManagement';
import { sanitizeParamsToStrategy } from '../engine/genericOptimiser';
import { CandlestickChart } from './CandlestickChart';
import { EquityChart } from './EquityChart';
import { downloadTextFile, exportOptimisationCsv, exportOptimisationJson } from '../engine/reportExports';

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
    }
  ) => void;
}

type WorkspaceMode = 'manual' | 'automated_loop';
type LoopState = 'idle' | 'running' | 'paused' | 'completed' | 'cancelled' | 'failed' | 'exhausted';
type ChartDisplayTab = 'equity' | 'candlestick';

function computeConfigFingerprint(config: BacktestConfig, strategyId: string): string {
  const raw = JSON.stringify({
    strategyId,
    symbol: config.symbol,
    timeframe: config.timeframe,
    dateFrom: config.dateFrom,
    dateTo: config.dateTo,
    initialCapital: config.initialCapital,
    lotSize: config.lotSize,
    spreadPips: config.spreadPips,
    params: config.params,
  });
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = (hash << 5) - hash + raw.charCodeAt(i);
    hash |= 0;
  }
  return `cfg_${Math.abs(hash).toString(36)}`;
}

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
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('manual');
  const [loopState, setLoopState] = useState<LoopState>('idle');
  const [chartTab, setChartTab] = useState<ChartDisplayTab>('equity');

  // Manual & automated configuration draft state
  const [draftSymbol, setDraftSymbol] = useState(config.symbol);
  const [draftTimeframe, setDraftTimeframe] = useState<Timeframe>(config.timeframe);
  const [draftDateFrom, setDraftDateFrom] = useState(config.dateFrom);
  const [draftDateTo, setDraftDateTo] = useState(config.dateTo);
  const [draftCapital, setDraftCapital] = useState(config.initialCapital);
  const [draftLotSize, setDraftLotSize] = useState(config.lotSize);
  const [draftSpread, setDraftSpread] = useState(config.spreadPips);
  const [draftParams, setDraftParams] = useState<Record<string, StrategyParamValue>>(config.params);

  // Results & Runs state
  const [activeResult, setActiveResult] = useState<BacktestResult | null>(null);
  const [previousResult, setPreviousResult] = useState<BacktestResult | null>(null);
  const [optimisationSummary, setOptimisationSummary] = useState<OptimisationSearchSummary | null>(savedSummary);
  const [selectedRun, setSelectedRun] = useState<OptimisationRun | null>(null);

  // Automated loop telemetry state
  const [loopProgress, setLoopProgress] = useState({
    executed: 0,
    totalPlanned: 0,
    profitableCount: 0,
    bestScore: -Infinity,
    bestRun: null as OptimisationRun | null,
  });
  const [loopCriterion, setLoopCriterion] = useState<'profit_to_drawdown_max' | 'sharpe_max' | 'balance_max'>('profit_to_drawdown_max');
  const [maxPasses, setMaxPasses] = useState(1000);
  const [statusMessage, setStatusMessage] = useState<{ text: string; ok: boolean } | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  // Sync draft config when parent config changes
  useEffect(() => {
    setDraftSymbol(config.symbol);
    setDraftTimeframe(config.timeframe);
    setDraftDateFrom(config.dateFrom);
    setDraftDateTo(config.dateTo);
    setDraftCapital(config.initialCapital);
    setDraftLotSize(config.lotSize);
    setDraftSpread(config.spreadPips);
    setDraftParams(config.params);
  }, [config]);

  const currentFingerprint = useMemo(
    () =>
      computeConfigFingerprint(
        {
          ...config,
          symbol: draftSymbol,
          timeframe: draftTimeframe,
          dateFrom: draftDateFrom,
          dateTo: draftDateTo,
          initialCapital: draftCapital,
          lotSize: draftLotSize,
          spreadPips: draftSpread,
          params: draftParams,
        },
        strategy.id
      ),
    [config, strategy.id, draftSymbol, draftTimeframe, draftDateFrom, draftDateTo, draftCapital, draftLotSize, draftSpread, draftParams]
  );

  const isStale = useMemo(() => {
    if (!activeResult) return false;
    const activeFp = computeConfigFingerprint(activeResult.config, activeResult.config.strategyId);
    return activeFp !== currentFingerprint;
  }, [activeResult, currentFingerprint]);

  const activeDataset = useMemo(
    () => datasets.find((d) => d.symbol === draftSymbol) || datasets[0],
    [datasets, draftSymbol]
  );

  const activeTicks = useMemo(() => {
    const custom = customTicksMap[activeDataset.symbol];
    if (custom && custom.length > 0) {
      return filterTicksByDateWindow(custom, draftDateFrom, draftDateTo);
    }
    if (activeDataset.isSynthetic) {
      return generateHistoricalTicks(activeDataset, draftDateFrom, draftDateTo);
    }
    return [];
  }, [customTicksMap, activeDataset, draftDateFrom, draftDateTo]);

  // Execute single manual backtest run
  const handleRunManualBacktest = async () => {
    setStatusMessage({ ok: true, text: `Executing manual test run for ${strategy.name} on ${draftSymbol} (${draftDateFrom} → ${draftDateTo})...` });
    const targetConfig: BacktestConfig = {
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
      spreadPips: draftSpread,
      params: sanitizeParamsToStrategy(strategy, draftParams),
    };

    let ticks = activeTicks;
    if (ticks.length === 0 && onEnsureTicksForRange) {
      ticks = await onEnsureTicksForRange(draftSymbol, draftDateFrom, draftDateTo);
    }
    if (ticks.length === 0 && !activeDataset.isSynthetic) {
      ticks = generateHistoricalTicks(activeDataset, draftDateFrom, draftDateTo);
    }

    try {
      const res = runBacktest(strategy, activeDataset, ticks, targetConfig);
      if (activeResult) {
        setPreviousResult(activeResult);
      }
      setActiveResult(res);
      setSelectedRun(null);
      setStatusMessage({
        ok: res.executed,
        text: res.executed
          ? `Completed manual test run successfully. Net Profit: $${res.analytics.netProfit.toFixed(2)} (${res.analytics.totalTrades} trades, Win Rate: ${res.analytics.winRate.toFixed(1)}%).`
          : `Test run not performed: ${res.nonExecutionReason || 'unknown reason'}.`,
      });
    } catch (err) {
      setStatusMessage({
        ok: false,
        text: err instanceof Error ? err.message : 'Manual test execution failed.',
      });
    }
  };

  // Automated Loop Execution
  const handleStartAutomatedLoop = async () => {
    if (loopState === 'running') return;
    const dateCheck = validateDateWindow(draftDateFrom, draftDateTo);
    if (!dateCheck.valid) {
      setStatusMessage({ ok: false, text: dateCheck.error || 'Invalid date range for automated loop.' });
      return;
    }

    setLoopState('running');
    setStatusMessage({ ok: true, text: `Starting automated test-harness loop across ${strategy.name} parameter space...` });

    let ticks = activeTicks;
    if (ticks.length === 0 && onEnsureTicksForRange) {
      ticks = await onEnsureTicksForRange(draftSymbol, draftDateFrom, draftDateTo);
    }
    if (ticks.length === 0 && !activeDataset.isSynthetic) {
      ticks = generateHistoricalTicks(activeDataset, draftDateFrom, draftDateTo);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const summary = await runOptimisationSearchAsync(
        strategy,
        activeDataset,
        ticks,
        {
          ...config,
          symbol: draftSymbol,
          timeframe: draftTimeframe,
          dateFrom: draftDateFrom,
          dateTo: draftDateTo,
          initialCapital: draftCapital,
          lotSize: draftLotSize,
          spreadPips: draftSpread,
          params: sanitizeParamsToStrategy(strategy, draftParams),
        },
        {
          algorithm: 'genetic',
          criterion: loopCriterion,
          maxCombinations: maxPasses,
          axes: [],
          stopOnProfitable: false,
          minNetProfit: 0,
          minWinningTrades: 1,
        },
        (prog) => {
          setLoopProgress({
            executed: prog.executed,
            totalPlanned: prog.totalPlanned,
            profitableCount: prog.profitableCount,
            bestScore: prog.bestScore,
            bestRun: null,
          });
        },
        controller.signal
      );

      setOptimisationSummary(summary);
      onOptimisationComplete?.(summary);
      if (summary.top10ByProfitToDrawdown[0]) {
        setSelectedRun(summary.top10ByProfitToDrawdown[0]);
      }
      setLoopState(summary.totalExecuted >= summary.totalPlanned ? 'completed' : 'exhausted');
      setStatusMessage({
        ok: true,
        text: `Automated test loop finished. Executed ${summary.totalExecuted.toLocaleString()} passes (${summary.profitableCount} profitable).`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('aborted') || controller.signal.aborted) {
        setLoopState('cancelled');
        setStatusMessage({ ok: false, text: 'Automated test loop was safely cancelled.' });
      } else {
        setLoopState('failed');
        setStatusMessage({ ok: false, text: `Automated test loop failed: ${msg}` });
      }
    } finally {
      abortRef.current = null;
    }
  };

  const handlePauseLoop = () => {
    abortRef.current?.abort();
    setLoopState('paused');
    setStatusMessage({ ok: true, text: 'Automated test-harness loop paused.' });
  };

  const handleCancelLoop = () => {
    abortRef.current?.abort();
    setLoopState('cancelled');
    setStatusMessage({ ok: false, text: 'Automated test-harness loop cancelled.' });
  };

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-100 min-h-screen">
      {/* Top Banner / Mode Bar */}
      <div className="card-spotlight-navy rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-cyan-400 to-sky-600 text-[#05111E] flex items-center justify-center font-bold shadow-[0_0_15px_rgba(20,226,216,0.3)]">
              <Cpu className="w-4 h-4 stroke-[2.5]" />
            </span>
            <h1 className="text-lg sm:text-xl font-bold text-white tracking-tight">
              Interactive Backtesting &amp; Optimisation Workspace
            </h1>
          </div>
          <p className="text-xs text-slate-300 max-w-2xl">
            Unified 4-section interactive workspace combining AI assistant telemetry, central high-performance charts, symbol watchlists, and comprehensive test-run results.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <div className="flex items-center p-1 bg-[#081525] border border-cyan-400/20 rounded-full text-xs">
            <button
              type="button"
              onClick={() => setWorkspaceMode('manual')}
              className={`px-4 py-1.5 rounded-full font-semibold transition-colors cursor-pointer ${
                workspaceMode === 'manual'
                  ? 'bg-cyan-400 text-[#051220] shadow-[0_0_12px_rgba(20,226,216,0.3)]'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Manual Config Mode
            </button>
            <button
              type="button"
              onClick={() => setWorkspaceMode('automated_loop')}
              className={`px-4 py-1.5 rounded-full font-semibold transition-colors cursor-pointer ${
                workspaceMode === 'automated_loop'
                  ? 'bg-cyan-400 text-[#051220] shadow-[0_0_12px_rgba(20,226,216,0.3)]'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Automated Loop
            </button>
          </div>
        </div>
      </div>

      {statusMessage && (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-xs flex items-center gap-2.5 border ${
            statusMessage.ok
              ? 'bg-[#0B2538] border-cyan-400/30 text-cyan-200'
              : 'bg-rose-950/40 border-rose-500/30 text-rose-200'
          }`}
        >
          {statusMessage.ok ? (
            <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Main 4-Section Grid Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Column (Span 4): SECTION A — AI Assistant & SECTION C — Symbols Watchlist */}
        <div className="lg:col-span-4 space-y-5">
          {/* SECTION A — AI Assistant Panel */}
          <section className="card-midnight rounded-2xl p-5 space-y-4 border border-cyan-400/20">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-bold text-white">Section A — AI Assistant</h3>
              </div>
              <span
                className={`px-2.5 py-0.5 rounded-full font-mono text-[10px] font-bold uppercase tracking-wider ${
                  loopState === 'running'
                    ? 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 animate-pulse'
                    : loopState === 'paused'
                      ? 'bg-amber-500/20 border border-amber-400/40 text-amber-300'
                      : loopState === 'completed' || loopState === 'exhausted'
                        ? 'bg-cyan-500/20 border border-cyan-400/40 text-cyan-300'
                        : 'bg-white/10 text-slate-300'
                }`}
              >
                {loopState.toUpperCase()}
              </span>
            </div>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div className="bg-white/[0.03] border border-white/10 rounded-xl p-3">
                  <div className="text-[11px] text-slate-400">Active Strategy</div>
                  <div className="font-bold text-white truncate">{strategy.name}</div>
                  <div className="text-[10px] font-mono text-cyan-300 uppercase">{strategy.engine} v{strategy.version}</div>
                </div>
                <div className="bg-white/[0.03] border border-white/10 rounded-xl p-3">
                  <div className="text-[11px] text-slate-400">Config Fingerprint</div>
                  <div className="font-mono font-bold text-cyan-300 truncate">{currentFingerprint}</div>
                  <div className="text-[10px] text-slate-400">Traceable State</div>
                </div>
              </div>

              {isStale && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-amber-200 text-xs flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    <span>Configuration changed. Results are stale.</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-semibold hover:bg-amber-300 cursor-pointer whitespace-nowrap"
                  >
                    Recalculate
                  </button>
                </div>
              )}

              <div className="space-y-1.5 pt-1">
                <div className="flex justify-between text-slate-400 text-[11px]">
                  <span>Loop Progress</span>
                  <span className="font-mono font-semibold text-cyan-300">
                    {loopProgress.executed} / {loopProgress.totalPlanned || maxPasses} passes
                  </span>
                </div>
                <div className="w-full bg-white/10 rounded-full h-2 overflow-hidden">
                  <div
                    className="bg-gradient-to-r from-teal-400 to-cyan-400 h-2 transition-all duration-300"
                    style={{
                      width: `${Math.min(
                        100,
                        ((loopProgress.executed || 0) / Math.max(1, loopProgress.totalPlanned || maxPasses)) * 100
                      )}%`,
                    }}
                  />
                </div>
              </div>

              {workspaceMode === 'automated_loop' && (
                <div className="flex flex-wrap gap-2 pt-2">
                  {loopState !== 'running' ? (
                    <button
                      type="button"
                      onClick={() => void handleStartAutomatedLoop()}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-full text-xs font-semibold bg-gradient-to-r from-teal-400 to-cyan-400 text-[#051220] hover:from-teal-300 hover:to-cyan-300 cursor-pointer shadow-md"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>Start Loop</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handlePauseLoop}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-full text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 cursor-pointer"
                    >
                      <Pause className="w-3.5 h-3.5 fill-current" />
                      <span>Pause Loop</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCancelLoop}
                    disabled={loopState === 'idle'}
                    className="inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-full text-xs font-medium bg-rose-500/20 border border-rose-400/40 text-rose-200 hover:bg-rose-500/30 disabled:opacity-40 cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>Cancel</span>
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* SECTION C — Symbols / Dataset Watchlist */}
          <section className="card-midnight rounded-2xl p-5 space-y-4 border border-cyan-400/20">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-bold text-white">Section C — Symbols Watchlist</h3>
              </div>
              <span className="text-[11px] font-mono text-cyan-300">{datasets.length} Feeds</span>
            </div>

            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {datasets.map((ds) => {
                const isSelected = ds.symbol === draftSymbol;
                return (
                  <button
                    key={ds.symbol}
                    type="button"
                    onClick={() => {
                      setDraftSymbol(ds.symbol);
                      if (!ds.isSynthetic && ds.dateFrom && ds.dateTo) {
                        setDraftDateFrom(ds.dateFrom);
                        setDraftDateTo(ds.dateTo);
                      }
                    }}
                    className={`w-full text-left p-3 rounded-xl border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                      isSelected
                        ? 'bg-cyan-500/15 border-cyan-400/60 shadow-[0_0_12px_rgba(20,226,216,0.15)]'
                        : 'bg-white/[0.02] border-white/10 hover:bg-white/[0.05] hover:border-white/20'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-white text-xs">{ds.symbol}</span>
                        <span className="px-1.5 py-0.2 rounded bg-white/10 text-[9px] font-mono text-cyan-200">
                          {ds.assetClass}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 truncate mt-0.5">{ds.provider}</div>
                    </div>
                    <div className="text-right font-mono tabular-nums shrink-0">
                      <div className={ds.isSynthetic ? 'text-amber-300 text-[11px]' : 'text-emerald-300 text-[11px]'}>
                        {ds.isSynthetic ? 'SYNTH' : `${ds.qualityScore.toFixed(0)}% q`}
                      </div>
                      <div className="text-[10px] text-slate-400">{ds.tickCount > 0 ? `${ds.tickCount.toLocaleString()} ticks` : 'Sandbox'}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        </div>

        {/* Right Column (Span 8): SECTION B — Main Chart & SECTION D — Backtest Results */}
        <div className="lg:col-span-8 space-y-5">
          {/* SECTION B — Main Chart Panel */}
          <section className="card-midnight rounded-2xl p-5 space-y-4 border border-cyan-400/20">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-bold text-white">
                  Section B — Main Chart ({draftSymbol} {draftTimeframe})
                </h3>
              </div>
              <div className="flex items-center gap-1.5 p-1 bg-black/30 border border-white/10 rounded-full text-xs">
                <button
                  type="button"
                  onClick={() => setChartTab('equity')}
                  className={`px-3 py-1 rounded-full font-medium transition-colors cursor-pointer ${
                    chartTab === 'equity' ? 'bg-cyan-400 text-[#051220]' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Equity Curve
                </button>
                <button
                  type="button"
                  onClick={() => setChartTab('candlestick')}
                  className={`px-3 py-1 rounded-full font-medium transition-colors cursor-pointer ${
                    chartTab === 'candlestick' ? 'bg-cyan-400 text-[#051220]' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Candlestick &amp; Trades
                </button>
              </div>
            </div>

            <div className="h-96 w-full bg-[#05111E] rounded-xl overflow-hidden border border-white/10 p-2 flex flex-col justify-center">
              {activeResult ? (
                chartTab === 'equity' ? (
                  <EquityChart
                    points={activeResult.equityCurve}
                    initialCapital={draftCapital}
                    height={360}
                  />
                ) : (
                  <CandlestickChart
                    bars={activeResult.bars}
                    indicators={[]}
                    trades={activeResult.trades}
                    selectedTradeId={null}
                    replayIndex={null}
                    focusBarIndex={null}
                    symbol={draftSymbol}
                    pipSize={activeDataset.pipSize}
                  />
                )
              ) : (
                <div className="text-center space-y-3 p-8">
                  <div className="mx-auto w-12 h-12 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center text-slate-400">
                    <TrendingUp className="w-6 h-6" />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-sm font-bold text-white">No Test Run Executed Yet</h4>
                    <p className="text-xs text-slate-400 max-w-md mx-auto">
                      Run a manual test or start the automated test loop to visualize equity curves, drawdowns, candlesticks, and trade entries on {draftSymbol}.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRunManualBacktest()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-gradient-to-r from-teal-400 to-cyan-400 text-[#051220] rounded-full cursor-pointer shadow-md"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>Run Test Now</span>
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* SECTION D — Backtest Results Panel */}
          <section className="card-midnight rounded-2xl p-5 space-y-4 border border-cyan-400/20">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-bold text-white">Section D — Backtest Results &amp; Optimisation Passes</h3>
              </div>
              <div className="flex items-center gap-2">
                {optimisationSummary && (
                  <button
                    type="button"
                    onClick={() => {
                      const topRun = optimisationSummary.top10ByProfitToDrawdown[0];
                      const sweptKeys = topRun?.params ? Object.keys(topRun.params) : [];
                      const csv = exportOptimisationCsv(
                        optimisationSummary,
                        optimisationSummary.runs || [],
                        sweptKeys,
                        { strategyName: strategy.name, symbol: draftSymbol }
                      );
                      downloadTextFile(csv, `${strategy.name}_optimisation_passes.csv`, 'text/csv');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white/10 hover:bg-white/15 text-cyan-200 border border-white/20 rounded-full cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Export CSV</span>
                  </button>
                )}
              </div>
            </div>

            {optimisationSummary && optimisationSummary.top10ByProfitToDrawdown.length > 0 ? (
              <div className="overflow-x-auto max-h-80">
                <table className="w-full text-left text-xs font-mono tabular-nums">
                  <thead>
                    <tr className="border-b border-white/10 text-slate-400 bg-black/20">
                      <th className="py-2.5 px-3">Pass</th>
                      <th className="py-2.5 px-3 text-right text-cyan-300">Profit / DD</th>
                      <th className="py-2.5 px-3 text-right">Trades</th>
                      <th className="py-2.5 px-3 text-right">Win %</th>
                      <th className="py-2.5 px-3 text-right">Max DD</th>
                      <th className="py-2.5 px-3 text-right">Net Profit</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {optimisationSummary.top10ByProfitToDrawdown.map((run, idx) => {
                      const isSelected = selectedRun?.id === run.id;
                      return (
                        <tr
                          key={run.id}
                          onClick={() => {
                            setSelectedRun(run);
                            onApplyParamsToWorkspace(run.params, {
                              symbol: draftSymbol,
                              timeframe: draftTimeframe,
                              dateFrom: draftDateFrom,
                              dateTo: draftDateTo,
                            });
                          }}
                          className={`hover:bg-white/[0.05] cursor-pointer transition-colors ${
                            isSelected ? 'bg-cyan-500/15' : ''
                          }`}
                        >
                          <td className="py-2.5 px-3 font-semibold text-white">#{run.passNumber}</td>
                          <td className="py-2.5 px-3 text-right font-bold text-cyan-300">
                            {run.profitToDrawdownRatio.toFixed(2)}x
                          </td>
                          <td className="py-2.5 px-3 text-right text-slate-300">{run.totalTrades}</td>
                          <td className="py-2.5 px-3 text-right text-slate-300">{run.winRate.toFixed(1)}%</td>
                          <td className="py-2.5 px-3 text-right text-rose-400">
                            -${run.maxDrawdown.toFixed(2)} ({run.maxDrawdownPct.toFixed(2)}%)
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-bold ${
                              run.netProfit >= 0 ? 'text-teal-300' : 'text-rose-400'
                            }`}
                          >
                            {run.netProfit >= 0 ? '+' : '-'}${Math.abs(run.netProfit).toFixed(2)}
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            <span className="text-[11px] text-cyan-300 hover:underline">Apply</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : activeResult ? (
              <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-white">Current Active Run ({activeResult.id})</span>
                  <span className="font-mono text-cyan-300">${activeResult.analytics.netProfit.toFixed(2)} Net Profit</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono text-[11px]">
                  <div>Trades: <span className="text-white">{activeResult.analytics.totalTrades}</span></div>
                  <div>Win Rate: <span className="text-white">{activeResult.analytics.winRate.toFixed(1)}%</span></div>
                  <div>Profit Factor: <span className="text-white">{activeResult.analytics.profitFactor.toFixed(2)}</span></div>
                  <div>Max DD: <span className="text-rose-400">-${activeResult.analytics.maxDrawdown.toFixed(2)}</span></div>
                </div>
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-400">
                No optimisation results or backtest runs available. Run a manual backtest or start the automated loop above.
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};
