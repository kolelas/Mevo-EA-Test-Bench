import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileBarChart2,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { BacktestResult, StrategyDefinition } from '../types/quant';
import { exportReportCsv, exportReportHtml } from '../engine/backtestEngine';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';
import {
  buildFullMt5ReportFromBacktest,
  buildNonTechnicalSummary,
  EXACT_MT5_UPLOADED_REPORT,
  FullMt5ReportModel,
} from '../engine/mt5ReportSummary';
import { PRESET_DATASETS } from '../engine/presets';
import { generateMt5SetFile } from '../engine/strategyImport';
import { D3EquityChart } from './D3EquityChart';
import { MonteCarloPanel } from './MonteCarloPanel';
import { Mt5FullReportView } from './Mt5FullReportView';

interface AnalyticsViewProps {
  result: BacktestResult | null;
  strategy?: StrategyDefinition;
  preferBenchmarkReport?: boolean;
  onGoToWorkspace: () => void;
}

type AudienceMode = 'simple' | 'technical';
type ReportSource = 'uploaded_mt5' | 'active_backtest';

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  result,
  strategy,
  preferBenchmarkReport = true,
  onGoToWorkspace,
}) => {
  const [audienceMode, setAudienceMode] = useState<AudienceMode>('simple');
  const [reportSource, setReportSource] = useState<ReportSource>(
    preferBenchmarkReport || !result ? 'uploaded_mt5' : 'active_backtest'
  );

  useEffect(() => {
    if (!preferBenchmarkReport && result) {
      setReportSource('active_backtest');
    } else if (preferBenchmarkReport) {
      setReportSource('uploaded_mt5');
    }
  }, [preferBenchmarkReport, result?.id]);

  const effectiveSource: ReportSource =
    reportSource === 'active_backtest' && result ? 'active_backtest' : 'uploaded_mt5';

  const activeReport: FullMt5ReportModel = useMemo(() => {
    if (effectiveSource === 'active_backtest' && result) {
      return buildFullMt5ReportFromBacktest(result);
    }
    return EXACT_MT5_UPLOADED_REPORT;
  }, [effectiveSource, result]);

  const simpleSummary = useMemo(
    () => buildNonTechnicalSummary(activeReport),
    [activeReport]
  );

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

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {/* Audience Mode Segmented Control */}
          <div
            className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-full text-xs"
            role="group"
            aria-label="Report complexity mode"
          >
            <button
              type="button"
              onClick={() => setAudienceMode('simple')}
              className={`px-3.5 py-1.5 rounded-full font-semibold transition-colors whitespace-nowrap cursor-pointer ${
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
              className={`px-3.5 py-1.5 rounded-full font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                audienceMode === 'technical'
                  ? 'bg-[#0F233C] text-cyan-300'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Technical Report (Advanced)
            </button>
          </div>

          {/* Report Source Selector */}
          <div className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-full text-xs">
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
                    PRESET_DATASETS.find((d) => d.symbol === result.config.symbol)?.pipSize ??
                    0.0001
                  }
                  height={330}
                  theme="light"
                />
              </section>

              <section className="card-white-bento rounded-2xl p-5 space-y-4">
                <h3 className="text-sm font-bold text-slate-900">
                  Robustness &amp; Walk-Forward Audit
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                  <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                    <span className="text-slate-600">In-Sample (70%) Net / Sharpe</span>
                    <span className="font-mono tabular-nums font-semibold text-slate-900">
                      ${result.analytics.walkForward.inSampleNetProfit.toFixed(2)} ·{' '}
                      {result.analytics.walkForward.inSampleSharpe.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                    <span className="text-slate-600">Out-of-Sample (30%) Net / Sharpe</span>
                    <span className="font-mono tabular-nums font-semibold text-slate-900">
                      ${result.analytics.walkForward.outOfSampleNetProfit.toFixed(2)} ·{' '}
                      {result.analytics.walkForward.outOfSampleSharpe.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                    <span className="text-slate-600">Repainting / Look-Ahead Risk</span>
                    <span className="font-bold text-sky-700">
                      {result.analytics.walkForward.repaintingRisk.toUpperCase()}
                    </span>
                  </div>
                </div>
              </section>

              <MonteCarloPanel
                trades={result.trades}
                initialCapital={result.config.initialCapital}
                title={`Monte Carlo Stress & Probability Simulation — ${result.config.strategyName}`}
                subtitle={`Resampling ${result.trades.length} closed trades across ${result.config.symbol} ${result.config.timeframe} to quantify drawdown tail risk and profit stability.`}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
};
