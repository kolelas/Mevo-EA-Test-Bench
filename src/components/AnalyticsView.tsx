import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileBarChart2,
  ShieldAlert,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  BacktestResult,
  DatasetInfo,
  StrategyDefinition,
  TickRecord,
  WalkForwardReport,
} from '../types/quant';
import { exportReportCsv, exportReportHtml } from '../engine/backtestEngine';
import { downloadTextFile, exportReportJson } from '../engine/reportExports';
import { axesConfigToOptimisationAxes, buildGenericAxesConfig } from '../engine/genericOptimiser';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';
import {
  buildFullMt5ReportFromBacktest,
  buildNonTechnicalSummary,
  FullMt5ReportModel,
} from '../engine/mt5ReportSummary';
import { PRESET_DATASETS } from '../engine/presets';
import { classifyBarRegimes } from '../engine/regimes';
import { generateMt5SetFile } from '../engine/strategyImport';
import { runWalkForwardValidation } from '../engine/walkForward';
import { D3EquityChart } from './D3EquityChart';
import { MonteCarloPanel } from './MonteCarloPanel';
import { Mt5FullReportView } from './Mt5FullReportView';

interface AnalyticsViewProps {
  result: BacktestResult | null;
  recentResults?: BacktestResult[];
  strategy?: StrategyDefinition;
  dataset?: DatasetInfo;
  activeTicks?: TickRecord[];
  onSelectResult?: (result: BacktestResult) => void;
  onImportMt5Report?: (html: string) => Promise<{ ok: boolean; message: string }>;
  onGoToWorkspace: () => void;
}

