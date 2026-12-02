import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { EquityPoint, TradeRecord } from '../types/quant';
import {
  buildCumulativeProfitSeries,
  CumulativeProfitPoint,
  extractSignificantTradeEvents,
  SignificantTradeEvent,
} from '../engine/equityEvents';

interface D3EquityChartProps {
  points: EquityPoint[];
  trades: TradeRecord[];
  initialCapital: number;
  pipSize?: number;
  height?: number;
  theme?: 'dark' | 'light';
}

export const D3EquityChart: React.FC<D3EquityChartProps> = ({
  points,
  trades,
  initialCapital,
  pipSize = 0.0001,
  height = 330,
  theme = 'dark',
}) => {
  const isLight = theme === 'light';
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const zoomBehaviorRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);

  const [width, setWidth] = useState<number>(840);
  const [unitMode, setUnitMode] = useState<'usd' | 'pct'>('usd');
  const [eventMode, setEventMode] = useState<'key' | 'all'>('key');
  const [zoomTransform, setZoomTransform] = useState<d3.ZoomTransform>(d3.zoomIdentity);
  const [hoverPoint, setHoverPoint] = useState<CumulativeProfitPoint | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<SignificantTradeEvent | null>(null);

  const series = useMemo(
    () => buildCumulativeProfitSeries(points, initialCapital),
    [points, initialCapital]
  );

  const events = useMemo(
    () => extractSignificantTradeEvents(trades, points, initialCapital, eventMode),
    [trades, points, initialCapital, eventMode]
  );

  // Pick initial featured event (largest win or peak) when result updates
  useEffect(() => {
    const featured =
      events.find((e) => e.category === 'peak_equity') ||
      events.find((e) => e.category === 'largest_win') ||
      events[0] ||
      null;
    setSelectedEvent(featured);
    setZoomTransform(d3.zoomIdentity);
  }, [points, trades]);

  // Responsive container width observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120) setWidth(Math.floor(rect.width));
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Layout geometry
  const margin = { top: 20, right: 24, bottom: 26, left: 66 };
  const innerWidth = Math.max(200, width - margin.left - margin.right);
  const innerHeight = Math.max(180, height - margin.top - margin.bottom);
  const gap = 16;
  const ddHeight = 52;
  const eqHeight = Math.max(110, innerHeight - ddHeight - gap);

  // Base scales (pad 10px horizontally so first/last trade markers & rings never clip)
  const baseXScale = useMemo(() => {
    const xMin = 10;
    const xMax = Math.max(20, innerWidth - 10);
    if (series.length < 2) {
      const now = Date.now();
      return d3.scaleTime().domain([new Date(now - 86_400_000), new Date(now)]).range([xMin, xMax]);
    }
    return d3
      .scaleTime()
      .domain([series[0].date, series[series.length - 1].date])
      .range([xMin, xMax]);
  }, [series, innerWidth]);

  const xScale = useMemo(
    () => zoomTransform.rescaleX(baseXScale),
    [zoomTransform, baseXScale]
  );

  const valueAccessor = (d: CumulativeProfitPoint) =>
    unitMode === 'usd' ? d.cumulativeProfit : d.cumulativeProfitPct;

  const eventValueAccessor = (e: SignificantTradeEvent) =>
    unitMode === 'usd' ? e.cumulativeProfit : e.cumulativeProfitPct;

  const yScale = useMemo(() => {
    if (series.length === 0) {
      return d3.scaleLinear().domain([-100, 100]).range([eqHeight, 0]);
    }
    const [d0, d1] = xScale.domain();
    const visible = series.filter((d) => d.date >= d0 && d.date <= d1);
    const activeSet = visible.length >= 2 ? visible : series;

    let minV = 0;
    let maxV = 0;
    for (const d of activeSet) {
      const v = valueAccessor(d);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const span = Math.max(unitMode === 'usd' ? 50 : 0.5, maxV - minV);
    return d3
      .scaleLinear()
      .domain([minV - span * 0.14, maxV + span * 0.18])
      .nice()
      .range([eqHeight, 0]);
  }, [series, xScale, eqHeight, unitMode]);

  const ddScale = useMemo(() => {
    const maxDd = d3.max(series, (d) => d.drawdownPct) ?? 1;
    return d3
      .scaleLinear()
      .domain([0, Math.max(1, maxDd * 1.15)])
      .range([0, ddHeight]);
  }, [series, ddHeight]);

  // Attach d3.zoom to SVG
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const zoom = d3
      .zoom<SVGSVGElement, unknown>()
      .scaleExtent([1, 14])
      .translateExtent([
        [0, 0],
        [width, height],
      ])
      .extent([
        [0, 0],
        [width, height],
      ])
      .on('zoom', (event) => {
        setZoomTransform(event.transform);
      });

    zoomBehaviorRef.current = zoom;
    const sel = d3.select(svgEl);
    sel.call(zoom);

    return () => {
      sel.on('.zoom', null);
    };
  }, [width, height]);

  // Render D3 axes
  const xAxisRef = useRef<SVGGElement>(null);
  const yAxisRef = useRef<SVGGElement>(null);
  const ddAxisRef = useRef<SVGGElement>(null);

  useEffect(() => {
    const axisStroke = isLight ? '#CBD5E1' : '#1E293B';
    const xFill = isLight ? '#64748B' : '#64748B';
    const yFill = isLight ? '#475569' : '#94A3B8';

    if (xAxisRef.current) {
      const [d0, d1] = xScale.domain();
      const spanDays = (d1.getTime() - d0.getTime()) / 86_400_000;
      const tickCount = Math.max(3, Math.min(7, Math.floor(innerWidth / 150)));
      const fmt = spanDays <= 8 ? d3.utcFormat('%b %d %H:%M') : d3.utcFormat('%b %d');
      const xAxis = d3
        .axisBottom<Date>(xScale)
        .ticks(tickCount)
        .tickFormat((d) => fmt(d));
      d3.select(xAxisRef.current)
        .call(xAxis)
        .call((g) => g.select('.domain').attr('stroke', axisStroke))
        .call((g) => g.selectAll('.tick line').attr('stroke', axisStroke))
        .call((g) =>
          g
            .selectAll('.tick text')
            .attr('fill', xFill)
            .attr('font-size', '10px')
            .attr('font-family', '"JetBrains Mono", monospace')
        );
    }

    if (yAxisRef.current) {
      const yAxis = d3
        .axisLeft<number>(yScale)
        .ticks(5)
        .tickFormat((v) =>
          unitMode === 'usd'
            ? `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(0)}`
            : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`
        );
      d3.select(yAxisRef.current)
        .call(yAxis)
        .call((g) => g.select('.domain').attr('stroke', axisStroke))
        .call((g) => g.selectAll('.tick line').attr('stroke', axisStroke))
        .call((g) =>
          g
            .selectAll('.tick text')
            .attr('fill', yFill)
            .attr('font-size', '10px')
            .attr('font-family', '"JetBrains Mono", monospace')
        );
    }

    if (ddAxisRef.current) {
      const ddAxis = d3
        .axisLeft<number>(ddScale)
        .ticks(2)
        .tickFormat((v) => (v <= 0.001 ? '0.0%' : `-${v.toFixed(1)}%`));
      d3.select(ddAxisRef.current)
        .call(ddAxis)
        .call((g) => g.select('.domain').attr('stroke', axisStroke))
        .call((g) => g.selectAll('.tick line').attr('stroke', axisStroke))
        .call((g) =>
          g
            .selectAll('.tick text')
            .attr('fill', xFill)
            .attr('font-size', '10px')
            .attr('font-family', '"JetBrains Mono", monospace')
        );
    }
  }, [xScale, yScale, ddScale, innerWidth, unitMode, isLight]);

  // SVG path generators via d3
  const { linePath, areaAbovePath, areaBelowPath, ddAreaPath, yZero } = useMemo(() => {
    if (series.length < 2) {
      return {
        linePath: '',
        areaAbovePath: '',
        areaBelowPath: '',
        ddAreaPath: '',
        yZero: yScale(0),
      };
    }

    const zeroY = Math.max(0, Math.min(eqHeight, yScale(0)));

    const lineGen = d3
      .line<CumulativeProfitPoint>()
      .x((d) => xScale(d.date))
      .y((d) => yScale(valueAccessor(d)))
      .curve(d3.curveMonotoneX);

    const areaGen = d3
      .area<CumulativeProfitPoint>()
      .x((d) => xScale(d.date))
      .y0(zeroY)
      .y1((d) => yScale(valueAccessor(d)))
      .curve(d3.curveMonotoneX);

    const ddAreaGen = d3
      .area<CumulativeProfitPoint>()
      .x((d) => xScale(d.date))
      .y0(0)
      .y1((d) => ddScale(d.drawdownPct))
      .curve(d3.curveMonotoneX);

    return {
      linePath: lineGen(series) || '',
      areaAbovePath: areaGen(series) || '',
      areaBelowPath: areaGen(series) || '',
      ddAreaPath: ddAreaGen(series) || '',
      yZero: zeroY,
    };
  }, [series, xScale, yScale, ddScale, eqHeight, unitMode]);

  const bisector = useMemo(() => d3.bisector<CumulativeProfitPoint, Date>((d) => d.date).left, []);

  const handleMouseMove = (e: React.MouseEvent<SVGGElement>) => {
    if (series.length === 0) return;
    const [mxRaw, myRaw] = d3.pointer(e.nativeEvent, svgRef.current);
    const mx = mxRaw - margin.left;
    const my = myRaw - margin.top;
    if (mx < 0 || mx > innerWidth || my < 0 || my > eqHeight + gap + ddHeight) {
      setHoverPoint(null);
      setHoverPos(null);
      return;
    }
    const hoveredDate = xScale.invert(mx);
    const idx = bisector(series, hoveredDate, 1);
    const d0 = series[idx - 1];
    const d1 = series[idx];
    let nearest = d0;
    if (d0 && d1) {
      nearest =
        hoveredDate.getTime() - d0.date.getTime() > d1.date.getTime() - hoveredDate.getTime()
          ? d1
          : d0;
    } else {
      nearest = d1 || d0;
    }
    if (nearest) {
      setHoverPoint(nearest);
      setHoverPos({
        x: xScale(nearest.date),
        y: yScale(valueAccessor(nearest)),
      });
    }
  };

  const handleZoomBy = (factor: number) => {
    if (!svgRef.current || !zoomBehaviorRef.current) return;
    d3.select(svgRef.current)
      .transition()
      .duration(180)
      .call(zoomBehaviorRef.current.scaleBy, factor);
  };

  const handleResetZoom = () => {
    if (!svgRef.current || !zoomBehaviorRef.current) return;
    d3.select(svgRef.current)
      .transition()
      .duration(180)
      .call(zoomBehaviorRef.current.transform, d3.zoomIdentity);
  };

  const decimals = pipSize < 0.001 ? 5 : 2;
  const isZoomed = zoomTransform.k > 1.01 || Math.abs(zoomTransform.x) > 1;
  const finalPoint = series[series.length - 1];
  const zeroClamped = Math.max(0, Math.min(eqHeight, yZero));

  const getEventColor = (cat: SignificantTradeEvent['category']) => {
    switch (cat) {
      case 'peak_equity':
        return isLight ? '#0284C7' : '#3B82F6';
      case 'largest_win':
      case 'notable_win':
        return isLight ? '#059669' : '#10B981';
      case 'largest_loss':
      case 'notable_loss':
        return isLight ? '#E11D48' : '#EF4444';
    }
  };

  const renderEventSymbol = (evt: SignificantTradeEvent) => {
    if (evt.category === 'peak_equity') {
      return d3.symbol().type(d3.symbolDiamond).size(85)() || '';
    }
    if (evt.netPnl >= 0) {
      return d3.symbol().type(d3.symbolTriangle).size(evt.category === 'largest_win' ? 95 : 55)() || '';
    }
    return d3.symbol().type(d3.symbolTriangle).size(evt.category === 'largest_loss' ? 95 : 55)() || '';
  };

  return (
    <div className="space-y-3" data-testid="d3-equity-container">
      {/* Interactive Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <div
            className={`inline-flex items-center p-0.5 rounded-lg border ${
              isLight
                ? 'bg-slate-100 border-slate-200'
                : 'bg-[#0B0F17] border-slate-800'
            }`}
          >
            <button
              type="button"
              onClick={() => setUnitMode('usd')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                unitMode === 'usd'
                  ? isLight
                    ? 'bg-[#0F233C] text-cyan-300 shadow-sm'
                    : 'bg-blue-600 text-white'
                  : isLight
                  ? 'text-slate-600 hover:text-slate-900'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Cumulative ($)
            </button>
            <button
              type="button"
              onClick={() => setUnitMode('pct')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                unitMode === 'pct'
                  ? isLight
                    ? 'bg-[#0F233C] text-cyan-300 shadow-sm'
                    : 'bg-blue-600 text-white'
                  : isLight
                  ? 'text-slate-600 hover:text-slate-900'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Return (%)
            </button>
          </div>

          <div
            className={`inline-flex items-center p-0.5 rounded-lg border ${
              isLight
                ? 'bg-slate-100 border-slate-200'
                : 'bg-[#0B0F17] border-slate-800'
            }`}
          >
            <button
              type="button"
              onClick={() => setEventMode('key')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                eventMode === 'key'
                  ? isLight
                    ? 'bg-white text-slate-900 shadow-sm border border-slate-200/80'
                    : 'bg-slate-700 text-slate-100'
                  : isLight
                  ? 'text-slate-600 hover:text-slate-900'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Key Trade Events
            </button>
            <button
              type="button"
              onClick={() => setEventMode('all')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                eventMode === 'all'
                  ? isLight
                    ? 'bg-white text-slate-900 shadow-sm border border-slate-200/80'
                    : 'bg-slate-700 text-slate-100'
                  : isLight
                  ? 'text-slate-600 hover:text-slate-900'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              All Exits ({trades.length})
            </button>
          </div>
        </div>

        {/* Zoom & Legend Controls */}
        <div
          className={`flex flex-wrap items-center gap-3 text-[11px] ${
            isLight ? 'text-slate-600' : 'text-slate-400'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="inline-block w-2 h-2 bg-emerald-500 rotate-45" aria-hidden="true" />
            <span>Win Event</span>
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span className="inline-block w-2 h-2 bg-rose-500 rotate-45" aria-hidden="true" />
            <span>Loss Event</span>
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span
              className={`inline-block w-2 h-2 rotate-45 ${
                isLight ? 'bg-sky-600' : 'bg-blue-500'
              }`}
              aria-hidden="true"
            />
            <span>Equity Peak</span>
          </span>

          <div className="flex items-center gap-1 ml-1">
            <button
              type="button"
              onClick={() => handleZoomBy(1.4)}
              aria-label="Zoom in equity timeline"
              className={`p-1.5 border rounded-md cursor-pointer transition-colors ${
                isLight
                  ? 'bg-white border-slate-200 hover:border-slate-300 text-slate-700 shadow-xs'
                  : 'bg-[#0B0F17] border-slate-800 hover:border-slate-600 text-slate-300'
              }`}
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleZoomBy(0.7)}
              aria-label="Zoom out equity timeline"
              className={`p-1.5 border rounded-md cursor-pointer transition-colors ${
                isLight
                  ? 'bg-white border-slate-200 hover:border-slate-300 text-slate-700 shadow-xs'
                  : 'bg-[#0B0F17] border-slate-800 hover:border-slate-600 text-slate-300'
              }`}
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            {isZoomed && (
              <button
                type="button"
                onClick={handleResetZoom}
                aria-label="Reset equity timeline zoom"
                className={`inline-flex items-center gap-1 px-2 py-1 border rounded-md text-[11px] whitespace-nowrap cursor-pointer transition-colors ${
                  isLight
                    ? 'bg-white border-slate-200 hover:border-slate-300 text-slate-700 shadow-xs'
                    : 'bg-[#0B0F17] border-slate-800 hover:border-slate-600 text-slate-300'
                }`}
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* D3 SVG Plot Canvas */}
      <div
        ref={containerRef}
        className={`relative w-full border rounded-xl overflow-hidden select-none ${
          isLight
            ? 'bg-slate-50/75 border-slate-200'
            : 'bg-[#0B0F17] border-slate-800'
        }`}
      >
        <svg
          ref={svgRef}
          width={width}
          height={height}
          data-testid="d3-equity-svg"
          role="img"
          aria-label="Interactive D3 cumulative profit curve with significant trade event markers"
          className="block w-full cursor-crosshair"
        >
          <defs>
            <clipPath id="d3-eq-clip">
              <rect x={0} y={0} width={innerWidth} height={eqHeight} />
            </clipPath>
            <clipPath id="d3-above-zero">
              <rect x={0} y={0} width={innerWidth} height={zeroClamped} />
            </clipPath>
            <clipPath id="d3-below-zero">
              <rect
                x={0}
                y={zeroClamped}
                width={innerWidth}
                height={Math.max(0, eqHeight - zeroClamped)}
              />
            </clipPath>
            <clipPath id="d3-dd-clip">
              <rect x={0} y={0} width={innerWidth} height={ddHeight} />
            </clipPath>
          </defs>

          <g
            transform={`translate(${margin.left},${margin.top})`}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => {
              setHoverPoint(null);
              setHoverPos(null);
            }}
          >
            {/* Subtle horizontal grid */}
            {yScale.ticks(5).map((t, i) => (
              <line
                key={i}
                x1={0}
                x2={innerWidth}
                y1={yScale(t)}
                y2={yScale(t)}
                stroke={isLight ? 'rgba(203,213,225,0.75)' : 'rgba(30,41,59,0.65)'}
                strokeWidth={1}
              />
            ))}

            {/* Zero breakeven reference line */}
            <line
              x1={0}
              x2={innerWidth}
              y1={yZero}
              y2={yZero}
              stroke={isLight ? 'rgba(100,116,139,0.5)' : 'rgba(148,163,184,0.4)'}
              strokeDasharray="4,4"
              strokeWidth={1}
            />

            {/* Clipped Cumulative Profit Area + Line */}
            <g clipPath="url(#d3-eq-clip)">
              <path
                d={areaAbovePath}
                fill={isLight ? 'rgba(16, 185, 129, 0.14)' : 'rgba(16, 185, 129, 0.16)'}
                clipPath="url(#d3-above-zero)"
              />
              <path
                d={areaBelowPath}
                fill={isLight ? 'rgba(225, 29, 72, 0.14)' : 'rgba(239, 68, 68, 0.16)'}
                clipPath="url(#d3-below-zero)"
              />
              <path
                d={linePath}
                fill="none"
                stroke={
                  finalPoint && finalPoint.cumulativeProfit >= 0
                    ? isLight
                      ? '#059669'
                      : '#10B981'
                    : isLight
                    ? '#E11D48'
                    : '#EF4444'
                }
                strokeWidth={2}
              />
            </g>

            {/* Y Axis */}
            <g ref={yAxisRef} />

            {/* Selected Event Vertical Guide */}
            {selectedEvent && (
              <line
                x1={xScale(selectedEvent.date)}
                x2={xScale(selectedEvent.date)}
                y1={0}
                y2={eqHeight}
                stroke={isLight ? 'rgba(2, 132, 199, 0.45)' : 'rgba(59, 130, 246, 0.45)'}
                strokeDasharray="3,3"
                strokeWidth={1}
                pointerEvents="none"
              />
            )}

            {/* Hover Crosshair */}
            {hoverPos && (
              <g pointerEvents="none">
                <line
                  x1={hoverPos.x}
                  x2={hoverPos.x}
                  y1={0}
                  y2={eqHeight + gap + ddHeight}
                  stroke={isLight ? 'rgba(100,116,139,0.55)' : 'rgba(148,163,184,0.5)'}
                  strokeDasharray="3,3"
                />
                <circle
                  cx={hoverPos.x}
                  cy={hoverPos.y}
                  r={4}
                  fill={isLight ? '#FFFFFF' : '#F8FAFC'}
                  stroke={isLight ? '#0284C7' : '#3B82F6'}
                  strokeWidth={2}
                />
              </g>
            )}

            {/* Transparent Hit Surface */}
            <rect
              x={0}
              y={0}
              width={innerWidth}
              height={eqHeight + gap + ddHeight}
              fill="transparent"
            />

            {/* Trade Event Markers on Timeline (unclipped horizontally by 4px via range padding) */}
            <g>
              {(() => {
                const placedCallouts: { x: number; side: 'above' | 'below' }[] = [];
                return events.map((evt) => {
                  const cx = xScale(evt.date);
                  const cy = yScale(eventValueAccessor(evt));
                  if (cx < 0 || cx > innerWidth || cy < -6 || cy > eqHeight + 6) return null;
                  const isSelected = selectedEvent?.id === evt.id;
                  const fill = getEventColor(evt.category);
                  const isLoss = evt.netPnl < 0 && evt.category !== 'peak_equity';
                  const wantsCallout =
                    eventMode === 'key' &&
                    (evt.category === 'largest_win' ||
                      evt.category === 'largest_loss' ||
                      evt.category === 'peak_equity');
                  const anchor =
                    cx > innerWidth - 88 ? 'end' : cx < 88 ? 'start' : 'middle';
                  const dx = anchor === 'end' ? -6 : anchor === 'start' ? 6 : 0;
                  const side: 'above' | 'below' = cy < 32 ? 'below' : isLoss ? 'below' : 'above';
                  const labelY = side === 'below' ? 21 : -16;

                  const overlaps =
                    wantsCallout &&
                    placedCallouts.some(
                      (c) => c.side === side && Math.abs(c.x - cx) < 92
                    );
                  const showCallout = wantsCallout && !overlaps;
                  if (showCallout) {
                    placedCallouts.push({ x: cx, side });
                  }

                  return (
                    <g
                      key={evt.id}
                      transform={`translate(${cx},${cy})`}
                      className="cursor-pointer"
                      data-testid={`trade-event-${evt.tradeId}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setSelectedEvent(evt);
                      }}
                      onMouseEnter={() => setSelectedEvent(evt)}
                    >
                      {isSelected && (
                        <circle
                          r={9}
                          fill="none"
                          stroke={isLight ? '#0F233C' : '#F8FAFC'}
                          strokeWidth={1.5}
                        />
                      )}
                      <path
                        d={renderEventSymbol(evt)}
                        transform={isLoss ? 'rotate(180)' : undefined}
                        fill={fill}
                        stroke={isLight ? '#FFFFFF' : '#0B0F17'}
                        strokeWidth={1.25}
                      />
                      {showCallout && (
                        <text
                          x={dx}
                          y={labelY}
                          textAnchor={anchor}
                          fill={fill}
                          fontSize="10px"
                          fontFamily='"JetBrains Mono", monospace'
                          fontWeight="600"
                        >
                          {evt.shortLabel}
                        </text>
                      )}
                    </g>
                  );
                });
              })()}
            </g>

            {/* Drawdown Sub-Pane */}
            <g transform={`translate(0,${eqHeight + gap})`}>
              <line
                x1={0}
                x2={innerWidth}
                y1={0}
                y2={0}
                stroke={isLight ? '#CBD5E1' : '#1E293B'}
              />
              <g clipPath="url(#d3-dd-clip)">
                <path
                  d={ddAreaPath}
                  fill={isLight ? 'rgba(225, 29, 72, 0.2)' : 'rgba(239, 68, 68, 0.25)'}
                />
              </g>
              <g ref={ddAxisRef} />
              <text
                x={6}
                y={12}
                fill={isLight ? '#475569' : '#64748B'}
                fontSize="10px"
                fontFamily='"JetBrains Mono", monospace'
              >
                Underwater Drawdown
              </text>
              <g ref={xAxisRef} transform={`translate(0,${ddHeight})`} />
            </g>
          </g>
        </svg>

        {/* Floating Crosshair Readout */}
        {hoverPoint && hoverPos && (
          <div
            className={`pointer-events-none absolute top-3 rounded-lg px-3 py-2 text-[11px] font-mono tabular-nums shadow-lg border ${
              isLight
                ? 'bg-white/95 border-slate-200 text-slate-900'
                : 'bg-[#111622]/95 border-slate-700 text-slate-200'
            }`}
            style={{
              left: Math.min(width - 210, Math.max(margin.left + 8, hoverPos.x + margin.left + 12)),
            }}
          >
            <div className={isLight ? 'text-slate-500' : 'text-slate-400'}>
              {hoverPoint.date.toISOString().replace('T', ' ').slice(0, 16)} UTC
            </div>
            <div
              className={`font-semibold mt-0.5 ${
                hoverPoint.cumulativeProfit >= 0
                  ? isLight
                    ? 'text-emerald-600'
                    : 'text-emerald-400'
                  : isLight
                  ? 'text-rose-600'
                  : 'text-rose-400'
              }`}
            >
              Cum. Profit: {hoverPoint.cumulativeProfit >= 0 ? '+' : '-'}$
              {Math.abs(hoverPoint.cumulativeProfit).toFixed(2)} (
              {hoverPoint.cumulativeProfitPct >= 0 ? '+' : ''}
              {hoverPoint.cumulativeProfitPct.toFixed(2)}%)
            </div>
            <div className={isLight ? 'text-slate-700' : 'text-slate-300'}>
              Equity: ${hoverPoint.equity.toFixed(2)} · DD: -{hoverPoint.drawdownPct.toFixed(2)}%
            </div>
          </div>
        )}
      </div>

      {/* Selected Significant Trade Event Detail Bar */}
      {selectedEvent && (
        <div
          data-testid="selected-trade-event-detail"
          className={`border rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs ${
            isLight
              ? 'bg-slate-50 border-slate-200 text-slate-800'
              : 'bg-[#0B0F17] border-slate-800 text-slate-200'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
            <span className={`font-semibold ${isLight ? 'text-slate-900' : 'text-slate-100'}`}>
              {selectedEvent.tradeId}
            </span>
            <span className={isLight ? 'text-slate-300' : 'text-slate-600'} aria-hidden="true">·</span>
            <span
              className={
                selectedEvent.direction === 'long'
                  ? isLight
                    ? 'text-sky-700 font-semibold'
                    : 'text-blue-400 font-medium'
                  : isLight
                  ? 'text-amber-700 font-semibold'
                  : 'text-amber-400 font-medium'
              }
            >
              {selectedEvent.direction.toUpperCase()}
            </span>
            <span className={isLight ? 'text-slate-300' : 'text-slate-600'} aria-hidden="true">·</span>
            <span className={isLight ? 'text-slate-700 font-medium' : 'text-slate-300'}>
              {selectedEvent.shortLabel}
            </span>
            <span className={isLight ? 'text-slate-300' : 'text-slate-600'} aria-hidden="true">·</span>
            <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
              {selectedEvent.date.toISOString().replace('T', ' ').slice(0, 16)} UTC
            </span>
            <span className={isLight ? 'text-slate-300' : 'text-slate-600'} aria-hidden="true">·</span>
            <span className={isLight ? 'text-slate-600' : 'text-slate-400'}>
              {selectedEvent.entryPrice.toFixed(decimals)} → {selectedEvent.exitPrice.toFixed(decimals)}
            </span>
          </div>
          <div className="flex items-center gap-3 font-mono tabular-nums">
            <span
              className={`font-semibold ${
                selectedEvent.netPnl >= 0
                  ? isLight
                    ? 'text-emerald-600'
                    : 'text-emerald-400'
                  : isLight
                  ? 'text-rose-600'
                  : 'text-rose-400'
              }`}
            >
              Trade PnL: {selectedEvent.netPnl >= 0 ? '+' : '-'}${Math.abs(selectedEvent.netPnl).toFixed(2)}
            </span>
            <span className={isLight ? 'text-slate-500' : 'text-slate-500'}>
              ({selectedEvent.comment} · {selectedEvent.holdingMinutes}m)
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
