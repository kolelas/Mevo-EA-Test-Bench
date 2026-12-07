import React, { useMemo, useState } from 'react';
import { Activity, RefreshCw, ShieldAlert } from 'lucide-react';
import { MarketRegimeLabel, MonteCarloMode, MonteCarloResult, TradeRecord } from '../types/quant';
import { runMonteCarloSimulation } from '../engine/monteCarlo';

interface MonteCarloPanelProps {
  trades: Pick<TradeRecord, 'netPnl' | 'spreadCost' | 'slippageCost'>[];
  initialCapital: number;
  tradeRegimes?: MarketRegimeLabel[];
  neighboringRunProfits?: number[];
  title?: string;
  subtitle?: string;
}

const MODE_LABELS: { value: MonteCarloMode; label: string; hint: string }[] = [
  {
    value: 'bootstrap',
    label: 'Bootstrap Resample (IID)',
    hint: 'Resamples trades with replacement to test profit stability & tail intervals.',
  },
  {
    value: 'block_bootstrap',
    label: 'Block Bootstrap (Serial Clusters)',
    hint: 'Circular fixed-length block resampling preserving multi-trade streak clustering.',
  },
  {
    value: 'stationary_bootstrap',
    label: 'Stationary Bootstrap (Politis-Romano)',
    hint: 'Random geometric block lengths capturing variable win/loss cluster durations.',
  },
  {
    value: 'permutation',
    label: 'Order Permutation (Exact Sequence)',
    hint: 'Shuffles exact realized trade order to expose sequence drawdown clusters.',
  },
  {
    value: 'execution_stress',
    label: 'Execution Stress (Spread/Slip/Skips)',
    hint: 'Injects spread multipliers, slippage shocks, and missed fills across paths.',
  },
  {
    value: 'parameter_uncertainty',
    label: 'Parameter Uncertainty (Edge Perturbation — Not Re-Backtest)',
    hint: 'Perturbs realized trade expectancy (calibrated by neighbor sweeps when available) — heuristic sensitivity, not indicator re-backtest.',
  },
  {
    value: 'regime_stress',
    label: 'Regime Stress (Causal Volatile/Adverse Weighting)',
    hint: 'Overweights trades entered during high-volatility/adverse causal historical regimes or loss clusters.',
  },
];

const ITERATION_CHOICES = [500, 1000, 2500, 5000];
const RUIN_CHOICES = [15, 25, 40];

