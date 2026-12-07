import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Cpu,
  Database,
  Download,
  Play,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AppSection,
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  OptimisationSearchSummary,
  StrategyDefinition,
} from '../types/quant';
import { PRESET_STRATEGIES } from '../engine/presets';
import { generateMt5SetFile } from '../engine/strategyImport';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';
import { doesOptimisationMatchContext, downloadTextFile } from '../engine/reportExports';
import { formatDurationMs } from '../engine/testingLoop';

interface DashboardViewProps {
  recentResults: BacktestResult[];
  activeStrategy: StrategyDefinition;
  importedMode: boolean;
  config: BacktestConfig;
  datasets: DatasetInfo[];
  activeResult: BacktestResult | null;
  optimisationSummary: OptimisationSearchSummary | null;
  onOpenSection: (section: AppSection) => void;
  onOpenTestingLoop: () => void;
  onSelectResult: (result: BacktestResult) => void;
  onDeleteResult: (id: string) => void;
  onImportStrategyFile: (fileName: string, code: string) => void;
  onLoadTemplate: (templateId: string) => void;
  onQuickLaunchActiveEa: () => void;
  onSelectDatasetForMarketData?: (symbol: string) => void;
}

type BarChartTab = 'monthly' | 'batches' | 'sessions';
type SplineMode = 'equity' | 'drawdown';

