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
import { axesConfigToOptimisationAxes, buildGenericAxesConfig } from '../engine/genericOptimiser';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';
import {
  buildFullMt5ReportFromBacktest,
  buildNonTechnicalSummary,
  EXACT_MT5_UPLOADED_REPORT,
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
  strategy?: StrategyDefinition;
  dataset?: DatasetInfo;
  activeTicks?: TickRecord[];
  preferBenchmarkReport?: boolean;
  onImportMt5Report?: (html: string) => Promise<{ ok: boolean; message: string }>;
  onGoToWorkspace: () => void;
}

type AudienceMode = 'simple' | 'technical';
type ReportSource = 'uploaded_mt5' | 'active_backtest';

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  result,
  strategy,
  dataset,
  activeTicks,
  preferBenchmarkReport = true,
  onImportMt5Report,
  onGoToWorkspace,
}) => {
  const [audienceMode, setAudienceMode] = useState<AudienceMode>('simple');
  const [reportSource, setReportSource] = useState<ReportSource>(
    preferBenchmarkReport || !result ? 'uploaded_mt5' : 'active_backtest'
  );
  const [wfMode, setWfMode] = useState<'rolling' | 'anchored'>('rolling');
  const [wfReport, setWfReport] = useState<WalkForwardReport | null>(null);
  const [importStatus, setImportStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const mt5ReportInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setWfReport(null);
  }, [result?.id, strategy?.id]);

  useEffect(() => {
    if (!preferBenchmarkReport && result) {
      setReportSource('active_backtest');
    } else if (preferBenchmarkReport) {
      setReportSource('uploaded_mt5');
    }
  }, [preferBenchmarkReport, result?.id]);

  const handleMt5ReportUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !onImportMt5Report) return;
    const html = await file.text();
    const res = await onImportMt5Report(html);
    setImportStatus({ ok: res.ok, text: `${file.name}: ${res.message}` });
    if (res.ok) {
      setReportSource('active_backtest');
    }
    e.target.value = '';
  };

  const effectiveSource: ReportSource =
    reportSource === 'active_backtest' && result ? 'active_backtest' : 'uploaded_mt5';

  const activeReport: FullMt5ReportModel = useMemo(() => {
    if (effectiveSource === 'active_backtest' && result) {
      return buildFullMt5ReportFromBacktest(result);
    }
    return EXACT_MT5_UPLOADED_REPORT;
  }, [effectiveSource, result]);

  const handleRunWalkForward = (modeOverride?: 'rolling' | 'anchored') => {
    if (!result || !strategy || !activeTicks || activeTicks.length < 120) return;
    const targetMode = modeOverride ?? wfMode;
    const targetDs =
      dataset ||
      PRESET_DATASETS.find((d) => d.symbol === result.config.symbol) ||
      PRESET_DATASETS[0];
    const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strategy, 'standard')).slice(0, 4);
    const report = runWalkForwardValidation(
      strategy,
      targetDs,
      activeTicks,
      result.config,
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
    () => buildNonTechnicalSummary(activeReport),
    [activeReport]
  );

  const causalTradeRegimes = useMemo(() => {
    if (!result || result.bars.length === 0 || result.trades.length === 0) return undefined;
    const { barRegimes } = classifyBarRegimes(result.bars);
    return result.trades.map(
      (t) => barRegimes[Math.max(0, Math.min(barRegimes.length - 1, t.entryBarIndex))] || 'ranging_low_vol'
    );
  }, [result]);

  const triggerDownload = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const weekdayMaxAbs = Math.max(
    1,
    ...activeReport.byWeekday
      .filter((d) => d.entries > 0)
      .map((d) => Math.abs(d.netProfit))
  );

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Header with Audience Toggle (Simple vs Technical) & Report Source Switcher */}
      <div className="card-white-bento rounded-2xl p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-bold text-slate-900">
            {audienceMode === 'simple'
              ? `Plain-English Strategy Summary — ${activeReport.sourceLabel}`
              : `Technical MT5 Performance Report — ${activeReport.sourceLabel}`}
          </h2>
          <div className="text-xs text-slate-600 flex flex-wrap items-center gap-2">
            {effectiveSource === 'active_backtest' && result ? (
              <>
                <span>{result.engineVersion}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono font-medium text-slate-800">
                  {result.config.symbol} {result.config.timeframe}
                </span>
                <span aria-hidden="true">·</span>
                <span>Modelling: {getModellingLabel(resolveModellingMode(result.config))}</span>
              </>
            ) : (
              <>
                <span>History Quality {activeReport.historyQualityPct}%</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {activeReport.bars.toLocaleString()} bars
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {activeReport.ticks.toLocaleString()} ticks
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {activeReport.totalTrades} trades ({activeReport.totalDeals} deals)
                </span>
              </>
            )}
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

          {/* Report Source Selector */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-2xl sm:rounded-full text-xs max-w-full">
            <button
              type="button"
              onClick={() => setReportSource('uploaded_mt5')}
              className={`px-3 py-1.5 rounded-full transition-colors whitespace-nowrap cursor-pointer ${
                effectiveSource === 'uploaded_mt5'
                  ? 'bg-white text-emerald-700 font-semibold shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Uploaded MT5 Report (+$6,081.63)
            </button>
            {result ? (
              <button
                type="button"
                onClick={() => setReportSource('active_backtest')}
                className={`px-3 py-1.5 rounded-full transition-colors whitespace-nowrap cursor-pointer ${
                  effectiveSource === 'active_backtest'
                    ? 'bg-white text-sky-700 font-semibold shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Active Simulation
              </button>
            ) : (
              <button
                type="button"
                onClick={onGoToWorkspace}
                className="px-3 py-1.5 text-slate-600 hover:text-slate-900 whitespace-nowrap cursor-pointer"
              >
                Run New Test
              </button>
            )}
          </div>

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

          {effectiveSource === 'active_backtest' && result && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const c = result.config;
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
                  const setContent = generateMt5SetFile(fallbackStrat, c, result);
                  const safeName = c.strategyName.replace(/[^a-zA-Z0-9_-]+/g, '_');
                  triggerDownload(setContent, `${safeName}_${c.symbol}.set`, 'text/plain');
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-full whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>.set</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  triggerDownload(
                    exportReportCsv(result),
                    `${result.config.symbol}_analytics.csv`,
                    'text/csv'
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
                  triggerDownload(
                    exportReportHtml(result),
                    `${result.config.symbol}_report.html`,
                    'text/html'
                  )
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-full whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>HTML</span>
              </button>
            </div>
          )}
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

          {effectiveSource === 'active_backtest' && result && (
            <>
              <section className="card-white-bento rounded-2xl p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-900">
                    Cumulative Profit Curve &amp; Trade Events
                  </h3>
                  <span className="text-xs text-slate-600 font-mono tabular-nums">
                    Starting Capital: ${result.config.initialCapital.toLocaleString()} ·{' '}
                    {result.trades.length} Closed Trades
                  </span>
                </div>
                <D3EquityChart
                  points={result.equityCurve}
                  trades={result.trades}
                  initialCapital={result.config.initialCapital}
                  pipSize={
                    dataset?.pipSize ??
                    PRESET_DATASETS.find((d) => d.symbol === result.config.symbol)?.pipSize ??
                    0.0001
                  }
                  height={330}
                  theme="light"
                />
              </section>

              {/* Agent 6 Statistical Audit */}
              {result.analytics.advancedStats && (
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
                        result.analytics.advancedStats.sampleSizeAdequacy === 'adequate'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : result.analytics.advancedStats.sampleSizeAdequacy === 'marginal'
                            ? 'bg-amber-50 border-amber-200 text-amber-800'
                            : 'bg-rose-50 border-rose-200 text-rose-800'
                      }`}
                    >
                      Sample Adequacy: {result.analytics.advancedStats.sampleSizeAdequacy.toUpperCase()} ({result.analytics.totalTrades} trades)
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 text-xs">
                    {[
                      {
                        label: 'Bar Sharpe / Sortino',
                        val: `${result.analytics.advancedStats.sharpeBarAnnualized.toFixed(2)} / ${result.analytics.advancedStats.sortinoBarAnnualized.toFixed(2)}`,
                      },
                      {
                        label: 'Deflated Sharpe (DSR)',
                        val: `${(result.analytics.advancedStats.deflatedSharpeRatio * 100).toFixed(1)}%`,
                      },
                      {
                        label: 'Calmar / Ulcer Idx',
                        val: `${result.analytics.advancedStats.calmarRatio.toFixed(2)} / ${result.analytics.advancedStats.ulcerIndex.toFixed(2)}`,
                      },
                      {
                        label: 'Skew / Excess Kurt',
                        val: `${result.analytics.advancedStats.skewness.toFixed(2)} / ${result.analytics.advancedStats.excessKurtosis.toFixed(2)}`,
                      },
                      {
                        label: 't-Stat / p-Value',
                        val: `${result.analytics.advancedStats.tStatistic.toFixed(2)} / ${result.analytics.advancedStats.pValueApprox.toFixed(3)}`,
                      },
                      {
                        label: 'Bayesian Win 95% CI',
                        val: `${result.analytics.advancedStats.bayesianWinRateCi95[0].toFixed(1)}–${result.analytics.advancedStats.bayesianWinRateCi95[1].toFixed(1)}%`,
                      },
                      {
                        label: 'Avg MAE / MFE ($)',
                        val: `-$${result.analytics.advancedStats.avgMaeUsd.toFixed(2)} / +$${result.analytics.advancedStats.avgMfeUsd.toFixed(2)}`,
                      },
                      {
                        label: 'Lag-1 Autocorr',
                        val: result.analytics.advancedStats.tradeAutocorrelationLag1.toFixed(3),
                      },
                      {
                        label: 'Excl. Top Outlier Net',
                        val: `$${result.analytics.advancedStats.outlierRemovedNetProfit.toFixed(2)}`,
                      },
                      {
                        label: 'Equity Fit R²',
                        val: result.analytics.advancedStats.returnConsistencyR2.toFixed(3),
                      },
                      {
                        label: 'Total Swaps ($)',
                        val: `$${result.analytics.totalSwapCost.toFixed(2)}`,
                      },
                      {
                        label: 'Stop-Out Events',
                        val: String(result.analytics.gridExposure?.stopOutEvents ?? 0),
                      },
                      {
                        label: 'HAC t-Stat / p-Val',
                        val:
                          result.analytics.advancedStats.hacTStatistic !== undefined
                            ? `${result.analytics.advancedStats.hacTStatistic.toFixed(2)} / ${(result.analytics.advancedStats.hacPValueApprox ?? 1).toFixed(3)}`
                            : 'N/A',
                      },
                      {
                        label: 'DSR Variance Source',
                        val: `${result.analytics.advancedStats.dsrTrialVarianceSource || 'single_run'} (${(result.analytics.advancedStats.dsrTrialVarianceUsed ?? 0).toFixed(4)})`,
                      },
                      {
                        label: 'Bar Step / Missing Gaps',
                        val: result.analytics.advancedStats.timestampSpacing
                          ? `${Math.round(result.analytics.advancedStats.timestampSpacing.medianStepMs / 60_000)}m / ${result.analytics.advancedStats.timestampSpacing.missingBarIntervals}`
                          : 'N/A',
                      },
                      {
                        label: 'CSCV PBO',
                        val:
                          result.analytics.advancedStats.pboEstimatePct !== null
                            ? `${result.analytics.advancedStats.pboEstimatePct.toFixed(1)}%`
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

                  {result.analytics.metricValidity &&
                    result.analytics.metricValidity.undefinedReasons.length > 0 && (
                      <div className="text-[11px] bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-900">
                        <div className="font-bold mb-1">Bounded / Undefined Metric Disclosures</div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {result.analytics.metricValidity.undefinedReasons.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                  {result.dataQuality.summary && (
                    <div className="text-[11px] bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-slate-700 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-slate-800">
                          Simulation Input Data Quality Audit
                        </span>
                        <span className="font-mono text-slate-500">
                          Fingerprint: {result.dataQuality.summary.fingerprint}
                        </span>
                      </div>
                      <div className="font-mono tabular-nums text-slate-600">
                        Received {result.dataQuality.summary.recordsReceived.toLocaleString()} · Accepted{' '}
                        {result.dataQuality.summary.recordsAccepted.toLocaleString()} · Rejected{' '}
                        {result.dataQuality.summary.recordsRejected.toLocaleString()} · Normalized{' '}
                        {result.dataQuality.summary.recordsNormalized.toLocaleString()} · Gaps{' '}
                        {result.dataQuality.gapsDetected}
                      </div>
                      {result.dataQuality.summary.validationWarnings.length > 0 && (
                        <ul className="list-disc list-inside text-slate-600 space-y-0.5">
                          {result.dataQuality.summary.validationWarnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {result.analytics.advancedStats.descriptiveVsValidatedNotes && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-slate-600">
                      <div>
                        <div className="font-bold text-slate-800 mb-1">
                          Descriptive Historical Diagnostics (Full-Window)
                        </div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {result.analytics.advancedStats.descriptiveVsValidatedNotes.descriptive.map((n, i) => (
                            <li key={i}>{n}</li>
                          ))}
                        </ul>
                      </div>
                      <div>
                        <div className="font-bold text-slate-800 mb-1">
                          Validated / Multiple-Testing Adjustments
                        </div>
                        <ul className="list-disc list-inside space-y-0.5">
                          {result.analytics.advancedStats.descriptiveVsValidatedNotes.validated.map((n, i) => (
                            <li key={i}>{n}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* Objective Market Regime Breakdown */}
              {result.analytics.regimeAnalysis && (
                <section className="card-white-bento rounded-2xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Historical Market Regime Classification (Descriptive)
                      </h3>
                      <p className="text-xs text-slate-500">
                        {result.analytics.regimeAnalysis.disclaimer}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Hurst H: {result.analytics.regimeAnalysis.hurstExponent.toFixed(2)}
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Avg ADX: {result.analytics.regimeAnalysis.avgAdx.toFixed(1)}
                      </span>
                      <span className="px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-800">
                        Vol Cluster: {result.analytics.regimeAnalysis.volatilityClusteringScore.toFixed(2)}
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
                        {result.analytics.regimeAnalysis.breakdowns.map((row) => (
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
                        ${result.analytics.walkForward.inSampleNetProfit.toFixed(2)} ·{' '}
                        {result.analytics.walkForward.inSampleSharpe.toFixed(2)} SR
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-slate-600">Baseline OOS Split (30%)</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900">
                        ${result.analytics.walkForward.outOfSampleNetProfit.toFixed(2)} ·{' '}
                        {result.analytics.walkForward.outOfSampleSharpe.toFixed(2)} SR
                      </span>
                    </div>
                    <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                      <span className="text-slate-600">Look-Ahead Risk</span>
                      <span className="font-bold text-sky-700">
                        {result.analytics.walkForward.repaintingRisk.toUpperCase()}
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
                trades={result.trades}
                initialCapital={result.config.initialCapital}
                tradeRegimes={causalTradeRegimes}
                title={`Monte Carlo Stress & Probability Simulation — ${result.config.strategyName}`}
                subtitle={`Simulating ${result.trades.length} closed trades across ${result.config.symbol} ${result.config.timeframe} with 7 resampling/stress modes.`}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
};
