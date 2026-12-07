import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Square,
  Upload,
} from 'lucide-react';
import {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  ModellingMode,
  Mt5TerminalStatus,
  StrategyDefinition,
  StrategyParamValue,
  Timeframe,
  TickRecord,
  TradeRecord,
} from '../types/quant';
import { exportReportCsv, exportReportHtml } from '../engine/backtestEngine';
import {
  downloadTextFile,
  exportReportJson,
  validateBacktestInputs,
} from '../engine/reportExports';
import { PRESET_STRATEGIES } from '../engine/presets';
import { fetchMt5TerminalStatus } from '../engine/mt5Adapter';
import { MT5_NATIVE_NOT_CONNECTED_BANNER, Mt5PairingStatus } from '../engine/mt5BridgeContract';
import {
  MODELLING_OPTIONS,
  modellingToSimulationMode,
  resolveModellingMode,
} from '../engine/mt5Bridge';
import { generateMt5SetFile } from '../engine/strategyImport';
import { CandlestickChart } from './CandlestickChart';
import { EquityChart } from './EquityChart';

interface WorkspaceViewProps {
  activeStrategy: StrategyDefinition;
  savedStrategies?: StrategyDefinition[];
  datasets: DatasetInfo[];
  activeTicks?: TickRecord[];
  config: BacktestConfig;
  result: BacktestResult | null;
  isRunning: boolean;
  onUpdateConfig: (partial: Partial<BacktestConfig>) => void;
  onUpdateParam: (key: string, value: StrategyParamValue) => void;
  onResetParamsToDefaults: () => void;
  onImportStrategyFile: (fileName: string, code: string) => void;
  onSelectSavedStrategy?: (strategyId: string) => void;
  onLoadTemplate?: (templateId: string) => void;
  onImportMt5Report?: (html: string) => Promise<{ ok: boolean; message: string }>;
  onOpenOptimisation: () => void;
  onRunBacktest: () => void;
}

type BottomTab = 'trades' | 'equity' | 'stats' | 'logs';

