import React, { useEffect, useRef } from 'react';
import { EquityPoint } from '../types/quant';

interface EquityChartProps {
  points: EquityPoint[];
  initialCapital: number;
  height?: number;
}

export const EquityChart: React.FC<EquityChartProps> = ({
  points,
  initialCapital,
  height = 220,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const width = Math.max(300, Math.floor(container.getBoundingClientRect().width));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, 0, width, height);

    if (points.length < 2) {
      ctx.fillStyle = '#64748B';
      ctx.font = '12px "DM Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Run a backtest to render equity and drawdown curves.', width / 2, height / 2);
      return;
    }

    const padLeft = 14;
    const padRight = 68;
    const padTop = 14;
    const ddHeight = 48;
    const gap = 14;
    const eqHeight = height - padTop - ddHeight - gap - 18;
    const plotW = width - padLeft - padRight;

    let minEq = initialCapital;
    let maxEq = initialCapital;
    let maxDd = 1;

    for (const p of points) {
      if (p.equity < minEq) minEq = p.equity;
      if (p.equity > maxEq) maxEq = p.equity;
      if (p.drawdownPct > maxDd) maxDd = p.drawdownPct;
    }

    const eqRange = Math.max(10, maxEq - minEq);
    minEq -= eqRange * 0.08;
    maxEq += eqRange * 0.08;
    const paddedEqRange = maxEq - minEq;

    const xAt = (i: number) => padLeft + (i / (points.length - 1)) * plotW;
    const yAtEq = (v: number) => padTop + eqHeight - ((v - minEq) / paddedEqRange) * eqHeight;

    // Grid
    ctx.strokeStyle = 'rgba(30,41,59,0.7)';
    ctx.lineWidth = 1;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.fillStyle = '#64748B';
    ctx.textAlign = 'left';

    for (let g = 0; g <= 3; g++) {
      const y = padTop + (eqHeight * g) / 3;
      const val = maxEq - (paddedEqRange * g) / 3;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();
      ctx.fillText(`$${val.toFixed(0)}`, width - padRight + 6, y + 3);
    }

    // Baseline initial capital
    const yBase = yAtEq(initialCapital);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(148,163,184,0.35)';
    ctx.beginPath();
    ctx.moveTo(padLeft, yBase);
    ctx.lineTo(width - padRight, yBase);
    ctx.stroke();
    ctx.restore();

    // Equity area fill
    const finalEq = points[points.length - 1].equity;
    const eqColor = finalEq >= initialCapital ? '#10B981' : '#EF4444';
    ctx.beginPath();
    ctx.moveTo(xAt(0), yAtEq(points[0].equity));
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(xAt(i), yAtEq(points[i].equity));
    }
    ctx.strokeStyle = eqColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.lineTo(xAt(points.length - 1), padTop + eqHeight);
    ctx.lineTo(xAt(0), padTop + eqHeight);
    ctx.closePath();
    ctx.fillStyle =
      finalEq >= initialCapital ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)';
    ctx.fill();

    // Drawdown sub-pane
    const ddTop = padTop + eqHeight + gap;
    ctx.strokeStyle = '#1E293B';
    ctx.beginPath();
    ctx.moveTo(padLeft, ddTop);
    ctx.lineTo(width - padRight, ddTop);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(xAt(0), ddTop);
    for (let i = 0; i < points.length; i++) {
      const y = ddTop + (points[i].drawdownPct / maxDd) * ddHeight;
      ctx.lineTo(xAt(i), y);
    }
    ctx.lineTo(xAt(points.length - 1), ddTop);
    ctx.closePath();
    ctx.fillStyle = 'rgba(239, 68, 68, 0.25)';
    ctx.fill();
    ctx.strokeStyle = '#EF4444';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = '#94A3B8';
    ctx.fillText(`-${maxDd.toFixed(1)}% DD`, width - padRight + 6, ddTop + ddHeight - 2);
  }, [points, initialCapital, height]);

  return (
    <div ref={containerRef} className="w-full" style={{ height }}>
      <canvas ref={canvasRef} data-testid="equity-canvas" className="block w-full h-full" />
    </div>
  );
};
