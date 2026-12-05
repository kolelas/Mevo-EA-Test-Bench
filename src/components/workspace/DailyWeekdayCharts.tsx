import React from 'react';
import type { DailyPnlPoint, WeekdayPerformancePoint } from '../../engine/workspaceHelpers';

interface DailyWeekdayChartsProps {
  dailyPnl: DailyPnlPoint[];
  weekdayPerf: WeekdayPerformancePoint[];
}

export const DailyWeekdayCharts: React.FC<DailyWeekdayChartsProps> = ({
  dailyPnl,
  weekdayPerf,
}) => {
  const maxDailyAbs = Math.max(
    1,
    ...dailyPnl.map((d) => Math.abs(d.netProfit))
  );
  const maxWeekdayAbs = Math.max(
    1,
    ...weekdayPerf.map((d) => Math.abs(d.netProfit))
  );

  const visibleDaily = dailyPnl.slice(-24);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
      {/* Net Daily P&L (USD) */}
      <div className="bg-[#0F0B20] border border-violet-400/20 rounded-xl p-3.5 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-100">Net Daily P&amp;L (USD)</span>
          <span className="text-[10px] font-mono text-violet-300/80">
            {dailyPnl.length > 0 ? `${dailyPnl.length} active days` : 'No closed days'}
          </span>
        </div>

        {visibleDaily.length === 0 ? (
          <div className="h-32 flex items-center justify-center text-[11px] text-slate-400">
            Execute a backtest with closed trades to view daily P&amp;L bars.
          </div>
        ) : (
          <div className="h-32 flex items-end gap-1 pt-3 pb-1 px-1 border-b border-violet-400/15 relative">
            <div className="absolute left-0 right-0 top-1/2 border-t border-dashed border-violet-300/20 pointer-events-none" />
            {visibleDaily.map((day) => {
              const pct = Math.max(8, Math.round((Math.abs(day.netProfit) / maxDailyAbs) * 46));
              const isPos = day.netProfit >= 0;
              return (
                <div
                  key={day.date}
                  className="flex-1 h-full flex flex-col items-center justify-center group relative min-w-[6px]"
                  title={`${day.date}: ${isPos ? '+' : '-'}$${Math.abs(day.netProfit).toFixed(2)} (${day.trades} trades)`}
                >
                  <div className="w-full h-1/2 flex items-end justify-center">
                    {isPos && (
                      <div
                        className="w-full max-w-[14px] rounded-t bg-emerald-400/90 group-hover:bg-emerald-300 transition-colors"
                        style={{ height: `${pct * 2}%` }}
                      />
                    )}
                  </div>
                  <div className="w-full h-1/2 flex items-start justify-center">
                    {!isPos && (
                      <div
                        className="w-full max-w-[14px] rounded-b bg-rose-500/90 group-hover:bg-rose-400 transition-colors"
                        style={{ height: `${pct * 2}%` }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {visibleDaily.length > 0 && (
          <div className="flex justify-between text-[10px] font-mono text-slate-400">
            <span>{visibleDaily[0].label}</span>
            <span>{visibleDaily[Math.floor(visibleDaily.length / 2)]?.label}</span>
            <span>{visibleDaily[visibleDaily.length - 1].label}</span>
          </div>
        )}
      </div>

      {/* Weekday Performance (USD) */}
      <div className="bg-[#0F0B20] border border-violet-400/20 rounded-xl p-3.5 space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-100">Weekday Performance (USD)</span>
          <span className="text-[10px] font-mono text-violet-300/80">Mon–Sun UTC</span>
        </div>

        <div className="space-y-1.5 pt-1">
          {weekdayPerf.map((row) => {
            const widthPct =
              row.trades > 0
                ? Math.max(4, Math.round((Math.abs(row.netProfit) / maxWeekdayAbs) * 100))
                : 0;
            const isPos = row.netProfit >= 0;
            return (
              <div key={row.dayLabel} className="grid grid-cols-12 items-center gap-2 text-[11px] font-mono">
                <span className="col-span-2 text-slate-400">{row.dayLabel}</span>
                <div className="col-span-6 h-2.5 bg-violet-500/10 rounded-full overflow-hidden">
                  {row.trades > 0 && (
                    <div
                      className={`h-full rounded-full ${
                        isPos ? 'bg-emerald-400' : 'bg-rose-500'
                      }`}
                      style={{ width: `${widthPct}%` }}
                    />
                  )}
                </div>
                <span
                  className={`col-span-4 text-right tabular-nums ${
                    row.trades === 0
                      ? 'text-slate-500'
                      : isPos
                        ? 'text-emerald-300'
                        : 'text-rose-400'
                  }`}
                >
                  {row.trades === 0
                    ? '--'
                    : `${isPos ? '+' : '-'}$${Math.abs(row.netProfit).toFixed(0)}`}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
