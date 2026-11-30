import React, { useState } from 'react';
import { FullMt5ReportModel, TimeBucketStat } from '../engine/mt5ReportSummary';

interface Mt5FullReportViewProps {
  report: FullMt5ReportModel;
}

const formatNum = (n: number, decimals = 2) =>
  n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

const EntriesMiniChart: React.FC<{
  title: string;
  data: TimeBucketStat[];
  colorMode: 'session_hours' | 'weekday' | 'month';
}> = ({ title, data, colorMode }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = Math.max(1, ...data.map((d) => d.entries));
  const topTick = Math.ceil(maxVal / 10) * 10 || 10;
  const w = 360;
  const h = 150;
  const padL = 32;
  const padR = 8;
  const padT = 12;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const step = plotW / Math.max(1, data.length);
  const barW = Math.max(4, step * 0.62);

  return (
    <div className="card-white-bento rounded-2xl p-4 space-y-2 relative">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-bold text-slate-900">{title}</h4>
        {hoverIdx !== null && data[hoverIdx] && (
          <span className="text-[11px] font-mono tabular-nums text-sky-700 font-semibold">
            {data[hoverIdx].label}: {data[hoverIdx].entries} entries
          </span>
        )}
      </div>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full h-36 select-none overflow-visible"
        role="img"
        aria-label={title}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((frac, idx) => {
          const y = padT + plotH * (1 - frac);
          return (
            <g key={idx}>
              <line
                x1={padL}
                x2={w - padR}
                y1={y}
                y2={y}
                stroke="#E2E8F0"
                strokeWidth={1}
              />
              <text
                x={padL - 4}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-500 text-[9px] font-mono"
              >
                {Math.round(topTick * frac)}
              </text>
            </g>
          );
        })}

        {data.map((d, i) => {
          const bh = (d.entries / topTick) * plotH;
          const x = padL + i * step + (step - barW) / 2;
          const y = padT + plotH - bh;
          const fill =
            colorMode === 'session_hours'
              ? i <= 13
                ? '#0D9488'
                : '#0284C7'
              : colorMode === 'weekday'
                ? '#14B8A6'
                : '#0284C7';
          return (
            <g
              key={d.label}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <rect
                x={x}
                y={y}
                width={barW}
                height={Math.max(0, bh)}
                fill={fill}
                opacity={hoverIdx === i ? 1 : 0.85}
                rx={2}
              />
              {(data.length <= 12 || i % 2 === 0) && (
                <text
                  x={padL + i * step + step / 2}
                  y={h - 6}
                  textAnchor="middle"
                  className="fill-slate-600 text-[9px] font-mono"
                >
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

const PnLMiniChart: React.FC<{
  title: string;
  data: TimeBucketStat[];
}> = ({ title, data }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = Math.max(
    10,
    ...data.map((d) => Math.max(d.grossProfit, d.grossLoss))
  );
  const topTick = Math.ceil(maxVal / 100) * 100 || 100;
  const w = 360;
  const h = 150;
  const padL = 40;
  const padR = 8;
  const padT = 12;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const step = plotW / Math.max(1, data.length);
  const subW = Math.max(2, step * 0.34);

  return (
    <div className="card-white-bento rounded-2xl p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-bold text-slate-900">{title}</h4>
        <div className="flex items-center gap-2 text-[10px] font-mono tabular-nums">
          {hoverIdx !== null && data[hoverIdx] ? (
            <span className="text-slate-700 font-semibold">
              {data[hoverIdx].label}: +${data[hoverIdx].grossProfit.toFixed(0)} / -$
              {data[hoverIdx].grossLoss.toFixed(0)}
            </span>
          ) : (
            <>
              <span className="text-sky-700 font-semibold">Profit</span>
              <span className="text-rose-600 font-semibold">Loss</span>
            </>
          )}
        </div>
      </div>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full h-36 select-none overflow-visible"
        role="img"
        aria-label={title}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((frac, idx) => {
          const y = padT + plotH * (1 - frac);
          const val = Math.round(topTick * frac);
          return (
            <g key={idx}>
              <line
                x1={padL}
                x2={w - padR}
                y1={y}
                y2={y}
                stroke="#E2E8F0"
                strokeWidth={1}
              />
              <text
                x={padL - 4}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-500 text-[9px] font-mono"
              >
                {val >= 1000 ? `${(val / 1000).toFixed(1)}k` : val}
              </text>
            </g>
          );
        })}

        {data.map((d, i) => {
          const pH = (d.grossProfit / topTick) * plotH;
          const lH = (d.grossLoss / topTick) * plotH;
          const centerX = padL + i * step + step / 2;
          return (
            <g
              key={d.label}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <rect
                x={centerX - subW - 0.5}
                y={padT + plotH - pH}
                width={subW}
                height={Math.max(0, pH)}
                fill="#0284C7"
                opacity={hoverIdx === i ? 1 : 0.85}
                rx={1}
              />
              <rect
                x={centerX + 0.5}
                y={padT + plotH - lH}
                width={subW}
                height={Math.max(0, lH)}
                fill="#DC2626"
                opacity={hoverIdx === i ? 1 : 0.85}
                rx={1}
              />
              {(data.length <= 12 || i % 2 === 0) && (
                <text
                  x={centerX}
                  y={h - 6}
                  textAnchor="middle"
                  className="fill-slate-600 text-[9px] font-mono"
                >
                  {d.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

export const Mt5FullReportView: React.FC<Mt5FullReportViewProps> = ({ report }) => {
  return (
    <div className="space-y-5 text-slate-900">
      {/* Crisp White MT5 Strategy Tester Statistics Table */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-slate-900">
            MT5 Strategy Tester Technical Statement
          </h3>
          <div className="flex items-center gap-3 text-xs font-mono tabular-nums">
            <span className="text-slate-600">
              History Quality:{' '}
              <strong className="text-emerald-700">{report.historyQualityPct}%</strong>
            </span>
            <span className="text-slate-300">·</span>
            <span className="text-slate-600">
              Bars: <strong className="text-slate-900">{report.bars.toLocaleString()}</strong>
            </span>
            <span className="text-slate-300">·</span>
            <span className="text-slate-600">
              Ticks: <strong className="text-slate-900">{report.ticks.toLocaleString()}</strong>
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">History Quality</td>
                <td className="py-2 px-4 text-right text-emerald-700 font-bold">{report.historyQualityPct}%</td>
                <td className="py-2 px-4 font-sans text-slate-600">Ticks</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.ticks.toLocaleString()}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Symbols</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.symbols}</td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">Bars</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.bars.toLocaleString()}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Initial Deposit</td>
                <td className="py-2 px-4 text-right text-slate-900">{formatNum(report.initialDeposit)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Margin Level</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.marginLevelPct > 0 ? `${report.marginLevelPct.toFixed(2)}%` : '—'}
                </td>
              </tr>
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">Total Net Profit</td>
                <td
                  className={`py-2 px-4 text-right font-bold ${
                    report.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                  }`}
                >
                  {formatNum(report.netProfit)}
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Balance Drawdown Absolute</td>
                <td className="py-2 px-4 text-right text-slate-800">{formatNum(report.balanceDdAbs)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Equity Drawdown Absolute</td>
                <td className="py-2 px-4 text-right text-slate-800">{formatNum(report.equityDdAbs)}</td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">Gross Profit</td>
                <td className="py-2 px-4 text-right text-emerald-700 font-semibold">{formatNum(report.grossProfit)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Balance Drawdown Maximal</td>
                <td className="py-2 px-4 text-right text-rose-600">
                  {formatNum(report.balanceDdMax)} ({report.balanceDdMaxPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Equity Drawdown Maximal</td>
                <td className="py-2 px-4 text-right text-rose-600">
                  {formatNum(report.equityDdMax)} ({report.equityDdMaxPct.toFixed(2)}%)
                </td>
              </tr>
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">Gross Loss</td>
                <td className="py-2 px-4 text-right text-rose-600">{formatNum(report.grossLoss)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Balance Drawdown Relative</td>
                <td className="py-2 px-4 text-right text-slate-800">
                  {report.balanceDdRelPct.toFixed(2)}% ({formatNum(report.balanceDdRelAbs)})
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Equity Drawdown Relative</td>
                <td className="py-2 px-4 text-right text-slate-800">
                  {report.equityDdRelPct.toFixed(2)}% ({formatNum(report.equityDdRelAbs)})
                </td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">Profit Factor</td>
                <td className="py-2 px-4 text-right text-slate-900 font-semibold">{report.profitFactor.toFixed(2)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Expected Payoff</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.expectedPayoff.toFixed(2)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Z-Score</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.zScore.toFixed(2)} ({report.zScoreConfidencePct.toFixed(2)}%)
                </td>
              </tr>
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">Recovery Factor</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.recoveryFactor.toFixed(2)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">Sharpe Ratio</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.sharpeRatio.toFixed(2)}</td>
                <td className="py-2 px-4 font-sans text-slate-600">LR Correlation</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.lrCorrelation.toFixed(2)}</td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">AHPR</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.ahpr.toFixed(4)} ({report.ahprPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">GHPR</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.ghpr.toFixed(4)} ({report.ghprPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">LR Standard Error</td>
                <td className="py-2 px-4 text-right text-slate-900">{formatNum(report.lrStandardError)}</td>
              </tr>
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">Total Trades / Deals</td>
                <td className="py-2 px-4 text-right text-slate-900 font-semibold">
                  {report.totalTrades} / {report.totalDeals}
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Short Trades (won %)</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.shortTrades} ({report.shortWinPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Long Trades (won %)</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.longTrades} ({report.longWinPct.toFixed(2)}%)
                </td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">Profit Trades (% of total)</td>
                <td className="py-2 px-4 text-right text-emerald-700 font-semibold">
                  {report.profitTrades} ({report.profitTradesPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Loss Trades (% of total)</td>
                <td className="py-2 px-4 text-right text-rose-600 font-semibold">
                  {report.lossTrades} ({report.lossTradesPct.toFixed(2)}%)
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">OnTester result</td>
                <td className="py-2 px-4 text-right text-slate-900">{report.onTesterResult}</td>
              </tr>
              <tr className="bg-slate-50/70">
                <td className="py-2 px-4 font-sans text-slate-600">Largest profit / loss trade</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  <span className="text-emerald-700">{formatNum(report.largestProfit)}</span> /{' '}
                  <span className="text-rose-600">{formatNum(report.largestLoss)}</span>
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Average profit / loss trade</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  <span className="text-emerald-700">{formatNum(report.avgProfitTrade)}</span> /{' '}
                  <span className="text-rose-600">{formatNum(report.avgLossTrade)}</span>
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Avg consecutive wins / losses</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {report.avgConsecWins} / {report.avgConsecLosses}
                </td>
              </tr>
              <tr>
                <td className="py-2 px-4 font-sans text-slate-600">Max consecutive wins ($)</td>
                <td className="py-2 px-4 text-right text-emerald-700">
                  {report.maxConsecWinsCount} ({formatNum(report.maxConsecWinsDollars)})
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Max consecutive losses ($)</td>
                <td className="py-2 px-4 text-right text-rose-600">
                  {report.maxConsecLossesCount} ({formatNum(report.maxConsecLossesDollars)})
                </td>
                <td className="py-2 px-4 font-sans text-slate-600">Maximal consec profit / loss</td>
                <td className="py-2 px-4 text-right text-slate-900">
                  {formatNum(report.maxConsecProfitDollars)} ({report.maxConsecProfitCount}) /{' '}
                  {formatNum(report.maxConsecLossDollars)} ({report.maxConsecLossCount})
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* 6 MT5 Time-Based Distribution Charts (3x2 Grid) */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <EntriesMiniChart
          title="Entries by hours (Asia, Europe, USA)"
          data={report.byHour}
          colorMode="session_hours"
        />
        <EntriesMiniChart
          title="Entries by weekdays"
          data={report.byWeekday}
          colorMode="weekday"
        />
        <EntriesMiniChart
          title="Entries by months"
          data={report.byMonth}
          colorMode="month"
        />
        <PnLMiniChart title="Profits and losses by hours" data={report.byHour} />
        <PnLMiniChart title="Profits and losses by weekdays" data={report.byWeekday} />
        <PnLMiniChart title="Profits and losses by months" data={report.byMonth} />
      </section>
    </div>
  );
};
