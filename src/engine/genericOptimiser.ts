import {
  GenericAxisConfig,
  OptimisationAxis,
  StrategyDefinition,
  StrategyParam,
  StrategyParamValue,
} from '../types/quant';

export type GenericScaleMode = 'standard' | 'deep' | 'exhaustive';

const NON_SIGNAL_KEY_PATTERN =
  /(?:magic|orderid|slippage|deviation|comment|font|color|clr|corner|xdist|ydist|panel|hud|show|display|draw|label|alert|push|email|sound|notify|prefix|suffix|tag|log|debug|chart|visual|license|key|token|symbol|currency|text)/i;

const CORE_TRADING_KEY_PATTERN =
  /(?:grid|step|dist|order|level|layer|basket|lot|mult|martingale|dca|tp|take|sl|stop|trail|breakeven|ema|sma|ma|rsi|atr|bb|macd|period|len|hour|risk|dd|drawdown|filter|short|long|reverse|breakout|spread)/i;

/**
 * Ensures parameter records contain strictly the keys declared inside the active EA.
 * Never retains any external or legacy strategy parameters.
 */
export function sanitizeParamsToStrategy(
  strategy: StrategyDefinition,
  candidate?: Record<string, StrategyParamValue>
): Record<string, StrategyParamValue> {
  const clean: Record<string, StrategyParamValue> = {};
  for (const p of strategy.params) {
    const raw = candidate && candidate[p.key] !== undefined ? candidate[p.key] : p.defaultValue;
    if (p.type === 'int') {
      const n = Number(raw);
      clean[p.key] = Number.isFinite(n) ? Math.round(n) : Number(p.defaultValue);
    } else if (p.type === 'float') {
      const n = Number(raw);
      clean[p.key] = Number.isFinite(n) ? n : Number(p.defaultValue);
    } else if (p.type === 'bool') {
      clean[p.key] = Boolean(raw);
    } else {
      clean[p.key] = String(raw);
    }
  }
  return clean;
}

export function buildAxisValuesFromConfig(axis: GenericAxisConfig): StrategyParamValue[] {
  if (!axis.enabled) return [axis.defaultValue];

  if (axis.type === 'bool') {
    const out: boolean[] = [];
    if (axis.includeFalse) out.push(false);
    if (axis.includeTrue) out.push(true);
    return out.length > 0 ? out : [Boolean(axis.defaultValue)];
  }

  if (axis.type === 'string') {
    return [String(axis.defaultValue)];
  }

  const min = Math.min(axis.start, axis.end);
  const max = Math.max(axis.start, axis.end);
  const step = Number.isFinite(axis.step) && axis.step > 0 ? axis.step : axis.type === 'int' ? 1 : 0.1;

  const vals: number[] = [];
  for (let v = min; v <= max + 1e-9; v += step) {
    const rounded = axis.type === 'int' ? Math.round(v) : Number(v.toFixed(4));
    if (vals.length === 0 || vals[vals.length - 1] !== rounded) {
      vals.push(rounded);
    }
  }
  if (vals.length === 0) {
    vals.push(Number(axis.defaultValue) || 0);
  }
  return vals;
}

function buildGenericNumericBounds(
  param: StrategyParam,
  stepsTarget: number
): { start: number; end: number; step: number } {
  const def = Number(param.defaultValue);
  const safeDef = Number.isFinite(def) ? def : 10;

  if (param.type === 'int') {
    const minBound = param.min !== undefined ? param.min : safeDef > 0 ? 1 : -50;
    const rawMin = safeDef > 0 ? Math.max(minBound, Math.floor(safeDef * 0.4)) : safeDef - 5;
    const rawMax =
      param.max !== undefined && param.max > rawMin
        ? Math.min(param.max, Math.max(rawMin + stepsTarget, Math.ceil(safeDef * 2.0)))
        : Math.max(rawMin + stepsTarget, Math.ceil(safeDef * 2.0));

    const span = Math.max(2, rawMax - rawMin);
    const step = Math.max(1, Math.floor(span / Math.max(2, stepsTarget - 1)));
    const alignedEnd = rawMin + Math.floor(span / step) * step;
    return {
      start: rawMin,
      end: Math.max(rawMin + step, alignedEnd),
      step,
    };
  }

  // Float bounds
  const minBound = param.min !== undefined ? param.min : safeDef > 0 ? 0.1 : -10;
  const start = Number(
    (safeDef > 0 ? Math.max(minBound, safeDef * 0.5) : safeDef - 1).toFixed(2)
  );
  const rawMax =
    param.max !== undefined && param.max > start
      ? Math.min(param.max, Math.max(start + 0.8, safeDef * 1.9))
      : Math.max(start + 0.8, safeDef * 1.9);
  const span = Math.max(0.2, rawMax - start);
  const rawStep = span / Math.max(2, stepsTarget - 1);
  const baseStep = param.step && param.step > 0 ? param.step : 0.1;
  const step = Number(Math.max(baseStep, Math.round(rawStep / baseStep) * baseStep).toFixed(2));
  const end = Number((start + Math.floor(span / step) * step).toFixed(2));
  return {
    start,
    end: Number(Math.max(start + step, end).toFixed(2)),
    step: Math.max(0.01, step),
  };
}