function buildSmoothPath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const cx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  recentResults,
  activeStrategy,
  importedMode,
  config,
  datasets,
  activeResult,
  optimisationSummary,
  onOpenSection,
  onOpenTestingLoop,
  onSelectResult,
  onDeleteResult,
  onImportStrategyFile,
  onLoadTemplate,
  onQuickLaunchActiveEa,
  onSelectDatasetForMarketData,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [barTab, setBarTab] = useState<BarChartTab>('monthly');
  const [splineMode, setSplineMode] = useState<SplineMode>('equity');

  const latest = activeResult || recentResults[0] || null;
  const matchingOptimisation = useMemo(
    () =>
      doesOptimisationMatchContext(optimisationSummary, activeStrategy.id)
        ? optimisationSummary
        : null,
    [optimisationSummary, activeStrategy.id]
  );
  const bestOptRun = !latest ? matchingOptimisation?.top10ByProfitToDrawdown[0] || null : null;
  const totalTicks = datasets.reduce((sum, d) => sum + d.tickCount, 0);
  const avgQuality =
    datasets.reduce((sum, d) => sum + d.qualityScore, 0) / Math.max(1, datasets.length);

  // Core EA telemetry derived strictly from persisted/user-executed records
  const initialCap =
    latest?.config.initialCapital ??
    matchingOptimisation?.initialCapital ??
    config.initialCapital;
  const netProfit = latest
    ? latest.analytics.netProfit
    : bestOptRun
      ? bestOptRun.netProfit
      : 0;
  const finalBalance = initialCap + netProfit;
  const winRate = latest ? latest.analytics.winRate : bestOptRun ? bestOptRun.winRate : 0;
  const profitFactor = latest
    ? latest.analytics.profitFactor
    : bestOptRun
      ? bestOptRun.profitFactor
      : 0;
  const maxDdPct = latest
    ? latest.analytics.maxDrawdownPct
    : bestOptRun
      ? bestOptRun.maxDrawdownPct
      : 0;
  const totalTrades = latest
    ? latest.analytics.totalTrades
    : bestOptRun
      ? bestOptRun.totalTrades
      : 0;
  const sharpe = latest
    ? latest.analytics.sharpeRatio
    : bestOptRun
      ? bestOptRun.sharpeRatio
      : 0;
  const recoveryFactor = latest
    ? latest.analytics.maxDrawdown > 0
      ? latest.analytics.netProfit / latest.analytics.maxDrawdown
      : 0
    : bestOptRun
      ? bestOptRun.recoveryFactor
      : 0;

  // Sparkline points for top-left Hero Equity Card
  const sparkPoints = useMemo(() => {
    const curve = latest?.equityCurve || [];
    if (curve.length < 2) {
      return [
        { x: 10, y: 42, val: initialCap },
        { x: 75, y: 42, val: initialCap },
        { x: 140, y: 42, val: initialCap },
        { x: 205, y: 42, val: initialCap },
        { x: 270, y: 42, val: initialCap },
      ];
    }
    const sampleCount = 12;
    const sampled: number[] = [];
    for (let i = 0; i < sampleCount; i++) {
      const idx = Math.min(
        curve.length - 1,
        Math.round((i / (sampleCount - 1)) * (curve.length - 1))
      );
      sampled.push(curve[idx].equity);
    }
    const minV = Math.min(...sampled);
    const maxV = Math.max(...sampled);
    const span = Math.max(1, maxV - minV);
    return sampled.map((val, i) => ({
      x: 10 + (i / (sampled.length - 1)) * 260,
      y: 52 - ((val - minV) / span) * 38,
      val,
    }));
  }, [latest, initialCap]);

  // 12-Bar distribution for Center-Top Bar Card
  const distributionBars = useMemo(() => {
    const trades = latest?.trades || [];
    if (barTab === 'monthly') {
      const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
      const sums = new Array(12).fill(0);
      for (const t of trades) {
        const m = new Date(t.exitTime).getUTCMonth();
        sums[m] += t.netPnl;
      }
      return monthNames.map((label, i) => ({ label, value: sums[i] }));
    }
    if (barTab === 'sessions') {
      const buckets = Array.from({ length: 12 }, (_, i) => ({
        label: `${String(i * 2).padStart(2, '0')}H`,
        value: 0,
      }));
      for (const t of trades) {
        const h = Math.min(11, Math.floor(new Date(t.entryTime).getUTCHours() / 2));
        buckets[h].value += t.netPnl;
      }
      return buckets;
    }
    // Trade batches (up to 12 chunks)
    const buckets = Array.from({ length: 12 }, (_, i) => ({
      label: `B${i + 1}`,
      value: 0,
    }));
    if (trades.length > 0) {
      const size = Math.max(1, Math.ceil(trades.length / 12));
      for (let i = 0; i < trades.length; i++) {
        const bIdx = Math.min(11, Math.floor(i / size));
        buckets[bIdx].value += trades[i].netPnl;
      }
    }
    return buckets;
  }, [latest, barTab]);

  const maxAbsBar = Math.max(1, ...distributionBars.map((b) => Math.abs(b.value)));
  const top3PositiveIndices = useMemo(() => {
    const sorted = distributionBars
      .map((b, i) => ({ i, v: b.value }))
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v)
      .slice(0, 3)
      .map((x) => x.i);
    return new Set(sorted);
  }, [distributionBars]);

  // Long vs Short win-rate split from real trades
  const directionSplit = useMemo(() => {
    const trades = latest?.trades || [];
    const longs = trades.filter((t) => t.direction === 'long');
    const shorts = trades.filter((t) => t.direction === 'short');
    const longWin =
      longs.length > 0 ? (longs.filter((t) => t.netPnl > 0).length / longs.length) * 100 : 0;
    const shortWin =
      shorts.length > 0 ? (shorts.filter((t) => t.netPnl > 0).length / shorts.length) * 100 : 0;
    return {
      longCount: longs.length,
      shortCount: shorts.length,
      longWin,
      shortWin,
    };
  }, [latest]);

  // Execution cost & gross profit breakdown from recorded analytics/trades
  const costBreakdown = useMemo(() => {
    const trades = latest?.trades || [];
    const grossWin = latest
      ? latest.analytics.grossProfit
      : trades.filter((t) => t.netPnl > 0).reduce((s, t) => s + t.netPnl, 0);
    const grossLoss = latest
      ? latest.analytics.grossLoss
      : Math.abs(trades.filter((t) => t.netPnl < 0).reduce((s, t) => s + t.netPnl, 0));
    const commission = latest
      ? latest.analytics.totalCommission
      : trades.reduce((s, t) => s + (t.commission || 0), 0);
    const estSpreadCost = latest
      ? latest.analytics.totalSpreadCost
      : trades.reduce((s, t) => s + (t.spreadCost || 0), 0);
    const totalVolume = grossWin + grossLoss + commission + estSpreadCost;
    return {
      grossWin,
      grossLoss,
      commission,
      estSpreadCost,
      totalVolume,
    };
  }, [latest]);

  // 5-Axis Radar polygon points
  const radarAxes = useMemo(() => {
    const metrics = [
      { label: 'Win Rate', norm: Math.min(1, Math.max(0.12, winRate / 85)) },
      { label: 'Profit Factor', norm: Math.min(1, Math.max(0.12, profitFactor / 3)) },
      { label: 'Recovery', norm: Math.min(1, Math.max(0.12, recoveryFactor / 5)) },
      { label: 'Low DD', norm: Math.min(1, Math.max(0.12, 1 - maxDdPct / 45)) },
      { label: 'Sample Size', norm: Math.min(1, Math.max(0.12, totalTrades / 150)) },
    ];
    const cx = 110;
    const cy = 92;
    const rMax = 56;
    return metrics.map((m, idx) => {
      const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / metrics.length;
      return {
        ...m,
        x: cx + Math.cos(angle) * rMax * m.norm,
        y: cy + Math.sin(angle) * rMax * m.norm,
        lx: cx + Math.cos(angle) * (rMax + 20),
        ly: cy + Math.sin(angle) * (rMax + 15),
        gx: cx + Math.cos(angle) * rMax,
        gy: cy + Math.sin(angle) * rMax,
      };
    });
  }, [winRate, profitFactor, recoveryFactor, maxDdPct, totalTrades]);

  // Dual comparison spline (bottom-left)
  const comparisonSpline = useMemo(() => {
    const curve = latest?.equityCurve || [];
    if (curve.length < 2) {
      return {
        primaryPts: Array.from({ length: 12 }, (_, i) => ({ x: 18 + i * 42, y: 65 })),
        secondaryPts: Array.from({ length: 12 }, (_, i) => ({ x: 18 + i * 42, y: 72 })),
        labels: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11', 'P12'],
      };
    }
    const n = 12;
    const vals: { eq: number; dd: number; label: string }[] = [];
    for (let i = 0; i < n; i++) {
      const idx = Math.min(curve.length - 1, Math.round((i / (n - 1)) * (curve.length - 1)));
      const pt = curve[idx];
      const dt = new Date(pt.time);
      const label = `${dt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase()}`;
      vals.push({ eq: pt.equity - initialCap, dd: pt.drawdownPct, label });
    }
    const maxAbsEq = Math.max(50, ...vals.map((v) => Math.abs(v.eq)));
    const maxDd = Math.max(1, ...vals.map((v) => v.dd));
    return {
      primaryPts: vals.map((v, i) => ({
        x: 18 + i * 42,
        y: splineMode === 'equity'
          ? 64 - (v.eq / maxAbsEq) * 44
          : 92 - (v.dd / maxDd) * 68,
      })),
      secondaryPts: vals.map((v, i) => ({
        x: 18 + i * 42,
        y: splineMode === 'equity'
          ? 92 - (v.dd / maxDd) * 32
          : 64 - (v.eq / maxAbsEq) * 38,
      })),
      labels: vals.map((v) => v.label),
    };
  }, [latest, initialCap, splineMode]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    onImportStrategyFile(file.name, text);
    e.target.value = '';
  };

  const handleDownloadSet = () => {
    const content = generateMt5SetFile(activeStrategy, config, activeResult);
    const safeName = activeStrategy.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    downloadTextFile(content, `${safeName}_${config.symbol}.set`, 'text/plain');
  };

  const wf = latest?.analytics.walkForward;
  const wfBars = [
    {
      label: 'IS (70%)',
      val: wf ? wf.inSampleNetProfit : 0,
      sub: wf ? `SR ${wf.inSampleSharpe.toFixed(1)}` : '—',
    },
    {
      label: 'OOS (30%)',
      val: wf ? wf.outOfSampleNetProfit : 0,
      sub: wf ? `SR ${wf.outOfSampleSharpe.toFixed(1)}` : '—',
    },
    {
      label: 'Full Net',
      val: netProfit,
      sub: `PF ${profitFactor.toFixed(2)}`,
    },
  ];
  const maxWfAbs = Math.max(10, ...wfBars.map((w) => Math.abs(w.val)));

  const readinessScore = Math.min(
    100,
    Math.round(
      (activeStrategy.params.length > 0 ? 30 : 15) +
        (latest ? 35 : 0) +
        (optimisationSummary ? 35 : recentResults.length > 0 ? 15 : 0)
    )
  );

  // Win-rate circular ring geometry
  const ringRadius = 21;
  const ringCirc = 2 * Math.PI * ringRadius;
  const ringOffset = ringCirc * (1 - Math.min(100, Math.max(0, winRate)) / 100);

  return (
    <div className="p-4 sm:p-6 space-y-6">
      {/* Top EA Context & Quick Action Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-2 border-b border-cyan-400/15">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
            {activeStrategy.name}
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            {importedMode ? 'Isolated Imported EA' : 'Active Single EA'} ·{' '}
            {activeStrategy.engine === 'pine'
              ? `Pine Script ${activeStrategy.version}`
              : `MQL5 v${activeStrategy.version}`}{' '}
            · {activeStrategy.params.length} declared EA inputs · Zero external scripts active
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pine,.txt,.mq5,.mqh"
            onChange={handleFileChange}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-cyan-100 bg-white/[0.04] border border-cyan-400/25 hover:border-cyan-400/60 rounded-full transition-colors whitespace-nowrap cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5 text-cyan-300" />
            <span>Import EA / Pine</span>
          </button>
          <button
            type="button"
            onClick={onOpenTestingLoop}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full transition-all whitespace-nowrap cursor-pointer shadow-[0_4px_16px_rgba(20,226,216,0.25)]"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Open Testing Loop</span>
          </button>
          <button
            type="button"
            onClick={() => onOpenSection('workspace')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-sky-600/80 hover:bg-sky-500 border border-sky-400/40 rounded-full transition-colors whitespace-nowrap cursor-pointer"
          >
            <span>Open Workspace</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* PANEL 1: MIDNIGHT BENTO GRID (1:1 visual structure matching the dark top panel of reference photo) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* LEFT COLUMN (4 cols): Hero Simulated Balance Card + EA Readiness & Targets */}
        <div className="lg:col-span-4 space-y-5">
          {/* Card 1: Hero Simulated Balance & Equity Curve (replaces "Balance") */}
          <section className="card-midnight-hero rounded-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-cyan-300/80 uppercase tracking-wider">
                  Simulated Balance
                </div>
                <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-white">
                  ${finalBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <button
                type="button"
                onClick={onQuickLaunchActiveEa}
                title="Test active EA"
                className="w-9 h-9 rounded-xl bg-cyan-400/15 border border-cyan-400/30 text-cyan-300 hover:bg-cyan-400/25 flex items-center justify-center shrink-0 cursor-pointer"
              >
                <Cpu className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 pt-1">
              <div>
                <div className="text-xl font-bold font-mono tabular-nums text-cyan-300">
                  {netProfit >= 0 ? '+' : '-'}${Math.abs(netProfit).toFixed(2)}
                </div>
                <div className="text-[11px] text-slate-400">
                  {latest
                    ? `Net Simulated Profit · ${latest.config.symbol} ${latest.config.timeframe}`
                    : bestOptRun
                      ? `Best Swept Pass #${bestOptRun.passNumber} · ${matchingOptimisation?.symbol ?? config.symbol}`
                      : `No persisted backtest yet · ${config.symbol} ${config.timeframe}`}
                </div>
              </div>

              {/* Circular Radial Win Rate Ring */}
              <div className="flex items-center gap-2.5 shrink-0">
                <div className="text-right">
                  <div className="text-[10px] text-slate-400">Win Rate</div>
                  <div className="text-[11px] font-mono text-slate-300 tabular-nums">
                    {totalTrades} trades
                  </div>
                </div>
                <div className="relative w-12 h-12 flex items-center justify-center">
                  <svg viewBox="0 0 52 52" className="w-12 h-12 -rotate-90">
                    <circle
                      cx="26"
                      cy="26"
                      r={ringRadius}
                      fill="none"
                      stroke="rgba(148,163,184,0.18)"
                      strokeWidth="4.5"
                    />
                    <circle
                      cx="26"
                      cy="26"
                      r={ringRadius}
                      fill="none"
                      stroke="#14E2D8"
                      strokeWidth="4.5"
                      strokeLinecap="round"
                      strokeDasharray={ringCirc}
                      strokeDashoffset={ringOffset}
                    />
                  </svg>
                  <span className="absolute text-[10px] font-mono font-bold tabular-nums text-white">
                    {winRate.toFixed(0)}%
                  </span>
                </div>
              </div>
            </div>

            {/* Smooth Cyan Equity Sparkline */}
            <div className="pt-1">
              <svg viewBox="0 0 280 62" className="w-full h-16 overflow-visible" role="img" aria-label="Equity trajectory sparkline">
                <defs>
                  <linearGradient id="dash-spark-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#14E2D8" stopOpacity="0.32" />
                    <stop offset="100%" stopColor="#14E2D8" stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path
                  d={`${buildSmoothPath(sparkPoints)} L 270 60 L 10 60 Z`}
                  fill="url(#dash-spark-grad)"
                />
                <path
                  d={buildSmoothPath(sparkPoints)}
                  fill="none"
                  stroke="#14E2D8"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                />
                {sparkPoints
                  .filter((_, idx) => idx % 2 === 0 || idx === sparkPoints.length - 1)
                  .map((p, idx) => (
                    <circle
                      key={idx}
                      cx={p.x}
                      cy={p.y}
                      r={idx === sparkPoints.length - 1 ? 3.5 : 2.5}
                      fill="#0A1B30"
                      stroke="#14E2D8"
                      strokeWidth="2"
                    />
                  ))}
              </svg>
              <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400 pt-1">
                <span>
                  Actual Change{' '}
                  <strong className={netProfit >= 0 ? 'text-teal-300' : 'text-rose-400'}>
                    {netProfit >= 0 ? '+' : ''}
                    {((netProfit / Math.max(1, initialCap)) * 100).toFixed(2)}%
                  </strong>
                </span>
                <span>DD -{maxDdPct.toFixed(2)}%</span>
              </div>
            </div>
          </section>

          {/* Card 2: EA Targets & Readiness (replaces "Goals") */}
          <section className="card-midnight rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-white">EA Targets &amp; Readiness</h2>
                <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                  {optimisationSummary
                    ? `${optimisationSummary.totalExecuted.toLocaleString()} evaluated${
                        typeof optimisationSummary.elapsedActiveMs === 'number'
                          ? ` · ${formatDurationMs(optimisationSummary.elapsedActiveMs)}`
                          : ''
                      }`
                    : `${activeStrategy.params.length} inputs isolated`}
                </div>
              </div>
              <span className="text-sm font-bold font-mono tabular-nums text-cyan-300">
                {readinessScore}%
              </span>
            </div>

            <div className="w-full h-2 rounded-full bg-slate-800/80 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-sky-500 to-teal-300 transition-all"
                style={{ width: `${readinessScore}%` }}
              />
            </div>

            <div className="space-y-2.5 text-xs">
              {[
                {
                  label: 'Configurations Evaluated',
                  val: optimisationSummary
                    ? `${optimisationSummary.totalExecuted.toLocaleString()} (${
                        optimisationSummary.spaceExhausted
                          ? 'exhausted'
                          : optimisationSummary.loopStatus === 'time_expired'
                            ? 'time budget reached'
                            : optimisationSummary.loopStatus || 'completed'
                      })`
                    : `${recentResults.length} run${recentResults.length === 1 ? '' : 's'}`,
                  pct: optimisationSummary
                    ? optimisationSummary.spaceExhausted
                      ? 100
                      : Math.min(
                          100,
                          Math.round(
                            ((optimisationSummary.elapsedActiveMs || optimisationSummary.elapsedMs || 1) /
                              Math.max(1, optimisationSummary.timeBudgetMs || optimisationSummary.elapsedActiveMs || optimisationSummary.elapsedMs || 1)) *
                              100
                          )
                        )
                    : recentResults.length > 0
                      ? 18
                      : 0,
                },
                {
                  label: 'Profitable Sets',
                  val: optimisationSummary
                    ? `${optimisationSummary.profitableCount.toLocaleString()} matches`
                    : latest && latest.analytics.netProfit > 0
                      ? '1 match'
                      : '0 matches',
                  pct: optimisationSummary
                    ? Math.min(
                        100,
                        Math.round(
                          (optimisationSummary.profitableCount /
                            Math.max(1, optimisationSummary.totalExecuted)) *
                            100
                        )
                      )
                    : latest && latest.analytics.netProfit > 0
                      ? 100
                      : 0,
                },
                {
                  label: 'Tick Data Provenance',
                  val:
                    totalTicks > 0
                      ? `${avgQuality.toFixed(1)}% real`
                      : 'Synthetic Sandbox',
                  pct: totalTicks > 0 ? Math.round(avgQuality) : 15,
                },
                {
                  label: 'EA Inputs Ready',
                  val: `${activeStrategy.params.length} params`,
                  pct: activeStrategy.params.length > 0 ? 100 : 20,
                },
              ].map((row) => (
                <div key={row.label} className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-300">{row.label}</span>
                    <span className="font-mono tabular-nums text-slate-200">{row.val}</span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-800/70 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-cyan-400"
                      style={{ width: `${Math.max(4, Math.min(100, row.pct))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-2 border-t border-white/10 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onQuickLaunchActiveEa}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-[#051220] bg-cyan-300 hover:bg-cyan-200 rounded-xl whitespace-nowrap cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Test EA</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadSet}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-teal-300 bg-white/[0.04] border border-teal-400/35 hover:border-teal-300 rounded-xl whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export .set</span>
              </button>
            </div>
          </section>
        </div>

        {/* CENTER COLUMN (5 cols): Return Bar Distribution + Optimisation/Direction Donut Split */}
        <div className="lg:col-span-5 space-y-5">
          {/* Card 3: Simulated Returns Bar Chart (replaces "Inflow") */}
          <section className="card-midnight rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white">Simulated Return Distribution</h2>
              <div className="inline-flex items-center p-0.5 bg-[#071322] border border-white/10 rounded-full text-[11px]">
                {(
                  [
                    { id: 'monthly', label: 'Monthly' },
                    { id: 'batches', label: 'Trades' },
                    { id: 'sessions', label: 'Sessions' },
                  ] as { id: BarChartTab; label: string }[]
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setBarTab(t.id)}
                    className={`px-2.5 py-1 rounded-full transition-colors cursor-pointer ${
                      barTab === t.id
                        ? 'bg-cyan-400/20 text-cyan-200 border border-cyan-400/40'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div className="text-sm font-bold font-mono tabular-nums text-white">
                {netProfit >= 0 ? '+' : '-'}${Math.abs(netProfit).toFixed(0)}
              </div>
            </div>

            <div className="h-44 flex items-end justify-between gap-2 pt-4 pb-1 px-1">
              {distributionBars.map((bar, idx) => {
                const heightPct =
                  Math.abs(bar.value) < 0.01
                    ? 8
                    : Math.max(14, Math.round((Math.abs(bar.value) / maxAbsBar) * 100));
                const isHighlight = top3PositiveIndices.has(idx);
                const isNeg = bar.value < 0;
                return (
                  <div
                    key={bar.label}
                    className="flex-1 flex flex-col items-center justify-end gap-1.5 h-full group"
                    title={`${bar.label}: ${bar.value >= 0 ? '+' : '-'}$${Math.abs(bar.value).toFixed(2)}`}
                  >
                    {isHighlight && bar.value > 0 && (
                      <span className="text-[9px] font-mono tabular-nums text-cyan-300 leading-none">
                        ${(bar.value / 1000 >= 1 ? `${(bar.value / 1000).toFixed(1)}k` : bar.value.toFixed(0))}
                      </span>
                    )}
                    <div className="w-full flex-1 flex items-end justify-center">
                      <div
                        className={`w-full max-w-[20px] rounded-t-md transition-all ${
                          isNeg
                            ? 'bg-rose-500/75 group-hover:bg-rose-400'
                            : isHighlight
                              ? 'bg-gradient-to-t from-sky-500 to-teal-300 shadow-[0_0_12px_rgba(20,226,216,0.35)]'
                              : 'bg-slate-600/65 group-hover:bg-cyan-400/60'
                        }`}
                        style={{ height: `${heightPct}%` }}
                      />
                    </div>
                    <span className="text-[9px] font-mono text-slate-400">{bar.label}</span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Card 4: Strategy Direction & Profit Factor Split (replaces "Budget") */}
          <section className="card-midnight rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-white">Strategy Direction &amp; Edge</h2>
              <span className="text-[11px] font-mono text-slate-400">
                {bestOptRun ? `Top Swept Set #${bestOptRun.passNumber}` : 'Current Simulation'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
              {/* Donut Gauge */}
              <div className="sm:col-span-4 flex items-center justify-center">
                <div className="relative w-28 h-28 flex items-center justify-center">
                  <svg viewBox="0 0 100 100" className="w-28 h-28 -rotate-90">
                    <circle
                      cx="50"
                      cy="50"
                      r="38"
                      fill="none"
                      stroke="rgba(30,41,59,0.9)"
                      strokeWidth="12"
                    />
                    <circle
                      cx="50"
                      cy="50"
                      r="38"
                      fill="none"
                      stroke="#0284C7"
                      strokeWidth="12"
                      strokeDasharray="239"
                      strokeDashoffset={239 * 0.25}
                    />
                    <circle
                      cx="50"
                      cy="50"
                      r="38"
                      fill="none"
                      stroke="#14E2D8"
                      strokeWidth="12"
                      strokeLinecap="round"
                      strokeDasharray="239"
                      strokeDashoffset={239 * (1 - Math.min(0.95, Math.max(0.1, winRate / 100)))}
                    />
                  </svg>
                  <div className="absolute text-center">
                    <div className="text-sm font-bold font-mono tabular-nums text-white">
                      {profitFactor.toFixed(2)}
                    </div>
                    <div className="text-[10px] text-slate-400">Profit Factor</div>
                  </div>
                </div>
              </div>

              {/* Long vs Short Bars + Tabular Summary */}
              <div className="sm:col-span-8 space-y-3">
                <div className="space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">Long Win ({directionSplit.longCount})</span>
                    <span className="font-mono tabular-nums text-cyan-300">
                      {directionSplit.longWin.toFixed(1)}%
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-cyan-400"
                      style={{ width: `${Math.max(4, directionSplit.longWin)}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-slate-300">Short Win ({directionSplit.shortCount})</span>
                    <span className="font-mono tabular-nums text-sky-300">
                      {directionSplit.shortWin.toFixed(1)}%
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-sky-500"
                      style={{ width: `${Math.max(4, directionSplit.shortWin)}%` }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-white/10 text-[11px] font-mono tabular-nums">
                  <div>
                    <div className="text-slate-400 font-sans">Recovery</div>
                    <div className="text-white font-semibold">{recoveryFactor.toFixed(2)}x</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-sans">Sharpe</div>
                    <div className="text-white font-semibold">{sharpe.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-sans">Max DD</div>
                    <div className="text-rose-400 font-semibold">-{maxDdPct.toFixed(2)}%</div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN (3 cols): 5-Axis Robustness Radar + Execution Cost Donut */}
        <div className="lg:col-span-3 space-y-5">
          {/* Card 5: 5-Axis EA Robustness Radar (replaces "Structure") */}
          <section className="card-midnight rounded-2xl p-5 space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">EA Structure</h2>
              <span className="text-[11px] font-mono text-cyan-300">5-Axis</span>
            </div>

            <svg viewBox="0 0 220 184" className="w-full h-44" role="img" aria-label="EA robustness 5-axis radar">
              {[0.33, 0.66, 1].map((scale, idx) => (
                <polygon
                  key={idx}
                  points={radarAxes
                    .map(
                      (a) =>
                        `${(110 + (a.gx - 110) * scale).toFixed(1)},${(
                          92 +
                          (a.gy - 92) * scale
                        ).toFixed(1)}`
                    )
                    .join(' ')}
                  fill="none"
                  stroke="rgba(148,163,184,0.18)"
                  strokeWidth="1"
                />
              ))}
              {radarAxes.map((a) => (
                <line
                  key={a.label}
                  x1="110"
                  y1="92"
                  x2={a.gx}
                  y2={a.gy}
                  stroke="rgba(148,163,184,0.16)"
                  strokeWidth="1"
                />
              ))}
              <polygon
                points={radarAxes.map((a) => `${a.x.toFixed(1)},${a.y.toFixed(1)}`).join(' ')}
                fill="rgba(20, 226, 216, 0.22)"
                stroke="#14E2D8"
                strokeWidth="2"
              />
              {radarAxes.map((a) => (
                <g key={a.label}>
                  <circle cx={a.x} cy={a.y} r="3" fill="#14E2D8" />
                  <text
                    x={a.lx}
                    y={a.ly}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fill="#94A3B8"
                    fontSize="9"
                    fontFamily="DM Sans, sans-serif"
                  >
                    {a.label}
                  </text>
                </g>
              ))}
            </svg>
          </section>

          {/* Card 6: Execution Cost & Edge Breakdown Donut (replaces "Costs") */}
          <section className="card-midnight rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Execution Costs &amp; Edge</h2>
              <span className="text-[11px] font-mono text-slate-400">{config.spreadPips}p</span>
            </div>

            <div className="flex justify-center py-1">
              <div className="relative w-28 h-28 flex items-center justify-center">
                <svg viewBox="0 0 100 100" className="w-28 h-28 -rotate-90">
                  <circle
                    cx="50"
                    cy="50"
                    r="38"
                    fill="none"
                    stroke="#1E293B"
                    strokeWidth="14"
                  />
                  {costBreakdown.totalVolume > 0 && (
                    <>
                      <circle
                        cx="50"
                        cy="50"
                        r="38"
                        fill="none"
                        stroke="#14E2D8"
                        strokeWidth="14"
                        strokeDasharray="239"
                        strokeDashoffset={
                          239 *
                          (1 - Math.min(0.95, costBreakdown.grossWin / costBreakdown.totalVolume))
                        }
                      />
                      <circle
                        cx="50"
                        cy="50"
                        r="38"
                        fill="none"
                        stroke="#0284C7"
                        strokeWidth="14"
                        strokeDasharray="239"
                        strokeDashoffset={
                          239 *
                          (1 -
                            Math.min(
                              0.4,
                              (costBreakdown.commission + costBreakdown.estSpreadCost) /
                                costBreakdown.totalVolume
                            ))
                        }
                      />
                    </>
                  )}
                </svg>
                <div className="absolute text-center">
                  <div className="text-xs font-bold font-mono tabular-nums text-white">
                    ${costBreakdown.grossWin.toFixed(0)}
                  </div>
                  <div className="text-[10px] text-slate-400">Gross Win</div>
                </div>
              </div>
            </div>

            <div className="space-y-1.5 text-[11px] font-mono tabular-nums">
              {[
                { label: 'Gross Profit', val: `+$${costBreakdown.grossWin.toFixed(2)}`, dot: 'bg-teal-300' },
                { label: 'Gross Loss', val: `-$${costBreakdown.grossLoss.toFixed(2)}`, dot: 'bg-slate-400' },
                { label: 'Commission', val: `$${costBreakdown.commission.toFixed(2)}`, dot: 'bg-sky-500' },
                { label: 'Est. Spread', val: `$${costBreakdown.estSpreadCost.toFixed(2)}`, dot: 'bg-indigo-400' },
              ].map((item) => (
                <div key={item.label} className="flex items-center justify-between text-slate-300">
                  <span className="inline-flex items-center gap-2 font-sans text-slate-400">
                    <span className={`w-2 h-2 rounded-full ${item.dot}`} />
                    {item.label}
                  </span>
                  <span>{item.val}</span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      {/* ROW 3: BOTTOM COMPARISON CHARTS (7 cols + 5 cols matching reference bottom row) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <section className="lg:col-span-7 card-midnight rounded-2xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">
                Cumulative Profit vs Drawdown Curve
              </h2>
              <p className="text-[11px] text-slate-400">
                Sampled across active EA simulation timeline ({config.dateFrom} to {config.dateTo})
              </p>
            </div>
            <div className="inline-flex items-center p-0.5 bg-[#071322] border border-white/10 rounded-full text-[11px]">
              <button
                type="button"
                onClick={() => setSplineMode('equity')}
                className={`px-3 py-1 rounded-full cursor-pointer ${
                  splineMode === 'equity'
                    ? 'bg-cyan-400/20 text-cyan-200 border border-cyan-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Equity Focus
              </button>
              <button
                type="button"
                onClick={() => setSplineMode('drawdown')}
                className={`px-3 py-1 rounded-full cursor-pointer ${
                  splineMode === 'drawdown'
                    ? 'bg-cyan-400/20 text-cyan-200 border border-cyan-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Drawdown Focus
              </button>
            </div>
          </div>

          <svg viewBox="0 0 510 124" className="w-full h-32" role="img" aria-label="Equity vs drawdown comparison spline">
            {[24, 52, 80, 102].map((y) => (
              <line
                key={y}
                x1="10"
                x2="500"
                y1={y}
                y2={y}
                stroke="rgba(148,163,184,0.12)"
                strokeWidth="1"
              />
            ))}
            <path
              d={buildSmoothPath(comparisonSpline.secondaryPts)}
              fill="none"
              stroke="#38BDF8"
              strokeOpacity="0.45"
              strokeWidth="2"
              strokeDasharray="4 4"
            />
            <path
              d={buildSmoothPath(comparisonSpline.primaryPts)}
              fill="none"
              stroke="#14E2D8"
              strokeWidth="2.6"
            />
            {comparisonSpline.primaryPts.map((pt, i) => (
              <g key={i}>
                <circle cx={pt.x} cy={pt.y} r="3" fill="#0B192C" stroke="#14E2D8" strokeWidth="2" />
                <text
                  x={pt.x}
                  y="118"
                  textAnchor="middle"
                  fill="#64748B"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {comparisonSpline.labels[i]}
                </text>
              </g>
            ))}
          </svg>
        </section>

        <section className="lg:col-span-5 card-midnight rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">Walk-Forward Split</h2>
              <p className="text-[11px] text-slate-400">
                In-Sample (70%) vs Out-of-Sample (30%) vs Full Net
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenSection('analytics')}
              className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Full Report</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="h-32 flex items-end justify-around gap-4 pt-2 px-2">
            {wfBars.map((item, idx) => {
              const hPct =
                Math.abs(item.val) < 0.01
                  ? 12
                  : Math.max(18, Math.round((Math.abs(item.val) / maxWfAbs) * 100));
              const isPos = item.val >= 0;
              return (
                <div key={item.label} className="flex-1 flex flex-col items-center justify-end gap-1.5 h-full">
                  <span className="text-[11px] font-mono tabular-nums text-white font-semibold">
                    {isPos ? '+' : '-'}${Math.abs(item.val).toFixed(0)}
                  </span>
                  <div className="w-full flex-1 flex items-end justify-center">
                    <div
                      className={`w-12 rounded-t-lg ${
                        !isPos
                          ? 'bg-rose-500/80'
                          : idx === 2
                            ? 'bg-gradient-to-t from-sky-500 to-teal-300 shadow-[0_0_14px_rgba(20,226,216,0.3)]'
                            : 'bg-gradient-to-t from-indigo-600 to-sky-400'
                      }`}
                      style={{ height: `${hPct}%` }}
                    />
                  </div>
                  <div className="text-center">
                    <div className="text-[10px] font-medium text-slate-200">{item.label}</div>
                    <div className="text-[9px] font-mono text-slate-400">{item.sub}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* BELOW FOLD: TOP 10 OPTIMISATION SETS + EA LEDGER & ACTIVE EA CONTROLS */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <section className="lg:col-span-2 card-midnight rounded-2xl overflow-hidden">
          <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-white">EA Backtest Ledger</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Test runs strictly isolated to {activeStrategy.name}.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenSection('analytics')}
              className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Full Analytics</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {recentResults.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm text-slate-400">
                No persisted test runs recorded yet for {activeStrategy.name}. Launch a manual backtest or open the Testing Loop using strictly this EA&apos;s inputs.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={onQuickLaunchActiveEa}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-cyan-300 hover:bg-cyan-200 rounded-full cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Test {activeStrategy.name}</span>
                </button>
                <button
                  type="button"
                  onClick={onOpenTestingLoop}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-violet-600 hover:bg-violet-500 rounded-full cursor-pointer"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Open Testing Loop</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 text-slate-400 bg-black/20">
                    <th className="py-2.5 px-4 font-medium">EA Tested</th>
                    <th className="py-2.5 px-3 font-medium">Instrument</th>
                    <th className="py-2.5 px-3 font-medium">Mode</th>
                    <th className="py-2.5 px-3 font-medium text-right">Trades</th>
                    <th className="py-2.5 px-3 font-medium text-right">Win %</th>
                    <th className="py-2.5 px-3 font-medium text-right">Max DD</th>
                    <th className="py-2.5 px-3 font-medium text-right">Net Profit</th>
                    <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {recentResults.map((run) => (
                    <tr key={run.id} className="hover:bg-white/[0.03] transition-colors">
                      <td className="py-2.5 px-4">
                        <button
                          type="button"
                          onClick={() => onSelectResult(run)}
                          className="text-left font-medium text-slate-100 hover:text-cyan-300 cursor-pointer"
                        >
                          {run.config.strategyName}
                        </button>
                        <div className="text-[11px] text-slate-500">
                          {run.config.engine === 'pine' ? 'Pine Script' : 'MT5 EA'} · {run.executionTimeMs}ms
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-300">
                        {run.config.symbol} {run.config.timeframe}
                      </td>
                      <td className="py-2.5 px-3 text-slate-400">
                        {getModellingLabel(resolveModellingMode(run.config))}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-300">
                        {run.analytics.totalTrades}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-300">
                        {run.analytics.winRate.toFixed(1)}%
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-rose-400">
                        -{run.analytics.maxDrawdownPct.toFixed(2)}%
                      </td>
                      <td
                        className={`py-2.5 px-3 font-mono tabular-nums text-right font-semibold ${
                          run.analytics.netProfit >= 0 ? 'text-teal-300' : 'text-rose-400'
                        }`}
                      >
                        {run.analytics.netProfit >= 0 ? '+' : '-'}${Math.abs(run.analytics.netProfit).toFixed(2)}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => onDeleteResult(run.id)}
                          aria-label={`Delete backtest ${run.config.strategyName}`}
                          className="p-1 text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {optimisationSummary && optimisationSummary.top10ByProfitToDrawdown.length > 0 && (
            <div className="border-t border-white/10">
              <div className="px-5 py-3 bg-black/20 border-b border-white/10 flex items-center justify-between gap-4">
                <div>
                  <h4 className="text-xs font-semibold text-white">
                    Top 10 Optimisation Sets (Best Profit / Drawdown)
                  </h4>
                  <p className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                    Evaluated {optimisationSummary.totalExecuted.toLocaleString()} configurations ·{' '}
                    {optimisationSummary.profitableCount.toLocaleString()} profitable matches
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenSection('optimisation')}
                  className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                >
                  <span>Full Optimisation Table</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-white/10 text-slate-400 bg-black/20">
                      <th className="py-2 px-4 font-medium">Rank</th>
                      <th className="py-2 px-3 font-medium">Pass</th>
                      <th className="py-2 px-3 font-medium text-right text-cyan-300">Profit / DD</th>
                      <th className="py-2 px-3 font-medium text-right">Trades</th>
                      <th className="py-2 px-3 font-medium text-right">Win %</th>
                      <th className="py-2 px-3 font-medium text-right">Max DD</th>
                      <th className="py-2 px-4 font-medium text-right">Net Profit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                    {optimisationSummary.top10ByProfitToDrawdown.map((run, idx) => (
                      <tr
                        key={run.id}
                        onClick={() => onOpenSection('optimisation')}
                        className="hover:bg-white/[0.05] cursor-pointer"
                        title="Open Optimisation Lab to inspect or apply this parameter set"
                      >
                        <td className="py-2 px-4 font-semibold text-slate-200">#{idx + 1}</td>
                        <td className="py-2 px-3 text-slate-400">#{run.passNumber}</td>
                        <td className="py-2 px-3 text-right font-semibold text-cyan-300">
                          {run.profitToDrawdownRatio.toFixed(2)}x
                        </td>
                        <td className="py-2 px-3 text-right text-slate-300">{run.totalTrades}</td>
                        <td className="py-2 px-3 text-right text-slate-300">{run.winRate.toFixed(1)}%</td>
                        <td className="py-2 px-3 text-right text-rose-400">
                          -${run.maxDrawdown.toFixed(2)} ({run.maxDrawdownPct.toFixed(2)}%)
                        </td>
                        <td
                          className={`py-2 px-4 text-right font-semibold ${
                            run.netProfit >= 0 ? 'text-teal-300' : 'text-rose-400'
                          }`}
                        >
                          {run.netProfit >= 0 ? '+' : '-'}${Math.abs(run.netProfit).toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>

        {/* Right Column: Active EA Default Inputs & Tick Archive */}
        <section className="space-y-5">
          <div className="card-midnight rounded-2xl p-5 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white truncate">
                  {activeStrategy.name}
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {activeStrategy.params.length} Default EA Inputs
                </p>
              </div>
              <button
                type="button"
                onClick={() => onOpenSection('strategy-lab')}
                className="text-[11px] text-cyan-300 hover:text-cyan-200 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Source Code
              </button>
            </div>

            {activeStrategy.params.length === 0 ? (
              <p className="text-xs text-slate-500 py-2">
                No input parameters declared in this EA.
              </p>
            ) : (
              <div className="divide-y divide-white/5 max-h-56 overflow-y-auto pr-1">
                {activeStrategy.params.map((p) => (
                  <div key={p.key} className="py-2 flex items-center justify-between gap-3 text-xs">
                    <span className="text-slate-300 truncate" title={p.key}>
                      {p.label}
                    </span>
                    <span className="font-mono tabular-nums text-cyan-200 shrink-0">
                      {String(p.defaultValue)}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="pt-2 border-t border-white/10 space-y-1.5">
              <label htmlFor="dash-replace-template" className="block text-[11px] text-slate-400">
                Replace Active EA with Built-in Template
              </label>
              <select
                id="dash-replace-template"
                value=""
                onChange={(e) => {
                  if (e.target.value) onLoadTemplate(e.target.value);
                }}
                className="w-full bg-[#071322] border border-white/10 rounded-lg px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-400"
              >
                <option value="">Select template to replace current EA...</option>
                {PRESET_STRATEGIES.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    [{tpl.engine.toUpperCase()}] {tpl.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="card-midnight rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Historical Data Archive</h3>
              <button
                type="button"
                onClick={() => onOpenSection('market-data')}
                className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 cursor-pointer"
              >
                <Database className="w-3.5 h-3.5" />
                <span>Data Centre</span>
              </button>
            </div>
            <div className="text-xs font-mono tabular-nums text-cyan-300">
              {totalTicks > 0
                ? `${totalTicks.toLocaleString()} verified ticks across ${datasets.length} feeds`
                : `Synthetic Sandbox (${datasets.length} instruments · upload CSV for real ticks)`}
            </div>
            <div className="space-y-2.5">
              {datasets.map((ds) => (
                <button
                  key={ds.symbol}
                  type="button"
                  onClick={() => {
                    if (onSelectDatasetForMarketData) {
                      onSelectDatasetForMarketData(ds.symbol);
                    } else {
                      onOpenSection('market-data');
                    }
                  }}
                  className="w-full text-left flex items-center justify-between text-xs border-b border-white/5 pb-2 last:border-b-0 last:pb-0 hover:bg-white/[0.04] rounded px-1.5 py-1 transition-colors cursor-pointer"
                >
                  <div>
                    <div className="font-mono font-medium text-slate-200">{ds.symbol}</div>
                    <div className="text-[11px] text-slate-500 truncate max-w-[180px]">
                      {ds.provider}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums">
                    <div className={ds.isSynthetic ? 'text-amber-300' : 'text-teal-300'}>
                      {ds.isSynthetic ? 'SYNTHETIC' : `${ds.qualityScore.toFixed(1)}% valid`}
                    </div>
                    <div className="text-[11px] text-slate-500">{ds.avgSpreadPips}p spread</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
