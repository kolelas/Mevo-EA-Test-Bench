import React, { useMemo } from 'react';
import type { PropEvaluationRunResult, PropEvaluationTimelinePoint } from '../../types/quant';

interface PropEvaluationChartsProps {
  selectedResult: PropEvaluationRunResult | null;
  comparisonResults: PropEvaluationRunResult[];
  onSelectProfileId?: (profileId: string) => void;
}

function downsampleTimeline(
  points: PropEvaluationTimelinePoint[],
  maxPoints = 180
): PropEvaluationTimelinePoint[] {
  if (points.length <= maxPoints) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  const idxs = new Set<number>([0, points.length - 1]);
  for (let i = 1; i < maxPoints - 1; i++) {
    idxs.add(Math.round(i * step));
  }
  return Array.from(idxs)
    .sort((a, b) => a - b)
    .map((idx) => points[idx]);
}

function formatShortDate(ts: number): string {
  if (!Number.isFinite(ts)) return '--';
  return new Date(ts).toISOString().slice(5, 10);
}

export const PropEvaluationCharts: React.FC<PropEvaluationChartsProps> = ({
  selectedResult,
  comparisonResults,
  onSelectProfileId,
}) => {
  const sampled = useMemo(
    () => (selectedResult ? downsampleTimeline(selectedResult.timeline, 180) : []),
    [selectedResult]
  );

  // 1. Equity Curve + Profit Target & Drawdown Floor Thresholds
  const equityGeometry = useMemo(() => {
    const w = 560;
    const h = 210;
    const padL = 56;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;

    if (!selectedResult || sampled.length < 2) return null;

    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of sampled) {
      minY = Math.min(
        minY,
        p.scaledEquity,
        p.scaledBalance,
        p.overallFloorBalance,
        p.dailyFloorBalance
      );
      maxY = Math.max(
        maxY,
        p.scaledEquity,
        p.scaledBalance,
        p.profitObjectiveTarget
      );
    }
    const span = Math.max(100, maxY - minY);
    minY = Math.max(0, minY - span * 0.06);
    maxY = maxY + span * 0.06;
    const effSpan = Math.max(1, maxY - minY);

    const toX = (i: number) => padL + (i / Math.max(1, sampled.length - 1)) * innerW;
    const toY = (v: number) => padT + innerH - ((v - minY) / effSpan) * innerH;

    const equityPath = sampled
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.scaledEquity).toFixed(1)}`)
      .join(' ');
    const balancePath = sampled
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.scaledBalance).toFixed(1)}`)
      .join(' ');
    const overallFloorPath = sampled
      .map(
        (p, i) =>
          `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.overallFloorBalance).toFixed(1)}`
      )
      .join(' ');
    const dailyFloorPath = sampled
      .map(
        (p, i) =>
          `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.dailyFloorBalance).toFixed(1)}`
      )
      .join(' ');

    const targetY = toY(sampled[0].profitObjectiveTarget);
    const lastPt = sampled[sampled.length - 1];
    const lastX = toX(sampled.length - 1);
    const lastEqY = toY(lastPt.scaledEquity);
    const yTicks = [0, 0.5, 1].map((t) => minY + t * effSpan);

    return {
      w,
      h,
      padL,
      padR,
      padT,
      padB,
      equityPath,
      balancePath,
      overallFloorPath,
      dailyFloorPath,
      targetY,
      lastX,
      lastEqY,
      yTicks,
      toY,
      firstDate: formatShortDate(sampled[0].time),
      lastDate: formatShortDate(lastPt.time),
    };
  }, [selectedResult, sampled]);

  // 2. Daily & Overall Drawdown + Underwater Progression
  const drawdownGeometry = useMemo(() => {
    const w = 560;
    const h = 210;
    const padL = 48;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;

    if (!selectedResult || sampled.length < 2) return null;

    const profile = selectedResult.profileSnapshot;
    const maxObserved = Math.max(
      profile.maxOverallLossPct,
      profile.dailyLossLimitPct,
      ...sampled.map((p) => Math.max(p.dailyDrawdownPct, p.overallDrawdownPct, p.underwaterPct))
    );
    const yMax = Math.max(2, Math.ceil(maxObserved * 1.15));

    const toX = (i: number) => padL + (i / Math.max(1, sampled.length - 1)) * innerW;
    const toY = (pct: number) => padT + (Math.min(yMax, Math.max(0, pct)) / yMax) * innerH;

    const dailyPath = sampled
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.dailyDrawdownPct).toFixed(1)}`)
      .join(' ');
    const overallPath = sampled
      .map(
        (p, i) =>
          `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.overallDrawdownPct).toFixed(1)}`
      )
      .join(' ');
    const underwaterArea = `${sampled
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.underwaterPct).toFixed(1)}`)
      .join(' ')} L${toX(sampled.length - 1).toFixed(1)},${toY(0).toFixed(1)} L${toX(0).toFixed(1)},${toY(0).toFixed(1)} Z`;

    return {
      w,
      h,
      padL,
      padR,
      padT,
      dailyPath,
      overallPath,
      underwaterArea,
      dailyLimitY: toY(profile.dailyLossLimitPct),
      overallLimitY: toY(profile.maxOverallLossPct),
      yMax,
      toY,
      firstDate: formatShortDate(sampled[0].time),
      lastDate: formatShortDate(sampled[sampled.length - 1].time),
    };
  }, [selectedResult, sampled]);

  // 3. Profit Objective Progress & Evaluation Timeline
  const progressGeometry = useMemo(() => {
    const w = 560;
    const h = 195;
    const padL = 48;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const innerW = w - padL - padR;
    const innerH = h - padT - padB;

    if (!selectedResult || sampled.length < 2) return null;

    let minPct = Math.min(-25, ...sampled.map((p) => p.profitProgressPct));
    let maxPct = Math.max(105, ...sampled.map((p) => p.profitProgressPct));
    const span = Math.max(20, maxPct - minPct);
    minPct -= span * 0.05;
    maxPct += span * 0.05;
    const effSpan = Math.max(1, maxPct - minPct);

    const toX = (i: number) => padL + (i / Math.max(1, sampled.length - 1)) * innerW;
    const toY = (pct: number) => padT + innerH - ((pct - minPct) / effSpan) * innerH;

    const path = sampled
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.profitProgressPct).toFixed(1)}`)
      .join(' ');

    return {
      w,
      h,
      padL,
      padR,
      path,
      target100Y: toY(100),
      zeroY: toY(0),
      toY,
      firstDate: formatShortDate(sampled[0].time),
      lastDate: formatShortDate(sampled[sampled.length - 1].time),
    };
  }, [selectedResult, sampled]);

  const maxDurationDays = Math.max(
    1,
    ...comparisonResults.map((r) => r.compliantCalendarDays)
  );

  if (!selectedResult) {
    return (
      <div className="card-purple-glass rounded-xl p-6 text-center text-xs text-purple-200/80">
        Select or run an active evaluation profile to render Equity Thresholds, Drawdown Progression, Profit Objective Timeline, and Multi-Profile Comparison charts.
      </div>
    );
  }

  return (
    <div data-testid="prop-eval-charts-grid" className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
      {/* Chart 1: Simulated Equity & Rules Thresholds */}
      <div className="card-purple-glass rounded-xl p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-white">
            Simulated Equity &amp; Thresholds · {selectedResult.profileName}
          </span>
          <div className="flex flex-wrap items-center gap-2.5 text-[10px] text-purple-200/80">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-purple-400 inline-block" /> Equity
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-emerald-400 inline-block" /> Target (+
              {selectedResult.profileSnapshot.profitObjectivePct}%)
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-amber-400 inline-block" /> Daily Floor
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-rose-400 inline-block" /> Overall Floor
            </span>
          </div>
        </div>
        {equityGeometry ? (
          <svg
            viewBox={`0 0 ${equityGeometry.w} ${equityGeometry.h}`}
            role="img"
            aria-label="Simulated equity curve and rule threshold lines"
            className="w-full h-48 block"
          >
            {equityGeometry.yTicks.map((val, idx) => {
              const y = equityGeometry.toY(val);
              return (
                <g key={idx}>
                  <line
                    x1={equityGeometry.padL}
                    x2={equityGeometry.w - equityGeometry.padR}
                    y1={y}
                    y2={y}
                    stroke="rgba(192,132,252,0.16)"
                    strokeWidth={1}
                  />
                  <text
                    x={equityGeometry.padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fill="#D8B4FE"
                    fontSize="9"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    ${Math.round(val).toLocaleString()}
                  </text>
                </g>
              );
            })}
            <line
              x1={equityGeometry.padL}
              x2={equityGeometry.w - equityGeometry.padR}
              y1={equityGeometry.targetY}
              y2={equityGeometry.targetY}
              stroke="#34D399"
              strokeDasharray="4,3"
              strokeWidth={1.2}
            />
            <path
              d={equityGeometry.dailyFloorPath}
              fill="none"
              stroke="rgba(251,191,36,0.65)"
              strokeDasharray="2,3"
              strokeWidth={1}
            />
            <path
              d={equityGeometry.overallFloorPath}
              fill="none"
              stroke="#FB7185"
              strokeDasharray="4,3"
              strokeWidth={1.3}
            />
            <path
              d={equityGeometry.balancePath}
              fill="none"
              stroke="rgba(52,211,153,0.68)"
              strokeWidth={1.4}
            />
            <path
              d={equityGeometry.equityPath}
              fill="none"
              stroke="#C084FC"
              strokeWidth={2.2}
            />
            {(selectedResult.status === 'failed' || selectedResult.status === 'passed') && (
              <circle
                cx={equityGeometry.lastX}
                cy={equityGeometry.lastEqY}
                r={4.5}
                fill={selectedResult.status === 'passed' ? '#10B981' : '#F43F5E'}
                stroke="#130929"
                strokeWidth={1.5}
              />
            )}
            <text
              x={equityGeometry.padL}
              y={equityGeometry.h - 6}
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {equityGeometry.firstDate}
            </text>
            <text
              x={equityGeometry.w - equityGeometry.padR}
              y={equityGeometry.h - 6}
              textAnchor="end"
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {equityGeometry.lastDate}
            </text>
          </svg>
        ) : (
          <div className="h-44 flex items-center justify-center text-xs text-purple-200/70">
            Insufficient timeline data for this profile ({selectedResult.status}).
          </div>
        )}
      </div>

      {/* Chart 2: Daily & Overall Drawdown + Underwater Curve */}
      <div className="card-purple-glass rounded-xl p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-white">
            Daily &amp; Overall Drawdown Progression (Underwater)
          </span>
          <div className="flex flex-wrap items-center gap-2.5 text-[10px] text-purple-200/80">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-amber-400 inline-block" /> Daily DD %
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-0.5 bg-rose-400 inline-block" /> Overall DD %
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2 bg-purple-400/35 inline-block" /> Underwater
            </span>
          </div>
        </div>
        {drawdownGeometry ? (
          <svg
            viewBox={`0 0 ${drawdownGeometry.w} ${drawdownGeometry.h}`}
            role="img"
            aria-label="Daily and overall drawdown progression chart"
            className="w-full h-48 block"
          >
            {[0, drawdownGeometry.yMax / 2, drawdownGeometry.yMax].map((pct, idx) => {
              const y = drawdownGeometry.toY(pct);
              return (
                <g key={idx}>
                  <line
                    x1={drawdownGeometry.padL}
                    x2={drawdownGeometry.w - drawdownGeometry.padR}
                    y1={y}
                    y2={y}
                    stroke="rgba(192,132,252,0.16)"
                    strokeWidth={1}
                  />
                  <text
                    x={drawdownGeometry.padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fill="#D8B4FE"
                    fontSize="9"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    -{pct.toFixed(1)}%
                  </text>
                </g>
              );
            })}
            <path d={drawdownGeometry.underwaterArea} fill="rgba(168,85,247,0.22)" />
            <line
              x1={drawdownGeometry.padL}
              x2={drawdownGeometry.w - drawdownGeometry.padR}
              y1={drawdownGeometry.dailyLimitY}
              y2={drawdownGeometry.dailyLimitY}
              stroke="#FBBF24"
              strokeDasharray="3,3"
              strokeWidth={1.1}
            />
            <line
              x1={drawdownGeometry.padL}
              x2={drawdownGeometry.w - drawdownGeometry.padR}
              y1={drawdownGeometry.overallLimitY}
              y2={drawdownGeometry.overallLimitY}
              stroke="#FB7185"
              strokeDasharray="4,3"
              strokeWidth={1.2}
            />
            <path
              d={drawdownGeometry.dailyPath}
              fill="none"
              stroke="#FBBF24"
              strokeWidth={1.6}
            />
            <path
              d={drawdownGeometry.overallPath}
              fill="none"
              stroke="#FB7185"
              strokeWidth={1.9}
            />
            <text
              x={drawdownGeometry.padL}
              y={drawdownGeometry.h - 6}
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {drawdownGeometry.firstDate}
            </text>
            <text
              x={drawdownGeometry.w - drawdownGeometry.padR}
              y={drawdownGeometry.h - 6}
              textAnchor="end"
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {drawdownGeometry.lastDate}
            </text>
          </svg>
        ) : (
          <div className="h-44 flex items-center justify-center text-xs text-purple-200/70">
            Insufficient drawdown points for this profile.
          </div>
        )}
      </div>

      {/* Chart 3: Profit Objective Progress & Evaluation Timeline */}
      <div className="card-purple-glass rounded-xl p-3.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-white">
            Profit Objective Progress Timeline
          </span>
          <span className="font-mono text-[10px] text-purple-300">
            {selectedResult.profitObjectiveProgressPct.toFixed(1)}% of +
            {selectedResult.profileSnapshot.profitObjectivePct}% target
          </span>
        </div>
        {progressGeometry ? (
          <svg
            viewBox={`0 0 ${progressGeometry.w} ${progressGeometry.h}`}
            role="img"
            aria-label="Profit objective progress over evaluation timeline"
            className="w-full h-44 block"
          >
            <line
              x1={progressGeometry.padL}
              x2={progressGeometry.w - progressGeometry.padR}
              y1={progressGeometry.zeroY}
              y2={progressGeometry.zeroY}
              stroke="rgba(192,132,252,0.28)"
              strokeWidth={1}
            />
            <text
              x={progressGeometry.padL - 6}
              y={progressGeometry.zeroY + 3}
              textAnchor="end"
              fill="#D8B4FE"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              0%
            </text>
            <line
              x1={progressGeometry.padL}
              x2={progressGeometry.w - progressGeometry.padR}
              y1={progressGeometry.target100Y}
              y2={progressGeometry.target100Y}
              stroke="#34D399"
              strokeDasharray="4,3"
              strokeWidth={1.3}
            />
            <text
              x={progressGeometry.padL - 6}
              y={progressGeometry.target100Y + 3}
              textAnchor="end"
              fill="#34D399"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              100%
            </text>
            <path
              d={progressGeometry.path}
              fill="none"
              stroke="#A855F7"
              strokeWidth={2.2}
            />
            <text
              x={progressGeometry.padL}
              y={progressGeometry.h - 6}
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {progressGeometry.firstDate}
            </text>
            <text
              x={progressGeometry.w - progressGeometry.padR}
              y={progressGeometry.h - 6}
              textAnchor="end"
              fill="#A78BFA"
              fontSize="9"
              fontFamily="JetBrains Mono, monospace"
            >
              {progressGeometry.lastDate}
            </text>
          </svg>
        ) : (
          <div className="h-40 flex items-center justify-center text-xs text-purple-200/70">
            Insufficient timeline points to plot progress.
          </div>
        )}
      </div>

      {/* Chart 4: Multi-Profile Comparison */}
      <div className="card-purple-glass rounded-xl p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-white">
            Multi-Profile Comparison (Duration, DD, Progress)
          </span>
          <div className="flex items-center gap-2.5 text-[10px] text-purple-200/80">
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-1.5 rounded-sm bg-emerald-400 inline-block" /> Duration
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-1.5 rounded-sm bg-purple-400 inline-block" /> Objective
            </span>
            <span className="font-mono text-purple-300">({comparisonResults.length})</span>
          </div>
        </div>
        <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
          {comparisonResults.map((row) => {
            const isSelected = row.profileId === selectedResult.profileId;
            const durPct = Math.max(4, Math.min(100, (row.compliantCalendarDays / maxDurationDays) * 100));
            const progPct = Math.max(0, Math.min(100, row.profitObjectiveProgressPct));
            const statusColor =
              row.status === 'passed'
                ? 'bg-emerald-400'
                : row.status === 'compliant_ended'
                  ? 'bg-purple-400'
                  : row.status === 'failed'
                    ? 'bg-rose-400'
                    : 'bg-amber-400';

            return (
              <button
                key={row.profileId}
                type="button"
                onClick={() => onSelectProfileId?.(row.profileId)}
                className={`w-full text-left p-2 rounded-lg border transition-colors cursor-pointer space-y-1.5 ${
                  isSelected
                    ? 'bg-purple-500/25 border-purple-300/70 shadow-[0_0_16px_rgba(168,85,247,0.3)]'
                    : 'card-purple-glass-inner hover:border-purple-400/50'
                }`}
              >
                <div className="flex items-start justify-between gap-2 text-[10px]">
                  <span className="font-semibold text-white leading-tight">
                    {row.profileName}
                    {row.profileVersion ? ` (v${row.profileVersion})` : ''}
                  </span>
                  <span className="font-mono text-purple-200 shrink-0">
                    {row.compliantCalendarDays.toFixed(1)}d · DD -{row.maxOverallDrawdownPct.toFixed(1)}% · Obj{' '}
                    {row.profitObjectiveProgressPct.toFixed(0)}%
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="h-1.5 bg-white/10 rounded-full overflow-hidden" title="Compliant duration share">
                    <div
                      className={`h-full rounded-full ${statusColor}`}
                      style={{ width: `${durPct}%` }}
                    />
                  </div>
                  <div className="h-1.5 bg-white/10 rounded-full overflow-hidden" title="Profit objective progress">
                    <div
                      className="h-full rounded-full bg-purple-400"
                      style={{ width: `${progPct}%` }}
                    />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