type AudienceMode = 'simple' | 'technical';

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  result,
  recentResults = [],
  strategy,
  dataset,
  activeTicks,
  onSelectResult,
  onImportMt5Report,
  onGoToWorkspace,
}) => {
  const [audienceMode, setAudienceMode] = useState<AudienceMode>('simple');
  const [wfMode, setWfMode] = useState<'rolling' | 'anchored'>('rolling');
  const [wfReport, setWfReport] = useState<WalkForwardReport | null>(null);
  const [importStatus, setImportStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const mt5ReportInputRef = useRef<HTMLInputElement>(null);

  const selectedResult = result || recentResults[0] || null;

  useEffect(() => {
    setWfReport(null);
  }, [selectedResult?.id, strategy?.id]);

  const handleMt5ReportUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !onImportMt5Report) return;
    if (file.size === 0) {
      setImportStatus({ ok: false, text: `${file.name}: File is empty.` });
      e.target.value = '';
      return;
    }
    const html = await file.text();
    const res = await onImportMt5Report(html);
    setImportStatus({ ok: res.ok, text: `${file.name}: ${res.message}` });
    e.target.value = '';
  };

  const activeReport: FullMt5ReportModel | null = useMemo(() => {
    if (!selectedResult) return null;
    return buildFullMt5ReportFromBacktest(selectedResult);
  }, [selectedResult]);

  const handleRunWalkForward = (modeOverride?: 'rolling' | 'anchored') => {
    if (!selectedResult || !strategy || !activeTicks || activeTicks.length < 120) return;
    const targetMode = modeOverride ?? wfMode;
    const targetDs =
      dataset ||
      PRESET_DATASETS.find((d) => d.symbol === selectedResult.config.symbol) ||
      PRESET_DATASETS[0];
    const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strategy, 'standard')).slice(0, 4);
    const report = runWalkForwardValidation(
      strategy,
      targetDs,
      activeTicks,
      selectedResult.config,
      axes,
      {
        mode: targetMode,
        foldCount: 3,
        holdoutPct: 15,
        maxCombinationsPerFold: 24,
      }
    );
    setWfReport(report);
  };

  const simpleSummary = useMemo(
    () => (activeReport ? buildNonTechnicalSummary(activeReport) : null),
    [activeReport]
  );

  const causalTradeRegimes = useMemo(() => {
    if (!selectedResult || selectedResult.bars.length === 0 || selectedResult.trades.length === 0)
      return undefined;
    const { barRegimes } = classifyBarRegimes(selectedResult.bars);
    return selectedResult.trades.map(
      (t) => barRegimes[Math.max(0, Math.min(barRegimes.length - 1, t.entryBarIndex))] || 'ranging_low_vol'
    );
  }, [selectedResult]);

  if (!selectedResult || !activeReport || !simpleSummary) {
    return (
      <div className="p-4 sm:p-6 space-y-5 text-slate-900">
        <div className="card-white-bento rounded-2xl p-8 text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-600">
            <FileBarChart2 className="w-6 h-6" />
          </div>
          <div className="space-y-1.5 max-w-lg mx-auto">
            <h2 className="text-lg font-bold text-slate-900">
              No Completed Backtest or MT5 Report Available
            </h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              Analytics displays metrics strictly from real completed backtests or uploaded MetaTrader 5 HTML reports. Run a backtest in Workspace or import an MT5 report to inspect performance and Monte Carlo statistics.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={onGoToWorkspace}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-full cursor-pointer"
            >
              <span>Open Backtest Workspace</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            {onImportMt5Report && (
              <>
                <input
                  ref={mt5ReportInputRef}
                  type="file"
                  accept=".htm,.html"
                  onChange={handleMt5ReportUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => mt5ReportInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-full cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 text-sky-600" />
                  <span>Import MT5 Report (.html)</span>
                </button>
              </>
            )}
          </div>
          {importStatus && (
            <div
              className={`max-w-lg mx-auto rounded-xl px-4 py-2.5 text-xs border flex items-center gap-2 ${
                importStatus.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <span>{importStatus.text}</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  const resultForDisplay = selectedResult;
  const weekdayMaxAbs = Math.max(
    1,
    ...activeReport.byWeekday
      .filter((d) => d.entries > 0)
      .map((d) => Math.abs(d.netProfit))
  );

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Header with Audience Toggle (Simple vs Technical) & Completed Run Selector */}
      <div className="card-white-bento rounded-2xl p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-bold text-slate-900">
            {audienceMode === 'simple'
              ? `Plain-English Strategy Summary — ${activeReport.sourceLabel}`
              : `Technical MT5 Performance Report — ${activeReport.sourceLabel}`}
          </h2>
          <div className="text-xs text-slate-600 flex flex-wrap items-center gap-2">
            <span>{resultForDisplay.engineVersion}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono font-medium text-slate-800">
              {resultForDisplay.config.symbol} {resultForDisplay.config.timeframe}
            </span>
            <span aria-hidden="true">·</span>
            <span>{resultForDisplay.config.dateFrom} → {resultForDisplay.config.dateTo}</span>
            <span aria-hidden="true">·</span>
            <span>Modelling: {getModellingLabel(resolveModellingMode(resultForDisplay.config))}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{resultForDisplay.dataQuality.provider}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 min-w-0 max-w-full">
          {/* Audience Mode Segmented Control */}
          <div
            className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-2xl sm:rounded-full text-xs max-w-full"
            role="group"
            aria-label="Report complexity mode"
          >
            <button
              type="button"
              onClick={() => setAudienceMode('simple')}
              className={`px-3 py-1.5 rounded-full font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                audienceMode === 'simple'
                  ? 'bg-[#0F233C] text-cyan-300'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              First-Time Summary (Simple)
            </button>
            <button
              type="button"
              onClick={() => setAudienceMode('technical')}
              className={`px-3 py-1.5 rounded-full font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                audienceMode === 'technical'
                  ? 'bg-[#0F233C] text-cyan-300'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Technical Report (Advanced)
            </button>
          </div>

          {/* Persisted Record Switcher */}
          {recentResults.length > 0 && onSelectResult ? (
            <select
              aria-label="Select persisted backtest record"
              value={resultForDisplay.id}
              onChange={(e) => {
                const chosen = recentResults.find((r) => r.id === e.target.value);
                if (chosen) onSelectResult(chosen);
              }}
              className="bg-white border border-slate-300 rounded-full px-3 py-1.5 text-xs text-slate-800 max-w-xs truncate cursor-pointer"
            >
              {recentResults.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.config.strategyName} · {r.config.symbol} {r.config.timeframe} (
                  {r.analytics.netProfit >= 0 ? '+' : '-'}${Math.abs(r.analytics.netProfit).toFixed(2)})
                </option>
              ))}
            </select>
          ) : (
            <button
              type="button"
              onClick={onGoToWorkspace}
              className="px-3 py-1.5 text-xs text-slate-600 hover:text-slate-900 bg-slate-100 border border-slate-200 rounded-full whitespace-nowrap cursor-pointer"
            >
              Run New Test
            </button>
          )}

          {onImportMt5Report && (
            <>
              <input
                ref={mt5ReportInputRef}
                type="file"
                accept=".htm,.html"
                onChange={handleMt5ReportUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => mt5ReportInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-full whitespace-nowrap cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-sky-600" />
                <span>Import MT5 Report</span>
              </button>
            </>
          )}

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const c = resultForDisplay.config;
                const fallbackStrat: StrategyDefinition = strategy || {
                  id: c.strategyId,
                  name: c.strategyName,
                  engine: c.engine,
                  version: '1.0',
                  description: '',
                  code: '',
                  params: Object.entries(c.params).map(([key, value]) => ({
                    key,
                    label: key,
                    type:
                      typeof value === 'boolean'
                        ? 'bool'
                        : typeof value === 'string'
                          ? 'string'
                          : Number.isInteger(value)
                            ? 'int'
                            : 'float',
                    defaultValue: value,
                    value,
                  })),
                  compiledValid: true,
                  diagnostics: [],
                };
                const setContent = generateMt5SetFile(fallbackStrat, c, resultForDisplay);
                const safeName = c.strategyName.replace(/[^a-zA-Z0-9_-]+/g, '_');
                downloadTextFile(setContent, `${safeName}_${c.symbol}.set`, 'text/plain');
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>.set</span>
            </button>
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  exportReportCsv(resultForDisplay),
                  `${resultForDisplay.config.symbol}_${resultForDisplay.config.timeframe}_analytics.csv`,
                  'text/csv;charset=utf-8'
                )
              }
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  exportReportJson(resultForDisplay),
                  `${resultForDisplay.config.symbol}_${resultForDisplay.config.timeframe}_analytics.json`,
                  'application/json'
                )
              }
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>JSON</span>
            </button>
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  exportReportHtml(resultForDisplay),
                  `${resultForDisplay.config.symbol}_report.html`,
                  'text/html'
                )
              }
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-full whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>HTML</span>
            </button>
          </div>
        </div>
      </div>

      {importStatus && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs border flex items-center gap-2 ${
            importStatus.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          {importStatus.ok ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          )}
          <span>{importStatus.text}</span>
        </div>
      )}

      {/* MODE 1: FIRST-TIME NON-TECHNICAL SUMMARY */}
      {audienceMode === 'simple' ? (
        <div className="space-y-5">
          {/* Dark Midnight Spotlight Verdict Banner (Matching Panel 3 dark accent hero card) */}
          <section className="card-spotlight-navy rounded-2xl p-6 text-white flex flex-col lg:flex-row lg:items-center justify-between gap-6">
            <div className="space-y-2.5 max-w-3xl">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-teal-300">
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{simpleSummary.verdictBadge}</span>
                </span>
                <span className="opacity-40" aria-hidden="true">·</span>
                <span className="text-slate-200">
                  Risk Level:{' '}
                  <strong
                    className={
                      simpleSummary.riskRating === 'Low'
                        ? 'text-teal-300'
                        : simpleSummary.riskRating === 'Moderate'
                          ? 'text-amber-300'
                          : 'text-rose-400'
                    }
                  >
                    {simpleSummary.riskRating}
                  </strong>
                </span>
                <span className="opacity-40" aria-hidden="true">·</span>
                <span className="text-slate-300">
                  Test Reliability: <strong className="text-cyan-300">{activeReport.historyQualityPct}%</strong>
                </span>
              </div>

              <h3 className="text-xl font-bold tracking-tight text-white">
                {simpleSummary.verdictHeadline}
              </h3>
              <p className="text-sm text-slate-300 leading-relaxed">
                {simpleSummary.verdictSubtext}
              </p>
            </div>

            <div className="flex flex-col sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-end gap-2.5 shrink-0">
              <div className="bg-white/[0.06] border border-cyan-400/20 rounded-xl px-4 py-3 text-right">
                <div className="text-[11px] text-slate-300">Starting Balance → Final Balance</div>
                <div className="text-sm font-mono tabular-nums font-bold text-white mt-0.5">
                  ${activeReport.initialDeposit.toLocaleString()} →{' '}
                  <span
                    className={
                      simpleSummary.endingBalance >= activeReport.initialDeposit
                        ? 'text-teal-300'
                        : 'text-rose-400'
                    }
                  >
                    $
                    {simpleSummary.endingBalance.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAudienceMode('technical')}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full whitespace-nowrap cursor-pointer"
              >
                <FileBarChart2 className="w-3.5 h-3.5" />
                <span>Go Technical (Advanced Metrics &amp; Charts)</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </section>

          {/* 4 White Bento Plain-English Answer Cards */}
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {simpleSummary.cards.map((card) => (
              <div
                key={card.id}
                className="card-white-bento rounded-2xl p-5 space-y-2"
              >
                <div className="text-xs font-semibold text-slate-500">{card.title}</div>
                <div
                  className={`text-lg font-bold font-mono tabular-nums ${
                    card.tone === 'positive'
                      ? 'text-emerald-700'
                      : card.tone === 'caution'
                        ? 'text-amber-600'
                        : 'text-slate-900'
                  }`}
                >
                  {card.headline}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">{card.explanation}</p>
              </div>
            ))}
          </section>

          {/* White Bento Breakdown Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <section className="card-white-bento rounded-2xl p-5 space-y-4">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Which Days Made vs Lost Money?
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Net profit by day of week (profits minus losses).
                </p>
              </div>
              <div className="space-y-3">
                {activeReport.byWeekday
                  .filter((d) => d.entries > 0)
                  .map((d) => {
                    const widthPct = Math.max(
                      6,
                      Math.round((Math.abs(d.netProfit) / weekdayMaxAbs) * 100)
                    );
                    const isPos = d.netProfit >= 0;
                    return (
                      <div key={d.label} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-slate-800 font-semibold">
                            {d.label}{' '}
                            <span className="text-slate-500 font-normal">
                              ({d.entries} trades)
                            </span>
                          </span>
                          <span
                            className={`font-mono tabular-nums font-bold ${
                              isPos ? 'text-emerald-700' : 'text-rose-600'
                            }`}
                          >
                            {isPos ? '+' : '-'}${Math.abs(d.netProfit).toFixed(0)}
                          </span>
                        </div>
                        <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full ${
                              isPos ? 'bg-teal-500' : 'bg-rose-500'
                            }`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
              </div>
            </section>

            <section className="card-white-bento rounded-2xl p-5 space-y-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <h3 className="text-sm font-bold text-slate-900">What Worked Well</h3>
              </div>
              <ul className="space-y-3 text-xs text-slate-700 leading-relaxed">
                {simpleSummary.strengths.map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <span className="text-emerald-600 font-bold mt-0.5">+</span>
                    <span>{item}</span>
                  </li>
                ))}
                <li className="flex items-start gap-2">
                  <span className="text-emerald-600 font-bold mt-0.5">+</span>
                  <span>
                    {simpleSummary.bestMonth.label} was the strongest month (+$
                    {simpleSummary.bestMonth.netProfit.toFixed(0)} net), and{' '}
                    {simpleSummary.bestHour.label}:00 UTC was the most profitable hour.
                  </span>
                </li>
              </ul>
            </section>

            <section className="card-white-bento rounded-2xl p-5 space-y-3">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
                <h3 className="text-sm font-bold text-slate-900">
                  Before Trading Real Money
                </h3>
              </div>
              <ul className="space-y-3 text-xs text-slate-700 leading-relaxed">
                {simpleSummary.watchOuts.map((item, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      ) : (
        /* MODE 2: ADVANCED TECHNICAL MT5 REPORT */
        <div className="space-y-5">
          <Mt5FullReportView report={activeReport} />

          <>
              <section className="card-white-bento rounded-2xl p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-900">
                    Cumulative Profit Curve &amp; Trade Events
                  </h3>
                  <span className="text-xs text-slate-600 font-mono tabular-nums">
                    Starting Capital: ${resultForDisplay.config.initialCapital.toLocaleString()} ·{' '}
                    {resultForDisplay.trades.length} Closed Trades
                  </span>
                </div>
                <D3EquityChart
                  points={resultForDisplay.equityCurve}
                  trades={resultForDisplay.trades}
                  initialCapital={resultForDisplay.config.initialCapital}
                  pipSize={
                    dataset?.pipSize ??
                    PRESET_DATASETS.find((d) => d.symbol === resultForDisplay.config.symbol)?.pipSize ??
                    0.0001
                  }
                  height={330}
                  theme="light"
                />
              </section>

              {/* Agent 6 Statistical Audit */}
              {resultForDisplay.analytics.advancedStats && (
                <section className="card-white-bento rounded-2xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Agent 6 — Statistical &amp; Risk-Adjusted Edge Audit
                      </h3>
                      <p className="text-xs text-slate-500">
                        Bar-level annualized risk metrics, distribution moments, Bayesian win-rate CI, and Deflated Sharpe Ratio.
                      </p>
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                        resultForDisplay.analytics.advancedStats.sampleSizeAdequacy === 'adequate'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : resultForDisplay.analytics.advancedStats.sampleSizeAdequacy === 'marginal'
                            ? 'bg-amber-50 border-amber-200 text-amber-800'
                            : 'bg-rose-50 border-rose-200 text-rose-800'
                      }`}
                    >
                      Sample Adequacy: {resultForDisplay.analytics.advancedStats.sampleSizeAdequacy.toUpperCase()} ({resultForDisplay.analytics.totalTrades} trades)
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 text-xs">
                    {[
                      {
                        label: 'Bar Sharpe / Sortino',
                        val: `${resultForDisplay.analytics.advancedStats.sharpeBarAnnualized.toFixed(2)} / ${resultForDisplay.analytics.advancedStats.sortinoBarAnnualized.toFixed(2)}`,
                      },
                      {
                        label: 'Deflated Sharpe (DSR)',
                        val: `${(resultForDisplay.analytics.advancedStats.deflatedSharpeRatio * 100).toFixed(1)}%`,
                      },
                      {
                        label: 'Calmar / Ulcer Idx',
                        val: `${resultForDisplay.analytics.advancedStats.calmarRatio.toFixed(2)} / ${resultForDisplay.analytics.advancedStats.ulcerIndex.toFixed(2)}`,
                      },
                      {
                        label: 'Skew / Excess Kurt',
                        val: `${resultForDisplay.analytics.advancedStats.skewness.toFixed(2)} / ${resultForDisplay.analytics.advancedStats.excessKurtosis.toFixed(2)}`,
                      },
                      {
                        label: 't-Stat / p-Value',
                        val: `${resultForDisplay.analytics.advancedStats.tStatistic.toFixed(2)} / ${resultForDisplay.analytics.advancedStats.pValueApprox.toFixed(3)}`,
                      },
                      {
                        label: 'Bayesian Win 95% CI',
                        val: `${resultForDisplay.analytics.advancedStats.bayesianWinRateCi95[0].toFixed(1)}–${resultForDisplay.analytics.advancedStats.bayesianWinRateCi95[1].toFixed(1)}%`,
                      },
                      {
                        label: 'Avg MAE / MFE ($)',
                        val: `-$${resultForDisplay.analytics.advancedStats.avgMaeUsd.toFixed(2)} / +$${resultForDisplay.analytics.advancedStats.avgMfeUsd.toFixed(2)}`,
                      },
                      {
                        label: 'Lag-1 Autocorr',
                        val: resultForDisplay.analytics.advancedStats.tradeAutocorrelationLag1.toFixed(3),
                      },
                      {
                        label: 'Excl. Top Outlier Net',
                        val: `$${resultForDisplay.analytics.advancedStats.outlierRemovedNetProfit.toFixed(2)}`,
                      },
                      {
                        label: 'Equity Fit R²',
                        val: resultForDisplay.analytics.advancedStats.returnConsistencyR2.toFixed(3),
                      },
                      {
                        label: 'Total Swaps ($)',
                        val: `$${resultForDisplay.analytics.totalSwapCost.toFixed(2)}`,
                      },
                      {
                        label: 'Stop-Out Events',
                        val: String(resultForDisplay.analytics.gridExposure?.stopOutEvents ?? 0),
                      },
                      {
                        label: 'HAC t-Stat / p-Val',
                        val:
                          resultForDisplay.analytics.advancedStats.hacTStatistic !== undefined
                            ? `${resultForDisplay.analytics.advancedStats.hacTStatistic.toFixed(2)} / ${(resultForDisplay.analytics.advancedStats.hacPValueApprox ?? 1).toFixed(3)}`
                            : 'N/A',
                      },
                      {
                        label: 'DSR Variance Source',
                        val: `${resultForDisplay.analytics.advancedStats.dsrTrialVarianceSource || 'single_run'} (${(resultForDisplay.analytics.advancedStats.dsrTrialVarianceUsed ?? 0).toFixed(4)})`,
                      },
                      {
                        label: 'Bar Step / Missing Gaps',
                        val: resultForDisplay.analytics.advancedStats.timestampSpacing
                          ? `${Math.round(resultForDisplay.analytics.advancedStats.timestampSpacing.medianStepMs / 60_000)}m / ${resultForDisplay.analytics.advancedStats.timestampSpacing.missingBarIntervals}`
                          : 'N/A',
                      },
                      {
                        label: 'CSCV PBO',
                        val:
                          resultForDisplay.analytics.advancedStats.pboEstimatePct !== null
                            ? `${resultForDisplay.analytics.advancedStats.pboEstimatePct.toFixed(1)}%`
                            : 'Run Sweep',
                      },
                    ].map((item) => (
                      <div key={item.label} className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                        <div className="text-[11px] text-slate-500">{item.label}</div>
                        <div className="font-mono tabular-nums font-bold text-slate-900 mt-0.5 truncate" title={item.val}>
                          {item.val}
                        </div>
                      </div>
                    ))}
                  </div>

                  {resultForDisplay.analytics.metricValidity &&
                    resultForDisplay.analytics.metricValidity.undefinedReasons.length > 0 && (
                      <div className="text-[11px] bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-900">
                        <div className="font-bold mb-1">Bounded / Undefined Metric Disclosures</div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {resultForDisplay.analytics.metricValidity.undefinedReasons.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                  {resultForDisplay.dataQuality.summary && (
                    <div className="text-[11px] bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-slate-700 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-slate-800">
                          Simulation Input Data Quality Audit
                        </span>
                        <span className="font-mono text-slate-500">
                          Fingerprint: {resultForDisplay.dataQuality.summary.fingerprint}
                        </span>
                      </div>
                      <div className="font-mono tabular-nums text-slate-600">
                        Received {resultForDisplay.dataQuality.summary.recordsReceived.toLocaleString()} · Accepted{' '}
                        {resultForDisplay.dataQuality.summary.recordsAccepted.toLocaleString()} · Rejected{' '}
                        {resultForDisplay.dataQuality.summary.recordsRejected.toLocaleString()} · Normalized{' '}
                        {resultForDisplay.dataQuality.summary.recordsNormalized.toLocaleString()} · Gaps{' '}
                        {resultForDisplay.dataQuality.gapsDetected}
                      </div>
                      {resultForDisplay.dataQuality.summary.validationWarnings.length > 0 && (
                        <ul className="list-disc list-inside text-slate-600 space-y-0.5">
                          {resultForDisplay.dataQuality.summary.validationWarnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {resultForDisplay.analytics.advancedStats.descriptiveVsValidatedNotes && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-slate-600">
                      <div>
                        <div className="font-bold text-slate-800 mb-1">
                          Descriptive Historical Diagnostics (Full-Window)
                        </div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {resultForDisplay.analytics.advancedStats.descriptiveVsValidatedNotes.descriptive.map((n, i) => (
                            <li key={i}>{n}</li>
                          ))}
                        </ul>
                      </div>
                      <div>
                        <div className="font-bold text-slate-800 mb-1">
                          Validated / Multiple-Testing Adjustments
                        </div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {resultForDisplay.analytics.advancedStats.descriptiveVsValidatedNotes.validated.map((n, i) => (
                            <li key={i}>{n}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* Objective Market Regime Breakdown */}
              {resultForDisplay.analytics.regimeAnalysis && (
                <section className="card-white-bento rounded-2xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Historical Market Regime Classification (Descriptive)
                      </h3>
                      <p className="text-xs text-slate-500">
                        {resultForDisplay.analytics.regimeAnalysis.disclaimer}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Hurst H: {resultForDisplay.analytics.regimeAnalysis.hurstExponent.toFixed(2)}
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Avg ADX: {resultForDisplay.analytics.regimeAnalysis.avgAdx.toFixed(1)}
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Vol Cluster: {resultForDisplay.analytics.regimeAnalysis.volatilityClusteringScore.toFixed(2)}
                      </span>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 text-slate-600 bg-slate-50">
                          <th className="py-2 px-3 font-semibold">Regime</th>
                          <th className="py-2 px-3 font-semibold text-right">Bar Share</th>
                          <th className="py-2 px-3 font-semibold text-right">Trades</th>
                          <th className="py-2 px-3 font-semibold text-right">Win %</th>
                          <th className="py-2 px-3 font-semibold text-right">Profit Factor</th>
                          <th className="py-2 px-3 font-semibold text-right">Net PnL</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                        {resultForDisplay.analytics.regimeAnalysis.breakdowns.map((row) => (
                          <tr key={row.regime}>
                            <td className="py-2 px-3 font-sans font-semibold text-slate-800">
                              {row.label}
                            </td>
                            <td className="py-2 px-3 text-right text-slate-600">
                              {row.barSharePct.toFixed(1)}% ({row.barCount})
                            </td>
                            <td className="py-2 px-3 text-right text-slate-800">{row.trades}</td>
                            <td className="py-2 px-3 text-right text-slate-800">
                              {row.winRate.toFixed(1)}%
                            </td>
                            <td className="py-2 px-3 text-right text-slate-800">
                              {row.profitFactor.toFixed(2)}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-bold ${
                                row.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                              }`}
                            >
                              {row.netProfit >= 0 ? '+' : '-'}${Math.abs(row.netProfit).toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* Chronological Walk-Forward Validation (Zero-Leakage Anchored / Rolling) */}
              <section className="card-white-bento rounded-2xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      Chronological Walk-Forward Validation (Zero Future Leakage)
                    </h3>
                    <p className="text-xs text-slate-500">
                      Splits history into training folds (optimize params strictly on past ticks) + untouched out-of-sample test &amp; holdout slices.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <div className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-full">
                      {(['rolling', 'anchored'] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            setWfMode(m);
                            if (wfReport) handleRunWalkForward(m);
                          }}
                          className={`px-3 py-1 rounded-full font-semibold capitalize cursor-pointer ${
                            wfMode === m
                              ? 'bg-[#0F233C] text-cyan-300'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={!strategy || !activeTicks || activeTicks.length < 120}
                      onClick={() => handleRunWalkForward()}
                      className="px-4 py-1.5 rounded-full text-xs font-semibold text-white bg-sky-700 hover:bg-sky-600 disabled:opacity-45 cursor-pointer"
                    >
                      Run 3-Fold Walk-Forward Audit
                    </button>
                  </div>
                </div>

                {!wfReport ? (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                    <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-slate-600">Baseline IS Split (70%)</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900">
                        ${resultForDisplay.analytics.walkForward.inSampleNetProfit.toFixed(2)} ·{' '}
                        {resultForDisplay.analytics.walkForward.inSampleSharpe.toFixed(2)} SR
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-slate-600">Baseline OOS Split (30%)</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900">
                        ${resultForDisplay.analytics.walkForward.outOfSampleNetProfit.toFixed(2)} ·{' '}
                        {resultForDisplay.analytics.walkForward.outOfSampleSharpe.toFixed(2)} SR
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-slate-600">Look-Ahead Risk</span>
                      <span className="font-bold text-sky-700">
                        {resultForDisplay.analytics.walkForward.repaintingRisk.toUpperCase()}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-3 text-xs font-mono">
                      <span
                        className={`px-2.5 py-1 rounded-full font-semibold ${
                          wfReport.status === 'OK' && wfReport.zeroLeakageVerified
                            ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                            : 'bg-rose-50 text-rose-800 border border-rose-200'
                        }`}
                      >
                        {wfReport.status === 'INSUFFICIENT_DATA'
                          ? 'INSUFFICIENT DATA FOR WALK-FORWARD'
                          : wfReport.zeroLeakageVerified
                            ? 'ZERO LEAKAGE VERIFIED (trainEndTs < testStartTs)'
                            : 'CHRONOLOGICAL OVERLAP WARNING'}
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-800">
                        Param Stability: {wfReport.parameterStabilityScore.toFixed(1)}%
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-800">
                        Combined OOS: ${wfReport.combinedOosNetProfit.toFixed(2)} ({wfReport.combinedOosTrades} trades)
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-sky-50 border border-sky-200 text-sky-800">
                        Untouched Holdout ({wfReport.holdoutFrom}→{wfReport.holdoutTo}): $
                        {wfReport.holdoutNetProfit.toFixed(2)} ({wfReport.holdoutTrades} trades)
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs font-mono tabular-nums">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-600 bg-slate-50">
                            <th className="py-2 px-3">Fold</th>
                            <th className="py-2 px-3">Train Window</th>
                            <th className="py-2 px-3">OOS Test Window</th>
                            <th className="py-2 px-3 text-right">Warmup Bars</th>
                            <th className="py-2 px-3 text-right">Train Net</th>
                            <th className="py-2 px-3 text-right">OOS Trades</th>
                            <th className="py-2 px-3 text-right">OOS Sharpe</th>
                            <th className="py-2 px-3 text-right">OOS Max DD</th>
                            <th className="py-2 px-3 text-right">OOS Net</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {wfReport.folds.map((f) => (
                            <tr key={f.foldIndex}>
                              <td className="py-2 px-3 font-bold text-slate-900">#{f.foldIndex}</td>
                              <td className="py-2 px-3 text-slate-600">
                                {f.trainFrom} → {f.trainTo}
                              </td>
                              <td className="py-2 px-3 text-slate-800">
                                {f.testFrom} → {f.testTo}
                              </td>
                              <td className="py-2 px-3 text-right text-slate-500">
                                {f.warmupBarsUsed ?? 0}
                              </td>
                              <td className="py-2 px-3 text-right text-slate-700">
                                ${f.trainNetProfit.toFixed(2)}
                              </td>
                              <td className="py-2 px-3 text-right text-slate-700">{f.testTrades}</td>
                              <td className="py-2 px-3 text-right text-slate-700">
                                {f.testSharpe.toFixed(2)}
                              </td>
                              <td className="py-2 px-3 text-right text-rose-600">
                                -{f.testMaxDrawdownPct.toFixed(2)}%
                              </td>
                              <td
                                className={`py-2 px-3 text-right font-bold ${
                                  f.testNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                }`}
                              >
                                {f.testNetProfit >= 0 ? '+' : '-'}${Math.abs(f.testNetProfit).toFixed(2)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <p className="text-[11px] text-slate-500">{wfReport.methodologyNote}</p>
                  </div>
                )}
              </section>

              <MonteCarloPanel
                trades={resultForDisplay.trades}
                initialCapital={resultForDisplay.config.initialCapital}
                tradeRegimes={causalTradeRegimes}
                title={`Monte Carlo Stress & Probability Simulation — ${resultForDisplay.config.strategyName}`}
                subtitle={`Simulating ${resultForDisplay.trades.length} closed trades across ${resultForDisplay.config.symbol} ${resultForDisplay.config.timeframe} with 7 resampling/stress modes.`}
              />
          </>
        </div>
      )}
    </div>
  );
};