export const WorkspaceView: React.FC<WorkspaceViewProps> = ({
  activeStrategy,
  savedStrategies = [],
  datasets,
  activeTicks = [],
  config,
  result,
  isRunning,
  onUpdateConfig,
  onUpdateParam,
  onResetParamsToDefaults,
  onImportStrategyFile,
  onSelectSavedStrategy,
  onLoadTemplate,
  onImportMt5Report,
  onOpenOptimisation,
  onRunBacktest,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mt5ReportInputRef = useRef<HTMLInputElement>(null);
  const [bottomTab, setBottomTab] = useState<BottomTab>('trades');
  const [selectedTrade, setSelectedTrade] = useState<TradeRecord | null>(null);
  const [focusBarIndex, setFocusBarIndex] = useState<number | null>(null);

  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [replayPlaying, setReplayPlaying] = useState<boolean>(false);
  const [replaySpeed, setReplaySpeed] = useState<1 | 5 | 20>(5);
  const [mt5Status, setMt5Status] = useState<(Mt5TerminalStatus & { pairing?: Mt5PairingStatus }) | null>(null);
  const [mt5ImportStatus, setMt5ImportStatus] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    void fetchMt5TerminalStatus().then(setMt5Status);
  }, []);

  const activeDataset =
    datasets.find((d) => d.symbol === config.symbol) || datasets[0];

  const inputValidation = validateBacktestInputs(
    activeStrategy,
    activeDataset,
    activeTicks,
    config
  );

  useEffect(() => {
    setReplayPlaying(false);
    setReplayIndex(null);
    setSelectedTrade(null);
    setFocusBarIndex(null);
  }, [result?.id]);

  useEffect(() => {
    if (!replayPlaying || !result || result.bars.length === 0) return;
    const intervalMs = replaySpeed === 20 ? 50 : replaySpeed === 5 ? 160 : 450;
    const timer = setInterval(() => {
      setReplayIndex((prev) => {
        const start = prev ?? Math.min(35, Math.floor(result.bars.length * 0.25));
        if (start >= result.bars.length - 1) {
          setReplayPlaying(false);
          return result.bars.length - 1;
        }
        return start + 1;
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [replayPlaying, replaySpeed, result]);

  const handleTriggerDownload = (content: string, filename: string, mime: string) => {
    downloadTextFile(content, filename, mime);
  };

  const decimals = activeDataset.pipSize < 0.001 ? 5 : 2;
  const analytics = result?.analytics;

  return (
    <div className="p-4 sm:p-5 flex flex-col gap-4 lg:min-h-[calc(100vh-7rem)] text-slate-900">
      {/* Dark Spotlight Toolbar (Panel 2 Hybrid Top Strip) */}
      <div className="card-spotlight-navy rounded-2xl px-4 py-3 text-white flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-2">
            <label htmlFor="ws-modelling" className="text-xs text-slate-300 whitespace-nowrap">
              Modelling:
            </label>
            <select
              id="ws-modelling"
              value={resolveModellingMode(config)}
              onChange={(e) => {
                const nextModelling = e.target.value as ModellingMode;
                onUpdateConfig({
                  modellingMode: nextModelling,
                  simulationMode: modellingToSimulationMode(nextModelling),
                });
              }}
              className="bg-[#081525] border border-cyan-400/25 hover:border-cyan-400/50 rounded-full px-3 py-1 text-xs text-slate-100 focus:outline-none cursor-pointer"
            >
              {MODELLING_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <span className="text-white/20 hidden sm:inline" aria-hidden="true">
            |
          </span>

          <div className="flex items-center gap-1.5">
            {replayIndex === null ? (
              <button
                type="button"
                disabled={!result || result.bars.length < 20}
                onClick={() => {
                  if (!result) return;
                  setReplayIndex(Math.min(35, Math.floor(result.bars.length * 0.25)));
                  setReplayPlaying(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-cyan-100 bg-white/10 hover:bg-white/15 disabled:opacity-40 rounded-full whitespace-nowrap cursor-pointer"
              >
                <Play className="w-3 h-3" />
                <span>Historical Replay</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setReplayPlaying((p) => !p)}
                  aria-label={replayPlaying ? 'Pause replay' : 'Resume replay'}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-[#051220] bg-cyan-300 hover:bg-cyan-200 rounded-full cursor-pointer"
                >
                  {replayPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  <span>{replayPlaying ? 'Pause' : 'Resume'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!result) return;
                    setReplayPlaying(false);
                    setReplayIndex((prev) =>
                      Math.min(result.bars.length - 1, (prev ?? 0) + 1)
                    );
                  }}
                  aria-label="Step forward one bar"
                  className="p-1.5 text-slate-200 bg-white/10 hover:bg-white/20 rounded-full cursor-pointer"
                >
                  <SkipForward className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReplayPlaying(false);
                    setReplayIndex(null);
                  }}
                  aria-label="Stop replay"
                  className="p-1.5 text-slate-200 bg-white/10 hover:bg-white/20 rounded-full cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setReplaySpeed((s) => (s === 1 ? 5 : s === 5 ? 20 : 1))
                  }
                  className="px-2.5 py-1 text-xs font-mono tabular-nums text-cyan-200 bg-white/10 rounded-full cursor-pointer"
                >
                  {replaySpeed}x
                </button>
                <span className="text-xs font-mono tabular-nums text-slate-300 ml-1">
                  Bar {replayIndex + 1}/{result?.bars.length}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          {analytics && (
            <div className="hidden xl:flex items-center gap-3 font-mono tabular-nums text-slate-200">
              <span>
                Net:{' '}
                <strong
                  className={analytics.netProfit >= 0 ? 'text-teal-300' : 'text-rose-400'}
                >
                  {analytics.netProfit >= 0 ? '+' : ''}${analytics.netProfit.toFixed(2)}
                </strong>
              </span>
              <span aria-hidden="true" className="opacity-30">
                ·
              </span>
              <span>
                DD: <strong className="text-rose-400">-{analytics.maxDrawdownPct.toFixed(2)}%</strong>
              </span>
              <span aria-hidden="true" className="opacity-30">
                ·
              </span>
              <span>
                Win: <strong>{analytics.winRate.toFixed(1)}%</strong>
              </span>
              <span aria-hidden="true" className="opacity-30">
                ·
              </span>
              <span>
                PF: <strong>{analytics.profitFactor.toFixed(2)}</strong>
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenOptimisation}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 shadow-[0_4px_14px_rgba(20,226,216,0.22)] rounded-full whitespace-nowrap cursor-pointer"
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>Open Testing Loop</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const setText = generateMt5SetFile(activeStrategy, config, result);
                const safeName = activeStrategy.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
                handleTriggerDownload(
                  setText,
                  `${safeName}_${config.symbol}.set`,
                  'text/plain'
                );
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-teal-200 bg-white/10 border border-teal-400/35 hover:border-teal-300 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>Export .set</span>
            </button>
            <button
              type="button"
              disabled={!result}
              onClick={() =>
                result &&
                handleTriggerDownload(
                  exportReportCsv(result),
                  `${config.symbol}_${config.timeframe}_trades.csv`,
                  'text/csv;charset=utf-8'
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-white/10 hover:bg-white/20 disabled:opacity-40 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>CSV</span>
            </button>
            <button
              type="button"
              disabled={!result}
              onClick={() =>
                result &&
                handleTriggerDownload(
                  exportReportJson(result),
                  `${config.symbol}_${config.timeframe}_report.json`,
                  'application/json'
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-cyan-200 bg-white/10 hover:bg-white/20 disabled:opacity-40 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>JSON</span>
            </button>
            <button
              type="button"
              disabled={!result}
              onClick={() =>
                result &&
                handleTriggerDownload(
                  exportReportHtml(result),
                  `${config.symbol}_${config.timeframe}_report.html`,
                  'text/html'
                )
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-white/10 hover:bg-white/20 disabled:opacity-40 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>HTML</span>
            </button>
          </div>
        </div>
      </div>

      {!inputValidation.valid && inputValidation.error && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-center gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{inputValidation.error}</span>
        </div>
      )}

      {/* Explicit Non-Execution / Unsupported Construct / Provenance Banners */}
      {result && !result.executed && (
        <div
          data-testid="non-execution-banner"
          className="rounded-2xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-900 flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-bold">
              {result.executionBackend === 'mt5_not_performed'
                ? 'TEST NOT PERFORMED — Native MetaTrader 5 Terminal Unavailable'
                : result.executionBackend === 'mt5_failed'
                  ? 'TEST FAILED — MetaTrader 5 Compile / Strategy Tester Validation Error'
                  : 'PINE SCRIPT EXECUTION BLOCKED — Unsupported Syntax / Construct'}
            </div>
            <p className="text-rose-800">{result.nonExecutionReason}</p>
          </div>
        </div>
      )}

      {result && result.executed && (result.isSyntheticData || result.executionBackend === 'ts_research_approximation') && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-[11px] text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>
            Backend: <strong className="font-mono">{result.executionBackend}</strong> · Dataset:{' '}
            <strong>
              {result.isSyntheticData
                ? 'SYNTHETIC SANDBOX (Non-Historical)'
                : `${result.provenanceType.toUpperCase()} (${result.dataQuality.provider})`}
            </strong>
          </span>
          {result.analytics.gridExposure?.isGridOrMartingale && (
            <span className="font-mono font-semibold text-amber-800">
              Max Margin Util: {result.analytics.gridExposure.maxMarginUtilizationPct.toFixed(1)}% ·
              Stop-Outs: {result.analytics.gridExposure.stopOutEvents}
            </span>
          )}
        </div>
      )}

      {/* Main Hybrid Grid: Left (Dark Chart Spotlight + Crisp White Ledger) & Right (Crisp White Config Card) */}
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 gap-4 min-h-0">
        <div className="lg:col-span-9 flex flex-col gap-4 min-w-0">
          {/* Dark Midnight Candlestick Spotlight */}
          <div className="h-[390px] lg:h-[430px] rounded-2xl overflow-hidden border border-cyan-400/20 shadow-[0_14px_30px_-16px_rgba(15,23,42,0.45)]">
            <CandlestickChart
              bars={result?.bars || []}
              indicators={result?.indicators || []}
              trades={result?.trades || []}
              selectedTradeId={selectedTrade?.id || null}
              replayIndex={replayIndex}
              focusBarIndex={focusBarIndex}
              symbol={config.symbol}
              pipSize={activeDataset.pipSize}
              onSelectTrade={(trade) => {
                setSelectedTrade(trade);
                setFocusBarIndex(trade.entryBarIndex);
              }}
            />
          </div>

          {/* Crisp White Bottom Output Tabs Card */}
          <div className="card-white-bento rounded-2xl flex flex-col overflow-hidden min-h-[260px]">
            <div className="flex items-center justify-between px-4 border-b border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-1 overflow-x-auto" role="tablist" aria-label="Backtest output views">
                {(
                  [
                    { id: 'trades', label: `Trade History (${result?.trades.length || 0})` },
                    { id: 'equity', label: 'Equity Curve' },
                    { id: 'stats', label: 'Statistics' },
                    { id: 'logs', label: `Execution Log (${result?.logs.length || 0})` },
                  ] as { id: BottomTab; label: string }[]
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={bottomTab === tab.id}
                    onClick={() => setBottomTab(tab.id)}
                    className={`px-3 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                      bottomTab === tab.id
                        ? 'border-sky-600 text-sky-700'
                        : 'border-transparent text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {selectedTrade && (
                <div className="hidden md:flex items-center gap-2 text-xs font-mono text-slate-700">
                  <span>Inspecting {selectedTrade.id}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTrade(null);
                      setFocusBarIndex(null);
                    }}
                    className="text-sky-700 hover:text-sky-900 underline cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-auto max-h-64">
              {bottomTab === 'trades' && (
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 font-semibold">Trade</th>
                      <th className="py-2 px-3 font-semibold">Side</th>
                      <th className="py-2 px-3 font-semibold">Entry UTC</th>
                      <th className="py-2 px-3 font-semibold">Exit UTC</th>
                      <th className="py-2 px-3 font-semibold text-right">Entry</th>
                      <th className="py-2 px-3 font-semibold text-right">Exit</th>
                      <th className="py-2 px-3 font-semibold text-right">Net PnL</th>
                      <th className="py-2 px-3 font-semibold">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {!result || result.trades.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-500">
                          No executed trades in current simulation. Adjust strategy parameters or timeframe.
                        </td>
                      </tr>
                    ) : (
                      result.trades.map((t) => {
                        const isSel = selectedTrade?.id === t.id;
                        return (
                          <tr
                            key={t.id}
                            onClick={() => {
                              setSelectedTrade(t);
                              setFocusBarIndex(t.entryBarIndex);
                            }}
                            className={`cursor-pointer transition-colors ${
                              isSel ? 'bg-sky-100/70' : 'hover:bg-sky-50/60'
                            }`}
                          >
                            <td className="py-2 px-3 font-mono tabular-nums text-slate-900">{t.id}</td>
                            <td
                              className={`py-2 px-3 font-semibold ${
                                t.direction === 'long' ? 'text-sky-700' : 'text-amber-600'
                              }`}
                            >
                              {t.direction.toUpperCase()}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-slate-600">
                              {new Date(t.entryTime).toISOString().slice(0, 16).replace('T', ' ')}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-slate-600">
                              {new Date(t.exitTime).toISOString().slice(0, 16).replace('T', ' ')}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-800">
                              {t.entryPrice.toFixed(decimals)}
                            </td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-800">
                              {t.exitPrice.toFixed(decimals)}
                            </td>
                            <td
                              className={`py-2 px-3 font-mono tabular-nums text-right font-bold ${
                                t.netPnl >= 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                            >
                              {t.netPnl >= 0 ? '+' : ''}${t.netPnl.toFixed(2)}
                            </td>
                            <td className="py-2 px-3 text-slate-600">{t.comment}</td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              )}

              {bottomTab === 'equity' && (
                <div className="p-3 bg-[#091728]">
                  <EquityChart
                    points={result?.equityCurve || []}
                    initialCapital={config.initialCapital}
                    height={196}
                  />
                </div>
              )}

              {bottomTab === 'stats' && analytics && (
                <div className="p-4 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4 text-xs">
                  <div>
                    <div className="text-slate-500">Net Profit</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-slate-900 mt-0.5">
                      ${analytics.netProfit.toFixed(2)} ({analytics.netProfitPct.toFixed(2)}%)
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Max Drawdown</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-rose-600 mt-0.5">
                      {analytics.maxDrawdownPct.toFixed(2)}% (${analytics.maxDrawdown.toFixed(2)})
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Win Rate</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-slate-900 mt-0.5">
                      {analytics.winRate.toFixed(1)}% ({analytics.winningTrades}/{analytics.totalTrades})
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Profit Factor</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-slate-900 mt-0.5">
                      {analytics.profitFactor.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Sharpe / Sortino</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-slate-900 mt-0.5">
                      {analytics.sharpeRatio.toFixed(2)} / {analytics.sortinoRatio.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Expectancy / Trade</div>
                    <div className="font-mono tabular-nums text-sm font-bold text-slate-900 mt-0.5">
                      ${analytics.expectancy.toFixed(2)}
                    </div>
                  </div>
                </div>
              )}

              {bottomTab === 'logs' && (
                <div className="p-3 space-y-1.5 font-mono text-[11px]">
                  {(result?.logs || []).map((log, idx) => (
                    <div key={idx} className="flex items-start gap-2">
                      <span className="text-slate-400 shrink-0">
                        {log.timestamp.slice(11, 19)}
                      </span>
                      <span
                        className={
                          log.level === 'error'
                            ? 'text-rose-600'
                            : log.level === 'warn'
                              ? 'text-amber-600'
                              : 'text-slate-700'
                        }
                      >
                        {log.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Crisp White Right Configuration Panel */}
        <aside className="lg:col-span-3 card-white-bento rounded-2xl p-4 overflow-y-auto space-y-5 max-h-[720px]">
          <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-800">
              Test Configuration
            </h2>
            <button
              type="button"
              onClick={onRunBacktest}
              disabled={isRunning || !inputValidation.valid}
              aria-label="Run backtest with current settings"
              className="text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 disabled:opacity-40 px-3 py-1 rounded-full inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{isRunning ? 'Running...' : 'Run Backtest'}</span>
            </button>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="block text-slate-600 font-medium">Active EA Under Test</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pine,.txt,.mq5,.mqh"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    if (file.size === 0) {
                      setMt5ImportStatus({ ok: false, message: `${file.name}: File is empty.` });
                      e.target.value = '';
                      return;
                    }
                    const text = await file.text();
                    if (!text.trim()) {
                      setMt5ImportStatus({ ok: false, message: `${file.name}: Strategy file is empty.` });
                      e.target.value = '';
                      return;
                    }
                    onImportStrategyFile(file.name, text);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 hover:text-sky-900 whitespace-nowrap cursor-pointer"
                >
                  <Upload className="w-3 h-3" />
                  <span>Import EA / Pine</span>
                </button>
              </div>
              {onSelectSavedStrategy || onLoadTemplate ? (
                <select
                  aria-label="Select active EA strategy"
                  value={
                    savedStrategies.some((s) => s.id === activeStrategy.id)
                      ? `saved:${activeStrategy.id}`
                      : PRESET_STRATEGIES.some((s) => s.id === activeStrategy.id)
                        ? `preset:${activeStrategy.id}`
                        : `active:${activeStrategy.id}`
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v.startsWith('saved:') && onSelectSavedStrategy) {
                      onSelectSavedStrategy(v.slice(6));
                    } else if (v.startsWith('preset:') && onLoadTemplate) {
                      onLoadTemplate(v.slice(7));
                    }
                  }}
                  className="w-full bg-[#0F233C] text-cyan-200 rounded-lg px-2.5 py-2 font-medium text-xs focus:outline-none cursor-pointer"
                >
                  {!savedStrategies.some((s) => s.id === activeStrategy.id) &&
                    !PRESET_STRATEGIES.some((s) => s.id === activeStrategy.id) && (
                      <option value={`active:${activeStrategy.id}`}>
                        [{activeStrategy.engine.toUpperCase()}] {activeStrategy.name}
                      </option>
                    )}
                  {savedStrategies.length > 0 && (
                    <optgroup label="Saved Library">
                      {savedStrategies.map((s) => (
                        <option key={`saved-${s.id}`} value={`saved:${s.id}`}>
                          [{s.engine.toUpperCase()}] {s.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Built-in Templates">
                    {PRESET_STRATEGIES.map((tpl) => (
                      <option key={`preset-${tpl.id}`} value={`preset:${tpl.id}`}>
                        [{tpl.engine.toUpperCase()}] {tpl.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              ) : (
                <div className="w-full bg-[#0F233C] text-cyan-200 rounded-lg px-2.5 py-2 truncate font-medium">
                  [{activeStrategy.engine.toUpperCase()}] {activeStrategy.name}
                </div>
              )}
              {activeStrategy.engine === 'mt5' && (
                <div className="mt-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">MT5 Native Bridge</span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-mono text-[10px] font-bold ${
                        mt5Status?.available
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {mt5Status?.available
                        ? 'TERMINAL READY'
                        : mt5Status?.pairing?.connectionState || 'NOT CONNECTED'}
                    </span>
                  </div>
                  {(!mt5Status || !mt5Status.available) && (
                    <div className="space-y-1">
                      <div className="font-semibold text-amber-900">
                        {mt5Status?.pairing?.statusBanner || MT5_NATIVE_NOT_CONNECTED_BANNER}
                      </div>
                      <p className="text-slate-600 leading-snug">
                        {mt5Status?.pairing?.detailReason ||
                          mt5Status?.reason ||
                          'Hosted cloud container cannot invoke Windows terminal64.exe directly.'}
                      </p>
                    </div>
                  )}
                  {onImportMt5Report && (
                    <div className="pt-1 border-t border-slate-200/80 space-y-1">
                      <input
                        ref={mt5ReportInputRef}
                        type="file"
                        accept=".htm,.html"
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          const html = await f.text();
                          const status = await onImportMt5Report(html);
                          setMt5ImportStatus(status);
                          e.target.value = '';
                        }}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => mt5ReportInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-50 border border-sky-200 text-sky-800 hover:bg-sky-100 font-semibold cursor-pointer"
                      >
                        <Upload className="w-3 h-3" />
                        <span>Import MT5 HTML Report</span>
                      </button>
                      {mt5ImportStatus && (
                        <p
                          className={
                            mt5ImportStatus.ok
                              ? 'text-emerald-700 font-medium'
                              : 'text-rose-700 font-medium'
                          }
                        >
                          {mt5ImportStatus.message}
                        </p>
                      )}
                    </div>
                  )}
                  <label className="flex items-start gap-2 text-slate-700 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={Boolean(config.allowApproximateMt5Research)}
                      onChange={(e) =>
                        onUpdateConfig({ allowApproximateMt5Research: e.target.checked })
                      }
                      className="mt-0.5 h-3.5 w-3.5 accent-sky-600"
                    />
                    <span>
                      Allow TS Research Approximation (explicitly labelled non-MT5 research estimate)
                    </span>
                  </label>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="ws-symbol" className="block text-slate-600 mb-1">
                  Symbol
                </label>
                <select
                  id="ws-symbol"
                  value={config.symbol}
                  onChange={(e) => {
                    const ds = datasets.find((d) => d.symbol === e.target.value);
                    onUpdateConfig({
                      symbol: e.target.value,
                      provider: ds?.provider || config.provider,
                      spreadPips: ds?.avgSpreadPips ?? config.spreadPips,
                    });
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono"
                >
                  {datasets.map((d) => (
                    <option key={d.symbol} value={d.symbol}>
                      {d.symbol}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="ws-timeframe" className="block text-slate-600 mb-1">
                  Timeframe
                </label>
                <select
                  id="ws-timeframe"
                  value={config.timeframe}
                  onChange={(e) => onUpdateConfig({ timeframe: e.target.value as Timeframe })}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono"
                >
                  {(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'] as Timeframe[]).map((tf) => (
                    <option key={tf} value={tf}>
                      {tf}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="ws-date-from" className="block text-slate-600 mb-1">
                  From Date
                </label>
                <input
                  id="ws-date-from"
                  type="date"
                  value={config.dateFrom}
                  onChange={(e) => onUpdateConfig({ dateFrom: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono text-[11px]"
                />
              </div>
              <div>
                <label htmlFor="ws-date-to" className="block text-slate-600 mb-1">
                  To Date
                </label>
                <input
                  id="ws-date-to"
                  type="date"
                  value={config.dateTo}
                  onChange={(e) => onUpdateConfig({ dateTo: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono text-[11px]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="ws-capital" className="block text-slate-600 mb-1">
                  Balance ($)
                </label>
                <input
                  id="ws-capital"
                  type="number"
                  min={100}
                  step={500}
                  value={config.initialCapital}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) {
                      onUpdateConfig({ initialCapital: v });
                    }
                  }}
                  onBlur={() => {
                    if (!Number.isFinite(config.initialCapital) || config.initialCapital < 100) {
                      onUpdateConfig({ initialCapital: 10000 });
                    }
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="ws-lots" className="block text-slate-600 mb-1">
                  Lots
                </label>
                <input
                  id="ws-lots"
                  type="number"
                  min={0.01}
                  step={0.05}
                  value={config.lotSize}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) {
                      onUpdateConfig({ lotSize: v });
                    }
                  }}
                  onBlur={() => {
                    if (!Number.isFinite(config.lotSize) || config.lotSize <= 0) {
                      onUpdateConfig({ lotSize: 0.1 });
                    }
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label htmlFor="ws-spread" className="block text-slate-600 mb-1">
                  Spread
                </label>
                <input
                  id="ws-spread"
                  type="number"
                  min={0}
                  step={0.1}
                  value={config.spreadPips}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) {
                      onUpdateConfig({ spreadPips: Math.max(0, v) });
                    }
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="ws-comm" className="block text-slate-600 mb-1">
                  Comm
                </label>
                <input
                  id="ws-comm"
                  type="number"
                  min={0}
                  step={0.5}
                  value={config.commissionPerLot}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) {
                      onUpdateConfig({ commissionPerLot: Math.max(0, v) });
                    }
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="ws-slip" className="block text-slate-600 mb-1">
                  Slip
                </label>
                <input
                  id="ws-slip"
                  type="number"
                  min={0}
                  step={0.1}
                  value={config.slippagePips}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) {
                      onUpdateConfig({ slippagePips: Math.max(0, v) });
                    }
                  }}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2 py-1.5 text-slate-900 font-mono tabular-nums"
                />
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-bold uppercase tracking-wider text-slate-800">
                EA Inputs ({activeStrategy.params.length})
              </div>
              {activeStrategy.params.length > 0 && (
                <button
                  type="button"
                  onClick={onResetParamsToDefaults}
                  className="text-[11px] font-medium text-sky-700 hover:text-sky-900 cursor-pointer"
                >
                  Defaults
                </button>
              )}
            </div>
            {activeStrategy.params.length === 0 ? (
              <p className="text-xs text-slate-500">
                No input parameters declared in this EA.
              </p>
            ) : (
              activeStrategy.params.map((p) => {
                const val =
                  config.params[p.key] !== undefined ? config.params[p.key] : p.defaultValue;
                return (
                  <div key={p.key} className="flex items-center justify-between gap-2 text-xs">
                    <label
                      htmlFor={`ws-param-${p.key}`}
                      className="text-slate-600 truncate"
                      title={p.key}
                    >
                      {p.label}
                    </label>
                    {p.type === 'bool' ? (
                      <input
                        id={`ws-param-${p.key}`}
                        type="checkbox"
                        checked={Boolean(val)}
                        onChange={(e) => onUpdateParam(p.key, e.target.checked)}
                        className="h-4 w-4 accent-sky-600"
                      />
                    ) : p.type === 'string' ? (
                      <input
                        id={`ws-param-${p.key}`}
                        type="text"
                        value={String(val)}
                        onChange={(e) => onUpdateParam(p.key, e.target.value)}
                        className="w-24 bg-slate-50 border border-slate-300 rounded-md px-2 py-1 font-mono text-slate-900"
                      />
                    ) : (
                      <input
                        id={`ws-param-${p.key}`}
                        type="number"
                        value={Number(val)}
                        step={p.step ?? 1}
                        min={p.min}
                        max={p.max}
                        onChange={(e) => {
                          const num = parseFloat(e.target.value);
                          if (Number.isFinite(num)) onUpdateParam(p.key, num);
                        }}
                        className="w-20 bg-slate-50 border border-slate-300 rounded-md px-2 py-1 font-mono tabular-nums text-right text-slate-900"
                      />
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