/**
 * Generates generic optimization axes strictly from the input declarations
 * inside the EA being tested. For huge EAs (e.g. 50-100 inputs), auto-enables
 * the top core trading/grid inputs while keeping every input listed & toggleable.
 */
export function buildGenericAxesConfig(
  strategy: StrategyDefinition,
  scale: GenericScaleMode = 'deep'
): GenericAxisConfig[] {
  const tunableCandidates = strategy.params.filter(
    (p) => p.type !== 'string' && !NON_SIGNAL_KEY_PATTERN.test(`${p.key} ${p.label}`)
  );

  // When an EA has > 12 inputs (e.g. 97-input Grid EA), select up to 8 highest-priority trading inputs
  let autoEnabledKeys: Set<string>;
  if (strategy.params.length <= 12) {
    autoEnabledKeys = new Set(tunableCandidates.map((p) => p.key));
  } else {
    const ranked = [...tunableCandidates].sort((a, b) => {
      const aCore = CORE_TRADING_KEY_PATTERN.test(`${a.key} ${a.label}`) ? 2 : 0;
      const bCore = CORE_TRADING_KEY_PATTERN.test(`${b.key} ${b.label}`) ? 2 : 0;
      const aNum = a.type === 'int' || a.type === 'float' ? 1 : 0;
      const bNum = b.type === 'int' || b.type === 'float' ? 1 : 0;
      return bCore + bNum - (aCore + aNum);
    });
    autoEnabledKeys = new Set(ranked.slice(0, 8).map((p) => p.key));
  }

  const activeNumericCount = Math.max(
    1,
    strategy.params.filter(
      (p) => autoEnabledKeys.has(p.key) && (p.type === 'int' || p.type === 'float')
    ).length
  );

  const baseStepsTarget =
    scale === 'exhaustive'
      ? activeNumericCount <= 2
        ? 40
        : activeNumericCount === 3
          ? 14
          : 8
      : scale === 'deep'
        ? activeNumericCount <= 2
          ? 34
          : activeNumericCount === 3
            ? 12
            : 6
        : activeNumericCount <= 2
          ? 24
          : activeNumericCount === 3
            ? 8
            : 5;

  const hasAnyEnabled = autoEnabledKeys.size > 0;

  return strategy.params.map((p, idx) => {
    if (p.type === 'string') {
      return {
        key: p.key,
        label: p.label,
        type: 'string',
        enabled: false,
        defaultValue: p.defaultValue,
        start: 0,
        end: 0,
        step: 1,
        includeFalse: false,
        includeTrue: false,
      };
    }

    const fallbackEnable = !hasAnyEnabled && idx < 4;
    const isEnabled = autoEnabledKeys.has(p.key) || fallbackEnable;

    if (p.type === 'bool') {
      return {
        key: p.key,
        label: p.label,
        type: 'bool',
        enabled: isEnabled,
        defaultValue: Boolean(p.defaultValue),
        start: 0,
        end: 1,
        step: 1,
        includeFalse: true,
        includeTrue: true,
      };
    }

    const bounds = buildGenericNumericBounds(p, baseStepsTarget);
    return {
      key: p.key,
      label: p.label,
      type: p.type,
      enabled: isEnabled,
      defaultValue: Number(p.defaultValue),
      start: bounds.start,
      end: bounds.end,
      step: bounds.step,
      includeFalse: false,
      includeTrue: false,
    };
  });
}

export function axesConfigToOptimisationAxes(
  configs: GenericAxisConfig[]
): OptimisationAxis[] {
  return configs
    .filter((c) => c.enabled && c.type !== 'string')
    .map((c) => ({
      key: c.key,
      values: buildAxisValuesFromConfig(c),
    }))
    .filter((a) => a.values.length > 0);
}

export function estimateTotalCombinationSpace(axes: OptimisationAxis[]): number {
  if (axes.length === 0) return 1;
  let total = 1n;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  for (const a of axes) {
    total *= BigInt(Math.max(1, a.values.length));
    if (total >= maxSafe) return Number.MAX_SAFE_INTEGER;
  }
  return Number(total);
}

export function setAllTunableAxesEnabled(
  configs: GenericAxisConfig[],
  enabled: boolean
): GenericAxisConfig[] {
  return configs.map((ax) => (ax.type === 'string' ? { ...ax, enabled: false } : { ...ax, enabled }));
}
