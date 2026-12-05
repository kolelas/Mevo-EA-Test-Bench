import React from 'react';

interface SparklineSvgProps {
  values: number[];
  width?: number;
  height?: number;
  positiveColor?: string;
  negativeColor?: string;
  baseline?: number;
  splitIndex?: number | null;
  className?: string;
}

export const SparklineSvg: React.FC<SparklineSvgProps> = ({
  values,
  width = 84,
  height = 28,
  positiveColor = '#10B981',
  negativeColor = '#F43F5E',
  baseline,
  splitIndex = null,
  className = '',
}) => {
  if (!values || values.length < 2) {
    return (
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={className}
        aria-hidden="true"
      >
        <line
          x1={2}
          y1={height / 2}
          x2={width - 2}
          y2={height / 2}
          stroke="rgba(148,163,184,0.3)"
          strokeDasharray="2 2"
          strokeWidth={1.2}
        />
      </svg>
    );
  }

  let minV = Math.min(...values);
  let maxV = Math.max(...values);
  if (baseline !== undefined) {
    minV = Math.min(minV, baseline);
    maxV = Math.max(maxV, baseline);
  }
  const span = Math.max(1e-9, maxV - minV);
  const padX = 2;
  const padY = 3;
  const plotW = Math.max(1, width - padX * 2);
  const plotH = Math.max(1, height - padY * 2);

  const xAt = (i: number) => padX + (i / (values.length - 1)) * plotW;
  const yAt = (v: number) => padY + plotH - ((v - minV) / span) * plotH;

  const first = baseline !== undefined ? baseline : values[0];
  const last = values[values.length - 1];
  const stroke = last >= first ? positiveColor : negativeColor;

  const hasSplit =
    splitIndex !== null && splitIndex > 0 && splitIndex < values.length - 1;

  const fullPoints = values.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');
  const isPoints = hasSplit
    ? values
        .slice(0, splitIndex + 1)
        .map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`)
        .join(' ')
    : fullPoints;
  const oosPoints = hasSplit
    ? values
        .slice(splitIndex)
        .map((v, i) => `${xAt(splitIndex + i).toFixed(1)},${yAt(v).toFixed(1)}`)
        .join(' ')
    : '';

  const splitX = hasSplit ? xAt(splitIndex) : null;
  const baseY = baseline !== undefined ? yAt(baseline) : null;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
      aria-hidden="true"
    >
      {baseY !== null && (
        <line
          x1={padX}
          y1={baseY}
          x2={width - padX}
          y2={baseY}
          stroke="rgba(148,163,184,0.25)"
          strokeDasharray="2 2"
          strokeWidth={1}
        />
      )}
      {splitX !== null && (
        <line
          x1={splitX}
          y1={0}
          x2={splitX}
          y2={height}
          stroke="rgba(168,85,247,0.65)"
          strokeDasharray="2 2"
          strokeWidth={1.2}
        />
      )}
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={isPoints}
      />
      {hasSplit && oosPoints && (
        <polyline
          fill="none"
          stroke={stroke}
          strokeWidth={1.6}
          strokeDasharray="3 2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={oosPoints}
        />
      )}
    </svg>
  );
};