export const MonteCarloPanel: React.FC<MonteCarloPanelProps> = ({
  trades,
  initialCapital,
  tradeRegimes,
  neighboringRunProfits,
  title = 'Monte Carlo Stress & Probability Simulator',
  subtitle,
}) => {
  const [mode, setMode] = useState<MonteCarloMode>('bootstrap');
  const [iterations, setIterations] = useState<number>(1000);
  const [drawdownBreachThresholdPct, setDrawdownBreachThresholdPct] = useState<number>(25);
  const [seedNonce, setSeedNonce] = useState<number>(1);

  const mcResult: MonteCarloResult = useMemo(
    () =>
      runMonteCarloSimulation(trades, initialCapital, {
        mode,
        iterations,
        drawdownBreachThresholdPct,
        tradeRegimes,
        neighboringRunProfits,
        seed: 133742 + seedNonce * 977,
      }),
    [trades, initialCapital, mode, iterations, drawdownBreachThresholdPct, tradeRegimes, neighboringRunProfits, seedNonce]
  );

  const svgGeometry = useMemo(() => {
    const w = 780;
    const h = 230;
    const padL = 58;
    const padR = 16;
    const padT = 16;
    const padB = 26;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;

    const bands = mcResult.percentileBands;
    if (bands.length < 2) {
      return {
        w,
        h,
        padL,
        padR,
        padT,
        padB,
        innerW,
        innerH,
        minY: initialCapital * 0.9,
        maxY: initialCapital * 1.1,
        band95: '',
        band50: '',
        medianPath: '',
        baselinePath: '',
        spaghettiPaths: [] as string[],
        yTicks: [initialCapital],
        toY: () => padT + innerH / 2,
      };
    }

    let minY = initialCapital;
    let maxY = initialCapital;
    for (const b of bands) {
      if (b.p5 < minY) minY = b.p5;
      if (b.p95 > maxY) maxY = b.p95;
      if (b.baseline < minY) minY = b.baseline;
      if (b.baseline > maxY) maxY = b.baseline;
    }
    for (const path of mcResult.sampledPaths) {
      for (const v of path) {
        if (v < minY) minY = v;
        if (v > maxY) maxY = v;
      }
    }

    const span = Math.max(100, maxY - minY);
    minY = Math.max(0, minY - span * 0.08);
    maxY = maxY + span * 0.08;
    const effSpan = Math.max(1, maxY - minY);

    const toX = (idx: number, len: number) =>
      padL + (idx / Math.max(1, len - 1)) * innerW;
    const toY = (val: number) => padT + innerH - ((val - minY) / effSpan) * innerH;

    const p95Top = bands
      .map((b, i) => `${i === 0 ? 'M' : 'L'}${toX(i, bands.length).toFixed(1)},${toY(b.p95).toFixed(1)}`)
      .join(' ');
    const p5Bot = [...bands]
      .reverse()
      .map((b, i) => `L${toX(bands.length - 1 - i, bands.length).toFixed(1)},${toY(b.p5).toFixed(1)}`)
      .join(' ');
    const band95 = `${p95Top} ${p5Bot} Z`;

    const p75Top = bands
      .map((b, i) => `${i === 0 ? 'M' : 'L'}${toX(i, bands.length).toFixed(1)},${toY(b.p75).toFixed(1)}`)
      .join(' ');
    const p25Bot = [...bands]
      .reverse()
      .map((b, i) => `L${toX(bands.length - 1 - i, bands.length).toFixed(1)},${toY(b.p25).toFixed(1)}`)
      .join(' ');
    const band50 = `${p75Top} ${p25Bot} Z`;

    const medianPath = bands
      .map((b, i) => `${i === 0 ? 'M' : 'L'}${toX(i, bands.length).toFixed(1)},${toY(b.p50).toFixed(1)}`)
      .join(' ');

    const baselinePath = bands
      .map((b, i) => `${i === 0 ? 'M' : 'L'}${toX(i, bands.length).toFixed(1)},${toY(b.baseline).toFixed(1)}`)
      .join(' ');

    const spaghettiPaths = mcResult.sampledPaths.map((path) =>
      path
        .map((v, i) => `${i === 0 ? 'M' : 'L'}${toX(i, path.length).toFixed(1)},${toY(v).toFixed(1)}`)
        .join(' ')
    );

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => minY + t * effSpan);

    return {
      w,
      h,
      padL,
      padR,
      padT,
      padB,
      innerW,
      innerH,
      minY,
      maxY,
      band95,
      band50,
      medianPath,
      baselinePath,
      spaghettiPaths,
      yTicks,
      toY,
    };
  }, [mcResult, initialCapital]);

  const activeModeMeta = MODE_LABELS.find((m) => m.value === mode) || MODE_LABELS[0];

  return (
    <section
      data-testid="monte-carlo-panel"
      className="card-white-bento rounded-2xl overflow-hidden"
    >
      {/* Dark Spotlight Header */}
      <div className="bg-[#0F233C] px-5 py-4 text-white flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="w-4 h-4 text-cyan-300 shrink-0" />
            <h3 className="text-sm font-bold tracking-tight text-white">{title}</h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-cyan-400/15 text-cyan-300 border border-cyan-400/30 whitespace-nowrap shrink-0">
              {mcResult.iterations.toLocaleString()} Paths · {mcResult.elapsedMs}ms
            </span>
          </div>
          <p className="text-xs text-slate-300">
            {subtitle || activeModeMeta.hint}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="Monte Carlo simulation mode"
            value={mode}
            onChange={(e) => setMode(e.target.value as MonteCarloMode)}
            className="bg-[#081627] border border-cyan-400/30 rounded-full px-3 py-1.5 text-xs font-medium text-cyan-200 cursor-pointer"
          >
            {MODE_LABELS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Monte Carlo iterations"
            value={iterations}
            onChange={(e) => setIterations(Number(e.target.value))}
            className="bg-[#081627] border border-cyan-400/25 rounded-full px-2.5 py-1.5 text-xs font-mono text-cyan-200 cursor-pointer"
          >
            {ITERATION_CHOICES.map((it) => (
              <option key={it} value={it}>
                {it.toLocaleString()} runs
              </option>
            ))}
          </select>

          <select
            aria-label="Monte Carlo drawdown breach threshold"
            value={drawdownBreachThresholdPct}
            onChange={(e) => setDrawdownBreachThresholdPct(Number(e.target.value))}
            className="bg-[#081627] border border-cyan-400/25 rounded-full px-2.5 py-1.5 text-xs font-mono text-slate-200 cursor-pointer"
          >
            {RUIN_CHOICES.map((r) => (
              <option key={r} value={r}>
                DD Breach ≥ {r}%
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setSeedNonce((s) => s + 1)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white/10 hover:bg-white/20 text-white border border-white/15 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            <span>Resample</span>
          </button>
        </div>
      </div>

      {trades.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500">
          Run a backtest or optimization pass that produces at least 1 closed trade to simulate Monte Carlo equity paths.
        </div>
      ) : (
        <div className="p-5 space-y-5">
          {/* 5-KPI Quantitative Risk Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-xs">
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 min-w-0">
              <div className="text-[11px] font-medium text-slate-500">Median Net Profit (P50)</div>
              <div
                className={`text-[15px] font-bold font-mono tabular-nums mt-1 ${
                  mcResult.medianNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                }`}
              >
                {mcResult.medianNetProfit >= 0 ? '+' : '-'}$
                {Math.abs(mcResult.medianNetProfit).toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                Ret/DD: {mcResult.medianReturnToDdRatio.toFixed(2)}x
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 min-w-0">
              <div className="text-[11px] font-medium text-slate-500">5% Tail Profit (Worst Band)</div>
              <div
                className={`text-[15px] font-bold font-mono tabular-nums mt-1 ${
                  mcResult.p5NetProfit >= 0 ? 'text-sky-700' : 'text-rose-600'
                }`}
              >
                {mcResult.p5NetProfit >= 0 ? '+' : '-'}$
                {Math.abs(mcResult.p5NetProfit).toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                P95 Best: +${Math.round(mcResult.p95NetProfit).toLocaleString()}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 min-w-0">
              <div className="text-[11px] font-medium text-slate-500">95% Tail Max Drawdown</div>
              <div className="text-[15px] font-bold font-mono tabular-nums text-rose-600 mt-1">
                -{mcResult.p95MaxDrawdownPct.toFixed(2)}%
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                Median DD: -{mcResult.medianMaxDrawdownPct.toFixed(2)}%
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[11px] font-medium text-slate-500">Profit Probability</div>
              <div
                className={`text-base font-bold font-mono tabular-nums mt-1 ${
                  mcResult.profitProbabilityPct >= 70
                    ? 'text-emerald-700'
                    : mcResult.profitProbabilityPct >= 50
                      ? 'text-sky-700'
                      : 'text-amber-600'
                }`}
              >
                {mcResult.profitProbabilityPct.toFixed(1)}%
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                Across {mcResult.tradeCount} trades/path
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-[11px] font-medium text-slate-500 flex items-center gap-1">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-600" />
                <span>Peak-to-Trough DD Breach (≥{drawdownBreachThresholdPct}%)</span>
              </div>
              <div
                className={`text-base font-bold font-mono tabular-nums mt-1 ${
                  mcResult.drawdownBreachProbabilityPct <= 2
                    ? 'text-emerald-700'
                    : mcResult.drawdownBreachProbabilityPct <= 10
                      ? 'text-amber-600'
                      : 'text-rose-600'
                }`}
              >
                {mcResult.drawdownBreachProbabilityPct.toFixed(1)}%
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5">
                Capital Depletion (≤10% Cap): {mcResult.actualRuinProbabilityPct.toFixed(1)}%
              </div>
            </div>
          </div>

          {/* Monte Carlo Fan Chart & Profit Distribution */}
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
            <div className="xl:col-span-2 bg-slate-50/80 border border-slate-200 rounded-xl p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-900">
                  Monte Carlo Equity Confidence Cone ({mcResult.sampledPaths.length} Sampled Paths)
                </span>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-3 h-0.5 bg-sky-600 inline-block" />
                    <span>P50 Median</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-3 h-0.5 bg-emerald-600 inline-block" />
                    <span>Original Backtest</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-xs bg-sky-500/20 border border-sky-400/50 inline-block" />
                    <span>P5–P95 Band</span>
                  </span>
                </div>
              </div>

              <svg
                viewBox={`0 0 ${svgGeometry.w} ${svgGeometry.h}`}
                role="img"
                aria-label="Monte Carlo equity simulation fan chart"
                className="w-full h-56 block"
              >
                {/* Horizontal gridlines */}
                {svgGeometry.yTicks.map((val, i) => {
                  const y = svgGeometry.toY(val);
                  return (
                    <g key={i}>
                      <line
                        x1={svgGeometry.padL}
                        x2={svgGeometry.w - svgGeometry.padR}
                        y1={y}
                        y2={y}
                        stroke="#E2E8F0"
                        strokeWidth={1}
                      />
                      <text
                        x={svgGeometry.padL - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        fill="#64748B"
                        fontSize="10"
                        fontFamily='"JetBrains Mono", monospace'
                      >
                        ${Math.round(val).toLocaleString()}
                      </text>
                    </g>
                  );
                })}

                {/* Initial capital reference line */}
                <line
                  x1={svgGeometry.padL}
                  x2={svgGeometry.w - svgGeometry.padR}
                  y1={svgGeometry.toY(initialCapital)}
                  y2={svgGeometry.toY(initialCapital)}
                  stroke="#94A3B8"
                  strokeDasharray="4,4"
                  strokeWidth={1}
                />

                {/* P5-P95 and P25-P75 shaded bands */}
                <path d={svgGeometry.band95} fill="rgba(14, 165, 233, 0.12)" />
                <path d={svgGeometry.band50} fill="rgba(14, 165, 233, 0.20)" />

                {/* Sampled Monte Carlo individual trajectories */}
                {svgGeometry.spaghettiPaths.map((d, i) => (
                  <path
                    key={i}
                    d={d}
                    fill="none"
                    stroke="rgba(56, 189, 248, 0.28)"
                    strokeWidth={1}
                  />
                ))}

                {/* P50 Median & Original Baseline */}
                <path
                  d={svgGeometry.medianPath}
                  fill="none"
                  stroke="#0284C7"
                  strokeWidth={2.4}
                />
                <path
                  d={svgGeometry.baselinePath}
                  fill="none"
                  stroke="#059669"
                  strokeWidth={2}
                  strokeDasharray="5,3"
                />

                {/* X-axis endpoints */}
                <text
                  x={svgGeometry.padL}
                  y={svgGeometry.h - 6}
                  fill="#64748B"
                  fontSize="10"
                  fontFamily='"JetBrains Mono", monospace'
                >
                  Trade #0
                </text>
                <text
                  x={svgGeometry.w - svgGeometry.padR}
                  y={svgGeometry.h - 6}
                  textAnchor="end"
                  fill="#64748B"
                  fontSize="10"
                  fontFamily='"JetBrains Mono", monospace'
                >
                  Trade #{mcResult.tradeCount}
                </text>
              </svg>
            </div>

            {/* Profit Distribution Histogram */}
            <div className="bg-slate-50/80 border border-slate-200 rounded-xl p-4 flex flex-col justify-between space-y-3">
              <div>
                <h4 className="text-xs font-bold text-slate-900">
                  Simulated Net Profit Distribution
                </h4>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Spread across {mcResult.iterations.toLocaleString()} Monte Carlo outcomes · Worst DD -{mcResult.worstMaxDrawdownPct.toFixed(2)}%
                </p>
              </div>

              <div className="space-y-1.5">
                {mcResult.profitHistogram.map((bin, idx) => {
                  const maxBinPct = Math.max(
                    1,
                    ...mcResult.profitHistogram.map((b) => b.pct)
                  );
                  const barWidth = Math.max(4, Math.round((bin.pct / maxBinPct) * 100));
                  const isPos = (bin.min + bin.max) / 2 >= 0;
                  return (
                    <div key={idx} className="grid grid-cols-[68px_1fr_44px] items-center gap-2 text-[11px] font-mono tabular-nums">
                      <span className="text-slate-600 truncate text-right">{bin.label}</span>
                      <div className="h-2.5 bg-slate-200/80 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full ${
                            isPos ? 'bg-teal-500' : 'bg-rose-500'
                          }`}
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                      <span className="text-slate-700 text-right">{bin.pct.toFixed(0)}%</span>
                    </div>
                  );
                })}
              </div>

              <div className="pt-2 border-t border-slate-200 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600">
                <span>Min: {mcResult.minNetProfit >= 0 ? '+' : '-'}${Math.abs(Math.round(mcResult.minNetProfit))}</span>
                <span>Mean: {mcResult.meanNetProfit >= 0 ? '+' : '-'}${Math.abs(Math.round(mcResult.meanNetProfit))}</span>
                <span>Max: +${Math.round(mcResult.maxNetProfit)}</span>
              </div>
            </div>
          </div>

          {/* Assumptions & Non-Predictive Limitations */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
            <div className="space-y-1">
              <div className="font-bold text-slate-800">Simulation Assumptions</div>
              <ul className="space-y-0.5 list-disc list-inside">
                {mcResult.assumptions.map((a, idx) => (
                  <li key={idx}>{a}</li>
                ))}
              </ul>
            </div>
            <div className="space-y-1">
              <div className="font-bold text-slate-800">Statistical Limitations</div>
              <ul className="space-y-0.5 list-disc list-inside">
                {mcResult.limitations.map((l, idx) => (
                  <li key={idx}>{l}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
