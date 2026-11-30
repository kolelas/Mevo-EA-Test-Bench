import React, { useEffect, useRef, useState } from 'react';
import { Bar, IndicatorSeries, TradeRecord } from '../types/quant';

interface CandlestickChartProps {
  bars: Bar[];
  indicators: IndicatorSeries[];
  trades: TradeRecord[];
  selectedTradeId: string | null;
  replayIndex: number | null; // null = show full history
  focusBarIndex: number | null;
  symbol: string;
  pipSize: number;
  onSelectTrade?: (trade: TradeRecord) => void;
}

export const CandlestickChart: React.FC<CandlestickChartProps> = ({
  bars,
  indicators,
  trades,
  selectedTradeId,
  replayIndex,
  focusBarIndex,
  symbol,
  pipSize,
  onSelectTrade,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const visibleLimit = replayIndex !== null ? Math.max(10, Math.min(bars.length, replayIndex + 1)) : bars.length;
  const [viewCount, setViewCount] = useState<number>(95);
  const [offsetFromEnd, setOffsetFromEnd] = useState<number>(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverY, setHoverY] = useState<number | null>(null);
  const dragRef = useRef<{ active: boolean; startX: number; startOffset: number }>({
    active: false,
    startX: 0,
    startOffset: 0,
  });

  // Reset pan when bars change substantially
  useEffect(() => {
    setOffsetFromEnd(0);
  }, [bars.length, symbol]);

  // Center chart on selected trade / focus bar
  useEffect(() => {
    if (focusBarIndex !== null && visibleLimit > 0) {
      const half = Math.floor(viewCount / 2);
      const desiredEnd = Math.min(visibleLimit, focusBarIndex + half);
      setOffsetFromEnd(Math.max(0, visibleLimit - desiredEnd));
    }
  }, [focusBarIndex, visibleLimit, viewCount]);

  // Ensure replay head stays visible
  useEffect(() => {
    if (replayIndex !== null) {
      setOffsetFromEnd(0);
    }
  }, [replayIndex]);

  const decimals = pipSize < 0.001 ? 5 : 2;
  const endIdx = Math.max(1, visibleLimit - offsetFromEnd);
  const startIdx = Math.max(0, endIdx - viewCount);
  const slice = bars.slice(startIdx, endIdx);

  const oscIndicators = indicators.filter((ind) => ind.pane === 'oscillator');
  const overlayIndicators = indicators.filter((ind) => ind.pane === 'overlay');
  const hasOsc = oscIndicators.length > 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const rect = container.getBoundingClientRect();
    const width = Math.max(320, Math.floor(rect.width));
    const height = Math.max(280, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;

    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    // Clear canvas
    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, 0, width, height);

    if (slice.length === 0) {
      ctx.fillStyle = '#64748B';
      ctx.font = '13px "DM Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Ready to test active EA — click Run Backtest to simulate historical ticks.', width / 2, height / 2);
      return;
    }

    const padLeft = 12;
    const padRight = 68;
    const padTop = 18;
    const padBottom = 26;
    const oscHeight = hasOsc ? Math.min(96, Math.floor(height * 0.22)) : 0;
    const oscGap = hasOsc ? 12 : 0;
    const mainHeight = height - padTop - padBottom - oscHeight - oscGap;
    const plotWidth = width - padLeft - padRight;

    // Price bounds
    let minPrice = Infinity;
    let maxPrice = -Infinity;
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i];
      if (b.low < minPrice) minPrice = b.low;
      if (b.high > maxPrice) maxPrice = b.high;
      for (const ind of overlayIndicators) {
        const v = ind.values[startIdx + i];
        if (v !== null && v !== undefined) {
          if (v < minPrice) minPrice = v;
          if (v > maxPrice) maxPrice = v;
        }
      }
    }

    // Include selected trade SL/TP in visible bounds if nearby
    const selectedTrade = trades.find((t) => t.id === selectedTradeId);
    if (selectedTrade) {
      if (selectedTrade.sl !== null) {
        minPrice = Math.min(minPrice, selectedTrade.sl);
        maxPrice = Math.max(maxPrice, selectedTrade.sl);
      }
      if (selectedTrade.tp !== null) {
        minPrice = Math.min(minPrice, selectedTrade.tp);
        maxPrice = Math.max(maxPrice, selectedTrade.tp);
      }
    }

    const range = Math.max(pipSize * 5, maxPrice - minPrice);
    minPrice -= range * 0.08;
    maxPrice += range * 0.08;
    const paddedRange = maxPrice - minPrice;

    const yForPrice = (p: number) =>
      padTop + mainHeight - ((p - minPrice) / paddedRange) * mainHeight;

    const candleSlot = plotWidth / Math.max(1, slice.length);
    const candleWidth = Math.max(2, Math.min(14, candleSlot * 0.66));
    const xForLocal = (localIdx: number) => padLeft + (localIdx + 0.5) * candleSlot;

    // Grid lines (price)
    ctx.strokeStyle = 'rgba(30, 41, 59, 0.7)';
    ctx.lineWidth = 1;
    const gridRows = 5;
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.fillStyle = '#64748B';
    ctx.textAlign = 'left';

    for (let g = 0; g <= gridRows; g++) {
      const y = padTop + (mainHeight * g) / gridRows;
      const price = maxPrice - (paddedRange * g) / gridRows;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();
      ctx.fillText(price.toFixed(decimals), width - padRight + 6, y + 4);
    }

    // Vertical time grid + labels
    const timeStep = Math.max(1, Math.floor(slice.length / 6));
    const firstTimeIdx = Math.min(slice.length - 1, Math.max(4, Math.floor(timeStep / 2)));
    ctx.textAlign = 'center';
    for (let i = firstTimeIdx; i < slice.length; i += timeStep) {
      const x = xForLocal(i);
      if (x < padLeft + 34 || x > width - padRight - 34) continue;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, height - padBottom);
      ctx.stroke();

      const d = new Date(slice[i].time);
      const label = `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
        d.getUTCDate()
      ).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(
        d.getUTCMinutes()
      ).padStart(2, '0')}`;
      ctx.fillStyle = '#64748B';
      ctx.fillText(label, x, height - 8);
    }

    // Draw Candlesticks
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i];
      const x = xForLocal(i);
      const isUp = b.close >= b.open;
      const color = isUp ? '#10B981' : '#EF4444';

      const yHigh = yForPrice(b.high);
      const yLow = yForPrice(b.low);
      const yOpen = yForPrice(b.open);
      const yClose = yForPrice(b.close);

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, yHigh);
      ctx.lineTo(x, yLow);
      ctx.stroke();

      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
      ctx.fillStyle = color;
      ctx.fillRect(x - candleWidth / 2, bodyTop, candleWidth, bodyH);
    }

    // Overlay Indicators
    for (const ind of overlayIndicators) {
      ctx.strokeStyle = ind.color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < slice.length; i++) {
        const val = ind.values[startIdx + i];
        if (val === null || val === undefined) continue;
        const x = xForLocal(i);
        const y = yForPrice(val);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // Selected Trade SL/TP lines and connector
    if (selectedTrade) {
      const drawLevel = (price: number, color: string, label: string) => {
        const y = yForPrice(price);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`${label} ${price.toFixed(decimals)}`, width - padRight - 6, y - 4);
        ctx.restore();
      };
      if (selectedTrade.sl !== null) drawLevel(selectedTrade.sl, '#EF4444', 'SL');
      if (selectedTrade.tp !== null) drawLevel(selectedTrade.tp, '#10B981', 'TP');
    }

    // Trade Entry & Exit Markers
    for (const t of trades) {
      if (t.entryBarIndex >= visibleLimit) continue;
      const isSelected = t.id === selectedTradeId;

      const entryInView = t.entryBarIndex >= startIdx && t.entryBarIndex < endIdx;
      const exitInView = t.exitBarIndex >= startIdx && t.exitBarIndex < endIdx && t.exitBarIndex < visibleLimit;

      // Connector line between entry and exit if both or partial in view
      if (t.exitBarIndex < visibleLimit && (entryInView || exitInView)) {
        const x1 = xForLocal(t.entryBarIndex - startIdx);
        const y1 = yForPrice(t.entryPrice);
        const x2 = xForLocal(t.exitBarIndex - startIdx);
        const y2 = yForPrice(t.exitPrice);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = t.netPnl >= 0 ? 'rgba(16,185,129,0.65)' : 'rgba(239,68,68,0.65)';
        ctx.lineWidth = isSelected ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
      }

      if (entryInView) {
        const x = xForLocal(t.entryBarIndex - startIdx);
        const bar = bars[t.entryBarIndex];
        const y = t.direction === 'long' ? yForPrice(bar.low) + 14 : yForPrice(bar.high) - 14;
        ctx.fillStyle = t.direction === 'long' ? '#3B82F6' : '#F59E0B';
        ctx.beginPath();
        if (t.direction === 'long') {
          ctx.moveTo(x, y - 7);
          ctx.lineTo(x - 5, y + 3);
          ctx.lineTo(x + 5, y + 3);
        } else {
          ctx.moveTo(x, y + 7);
          ctx.lineTo(x - 5, y - 3);
          ctx.lineTo(x + 5, y - 3);
        }
        ctx.closePath();
        ctx.fill();

        if (isSelected) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      if (exitInView) {
        const x = xForLocal(t.exitBarIndex - startIdx);
        const y = yForPrice(t.exitPrice);
        ctx.fillStyle = t.netPnl >= 0 ? '#10B981' : '#EF4444';
        ctx.beginPath();
        ctx.arc(x, y, isSelected ? 5 : 3.5, 0, Math.PI * 2);
        ctx.fill();
        if (isSelected) {
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    // Oscillator Pane
    if (hasOsc) {
      const oscTop = padTop + mainHeight + oscGap;
      ctx.strokeStyle = '#1E293B';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, oscTop);
      ctx.lineTo(width - padRight, oscTop);
      ctx.stroke();

      let oscMin = Infinity;
      let oscMax = -Infinity;
      for (const ind of oscIndicators) {
        for (let i = 0; i < slice.length; i++) {
          const v = ind.values[startIdx + i];
          if (v !== null && v !== undefined) {
            if (v < oscMin) oscMin = v;
            if (v > oscMax) oscMax = v;
          }
        }
      }
      if (!Number.isFinite(oscMin)) {
        oscMin = 0;
        oscMax = 100;
      }
      if (oscIndicators[0]?.id.includes('rsi')) {
        oscMin = 0;
        oscMax = 100;
      }
      const oscRange = Math.max(1e-6, oscMax - oscMin);
      const yOsc = (v: number) => oscTop + oscHeight - ((v - oscMin) / oscRange) * oscHeight;

      if (oscIndicators[0]?.id.includes('rsi')) {
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
        [30, 70].forEach((lvl) => {
          const y = yOsc(lvl);
          ctx.beginPath();
          ctx.moveTo(padLeft, y);
          ctx.lineTo(width - padRight, y);
          ctx.stroke();
        });
        ctx.restore();
      }

      for (const ind of oscIndicators) {
        ctx.strokeStyle = ind.color;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < slice.length; i++) {
          const v = ind.values[startIdx + i];
          if (v === null || v === undefined) continue;
          const x = xForLocal(i);
          const y = yOsc(v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }

      ctx.fillStyle = '#64748B';
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(oscIndicators.map((o) => o.label).join(' · '), padLeft + 4, oscTop + 12);
    }

    // Crosshair
    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < slice.length) {
      const cx = xForLocal(hoverIdx);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, padTop);
      ctx.lineTo(cx, height - padBottom);
      ctx.stroke();
      if (hoverY !== null && hoverY >= padTop && hoverY <= padTop + mainHeight) {
        ctx.beginPath();
        ctx.moveTo(padLeft, hoverY);
        ctx.lineTo(width - padRight, hoverY);
        ctx.stroke();
      }
      ctx.restore();
    }
  }, [
    bars,
    slice,
    indicators,
    trades,
    selectedTradeId,
    hoverIdx,
    hoverY,
    startIdx,
    endIdx,
    visibleLimit,
    hasOsc,
    decimals,
    pipSize,
  ]);

  const hoveredBar =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < slice.length
      ? slice[hoverIdx]
      : slice[slice.length - 1];

  return (
    <div className="flex flex-col h-full w-full bg-[#0B0F17] relative select-none">
      {/* Compact OHLCV + Indicator Legend Bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-1.5 border-b border-slate-800/80 text-xs bg-[#0E131D]/80">
        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-[11px]">
          <span className="font-semibold text-slate-200">{symbol}</span>
          {hoveredBar && (
            <>
              <span className="text-slate-400">
                O <span className="text-slate-200">{hoveredBar.open.toFixed(decimals)}</span>
              </span>
              <span className="text-slate-400">
                H <span className="text-emerald-400">{hoveredBar.high.toFixed(decimals)}</span>
              </span>
              <span className="text-slate-400">
                L <span className="text-rose-400">{hoveredBar.low.toFixed(decimals)}</span>
              </span>
              <span className="text-slate-400">
                C <span className="text-slate-100">{hoveredBar.close.toFixed(decimals)}</span>
              </span>
              <span className="text-slate-500">
                Spread {(hoveredBar.avgSpread / pipSize).toFixed(2)}p
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-3 text-[11px] text-slate-400">
          {overlayIndicators.map((ind) => (
            <span key={ind.id} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span
                className="inline-block w-2.5 h-0.5"
                style={{ backgroundColor: ind.color }}
                aria-hidden="true"
              />
              <span>{ind.label}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Canvas Container */}
      <div
        ref={containerRef}
        className="flex-1 min-h-[280px] relative cursor-crosshair"
        onWheel={(e) => {
          e.preventDefault();
          const delta = e.deltaY > 0 ? 12 : -12;
          setViewCount((prev) => Math.max(25, Math.min(260, prev + delta)));
        }}
        onMouseDown={(e) => {
          dragRef.current = { active: true, startX: e.clientX, startOffset: offsetFromEnd };
        }}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          setHoverY(y);
          const plotWidth = rect.width - 12 - 68;
          if (plotWidth > 0 && slice.length > 0) {
            const localIdx = Math.floor(((x - 12) / plotWidth) * slice.length);
            if (localIdx >= 0 && localIdx < slice.length) {
              setHoverIdx(localIdx);
            } else {
              setHoverIdx(null);
            }
          }
          if (dragRef.current.active) {
            const dx = e.clientX - dragRef.current.startX;
            const barsPerPx = slice.length / Math.max(1, plotWidth);
            const shift = Math.round(dx * barsPerPx);
            const maxOffset = Math.max(0, visibleLimit - 20);
            setOffsetFromEnd(
              Math.max(0, Math.min(maxOffset, dragRef.current.startOffset + shift))
            );
          }
        }}
        onMouseUp={() => {
          if (dragRef.current.active && hoverIdx !== null && onSelectTrade) {
            const globalBar = startIdx + hoverIdx;
            const nearTrade = trades.find(
              (t) => Math.abs(t.entryBarIndex - globalBar) <= 1 || Math.abs(t.exitBarIndex - globalBar) <= 1
            );
            if (nearTrade) onSelectTrade(nearTrade);
          }
          dragRef.current.active = false;
        }}
        onMouseLeave={() => {
          dragRef.current.active = false;
          setHoverIdx(null);
          setHoverY(null);
        }}
      >
        <canvas ref={canvasRef} data-testid="candlestick-canvas" className="block w-full h-full" />
      </div>
    </div>
  );
};
