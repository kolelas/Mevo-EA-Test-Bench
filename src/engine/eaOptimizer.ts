import {
  OptimisationAxis,
  StrategyDefinition,
  StrategyParam,
  StrategyParamValue,
} from '../types/quant';

export interface GenericParamSweepConfig {
  key: string;
  label: string;
  type: StrategyParam['type'];
  defaultValue: StrategyParamValue;
  enabled: boolean;
  start: number;
  end: number;
  step: number;
  includeTrue: boolean;
  includeFalse: boolean;
}

/**
 * Removes every key that is not explicitly declared in `strategy.params`,
 * filling any missing declared keys with the EA's own default values.
 * Guarantees nothing outside the EA enters a test pass or .set export.
 */
export function sanitizeParamsToStrategy(
  strategy: StrategyDefinition,
  candidate?: Record<string, StrategyParamValue>
): Record<string, StrategyParamValue> {
  const clean: Record<string, StrategyParamValue> = {};
  for (const p of strategy.params) {
    const val = candidate && candidate[p.key] !== undefined ? candidate[p.key] : p.defaultValue;
    if (p.type === 'bool') {
      clean[p.key] = Boolean(val);
    } else if (p.type === 'int') {
      const n = Number(val);
      clean[p.key] = Number.isFinite(n) ? Math.round(n) : Number(p.defaultValue);
    } else if (p.type === 'float') {
      const n = Number(val);
      clean[p.key] = Number.isFinite(n) ? Number(n.toFixed(4)) : Number(p.defaultValue);
    } else {
      clean[p.key] = String(val);
    }
  }
  return clean;
}

export function buildNumericRange(
  min: number,
  max: number,
  step: number,
  isInt = false
): number[] {
  if (!Number.isFinite(min)) return [1];
  if (!Number.isFinite(max) || max < min || !Number.isFinite(step) || step <= 0) {
    return [isInt ? Math.round(min) : Number(min.toFixed(4))];
  }
  const out: number[] = [];
  const seen = new Set<number>();
  for (let v = min; v <= max + 1e-9; v += step) {
    const rounded = isInt ? Math.round(v) : Number(v.toFixed(4));
    if (!seen.has(rounded)) {
      seen.add(rounded);
      out.push(rounded);
    }
  }
  return out.length > 0 ? out : [isInt ? Math.round(min) : Number(min.toFixed(4))];
}

/**
 * Generates generic sweep configurations derived strictly from the EA's own inputs.
 */
export function buildGenericEaSweepConfigs(
  strategy: StrategyDefinition,
  maxAutoEnabled = 6
): GenericParamSweepConfig[] {
  let enabledCount = 0;

  return strategy.params.map((p) => {
    if (p.type === 'bool') {
      const autoEnable = enabledCount < maxAutoEnabled;
      if (autoEnable) enabledCount++;
      return {
        key: p.key,
        label: p.label,
        type: p.type,
        defaultValue: p.defaultValue,
        enabled: autoEnable,
        start: 0,
        end: 1,
        step: 1,
        includeTrue: true,
        includeFalse: true,
      };
    }

    if (p.type === 'string') {
      return {
        key: p.key,
        label: p.label,
        type: p.type,
        defaultValue: p.defaultValue,
        enabled: false,
        start: 0,
        end: 0,
        step: 1,
        includeTrue: false,
        includeFalse: false,
      };
    }

    const def = Number(p.defaultValue);
    const safeDef = Number.isFinite(def) ? def : 10;

    let start: number;
    let end: number;
    let step: number;

    if (p.type === 'int') {
      const minBound = p.min !== undefined ? p.min : Math.min(1, safeDef);
      const rawStart = Math.max(minBound, Math.round(safeDef * 0.5));
      const rawEnd = Math.max(rawStart + 4, Math.round(safeDef * 1.6));
      const clampedEnd = p.max !== undefined ? Math.min(p.max, rawEnd) : rawEnd;
      start = Math.min(rawStart, clampedEnd);
      end = Math.max(start + 1, clampedEnd);
      const span = end - start;
      step = Math.max(1, p.step ? Math.round(p.step) : Math.max(1, Math.round(span / 5)));
      if (Math.floor(span / step) < 3 && span >= 3) {
        step = Math.max(1, Math.floor(span / 4));
      }
    } else {
      const minBound = p.min !== undefined ? p.min : Math.min(0.1, safeDef);
      const rawStart = Number(Math.max(minBound, safeDef * 0.6).toFixed(2));
      const rawEnd = Number(Math.max(rawStart + 0.4, safeDef * 1.6).toFixed(2));
      const clampedEnd = p.max !== undefined ? Math.min(p.max, rawEnd) : rawEnd;
      start = Math.min(rawStart, clampedEnd);
      end = Number(Math.max(start + 0.2, clampedEnd).toFixed(2));
      const span = end - start;
      const baseStep = p.step && p.step > 0 ? p.step : span / 4;
      step = Number(Math.max(0.05, span / baseStep > 8 ? span / 5 : baseStep).toFixed(2));
    }

    const autoEnable = enabledCount < maxAutoEnabled;
    if (autoEnable) enabledCount++;

    return {
      key: p.key,
      label: p.label,
      type: p.type,
      defaultValue: safeDef,
      enabled: autoEnable,
      start,
      end,
      step,
      includeTrue: false,
      includeFalse: false,
    };
  });
}

/**
 * Converts enabled EA sweep configs into OptimisationAxis[] guaranteed to contain
 * ONLY keys declared in `strategy.params`.
 */
export function buildAxesFromSweepConfigs(
  strategy: StrategyDefinition,
  configs: GenericParamSweepConfig[]
): OptimisationAxis[] {
  const paramMap = new Map(strategy.params.map((p) => [p.key, p]));
  const axes: OptimisationAxis[] = [];

  for (const cfg of configs) {
    if (!cfg.enabled) continue;
    const paramDef = paramMap.get(cfg.key);
    if (!paramDef) continue; // Strict EA-only isolation

    if (paramDef.type === 'bool') {
      const vals: boolean[] = [];
      if (cfg.includeFalse) vals.push(false);
      if (cfg.includeTrue) vals.push(true);
      if (vals.length > 0) {
        axes.push({ key: cfg.key, values: vals });
      }
    } else if (paramDef.type === 'int' || paramDef.type === 'float') {
      const values = buildNumericRange(
        cfg.start,
        cfg.end,
        cfg.step,
        paramDef.type === 'int'
      );
      if (values.length > 0) {
        axes.push({ key: cfg.key, values });
      }
    }
  }

  return axes;
}

export function computeTotalCombinationSpace(axes: OptimisationAxis[]): number {
  const valid = axes.filter((a) => a.values.length > 0);
  if (valid.length === 0) return 1;
  let prod = 1n;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  for (const a of valid) {
    prod *= BigInt(a.values.length);
    if (prod >= maxSafe) return Number.MAX_SAFE_INTEGER;
  }
  return Number(prod);
}
