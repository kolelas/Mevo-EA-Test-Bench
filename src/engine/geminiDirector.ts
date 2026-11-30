import {
  GeminiAxisDirective,
  GeminiCombinationPlan,
  GenericAxisConfig,
  StrategyDefinition,
  StrategyParam,
  StrategyParamValue,
} from '../types/quant';
import { sanitizeParamsToStrategy } from './genericOptimiser';

export interface RawGeminiParamEntry {
  key?: string;
  numberValue?: number;
  boolValue?: boolean;
  stringValue?: string;
}

export interface RawGeminiPlanPayload {
  strategyDiagnosis?: string;
  rationale?: string;
  axisDirectives?: Array<{
    key?: string;
    enabled?: boolean;
    start?: number;
    end?: number;
    step?: number;
    includeFalse?: boolean;
    includeTrue?: boolean;
  }>;
  priorityCombinations?: Array<{
    label?: string;
    values?: RawGeminiParamEntry[];
  }>;
}

function clampNumericToParam(val: number, param: StrategyParam): number {
  const safe = Number.isFinite(val) ? val : Number(param.defaultValue) || 0;
  let bounded = safe;
  if (param.min !== undefined && bounded < param.min) bounded = param.min;
  if (param.max !== undefined && bounded > param.max) bounded = param.max;
  return param.type === 'int' ? Math.round(bounded) : Number(bounded.toFixed(4));
}

/**
 * Sanitizes a raw structured JSON payload returned by Gemini (gemini-4-hydrogen)
 * strictly against the active EA's declared parameters so external or invalid
 * parameter keys can never leak into backtests.
 */
export function normalizeGeminiPlanResponse(
  strategy: Pick<StrategyDefinition, 'params'>,
  raw: RawGeminiPlanPayload,
  model = 'gemini-4-hydrogen'
): GeminiCombinationPlan {
  const paramMap = new Map<string, StrategyParam>();
  for (const p of strategy.params) {
    paramMap.set(p.key, p);
  }

  const axisDirectives: GeminiAxisDirective[] = [];
  const seenDirectiveKeys = new Set<string>();

  if (Array.isArray(raw.axisDirectives)) {
    for (const dir of raw.axisDirectives) {
      if (!dir?.key || seenDirectiveKeys.has(dir.key)) continue;
      const param = paramMap.get(dir.key);
      if (!param || param.type === 'string') continue;
      seenDirectiveKeys.add(dir.key);

      if (param.type === 'bool') {
        const incFalse = dir.includeFalse !== undefined ? Boolean(dir.includeFalse) : true;
        const incTrue = dir.includeTrue !== undefined ? Boolean(dir.includeTrue) : true;
        axisDirectives.push({
          key: param.key,
          enabled: Boolean(dir.enabled),
          includeFalse: !incFalse && !incTrue ? true : incFalse,
          includeTrue: !incFalse && !incTrue ? true : incTrue,
        });
      } else {
        const rawStart = Number(dir.start);
        const rawEnd = Number(dir.end);
        const def = Number(param.defaultValue) || 0;
        const s = clampNumericToParam(Number.isFinite(rawStart) ? rawStart : def, param);
        const e = clampNumericToParam(Number.isFinite(rawEnd) ? rawEnd : def, param);
        const lo = Math.min(s, e);
        const hi = Math.max(s, e);
        const span = Math.max(param.type === 'int' ? 1 : 0.05, hi - lo);
        const rawStep = Number(dir.step);
        const minStep = param.type === 'int' ? 1 : 0.05;
        let step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : Math.max(minStep, span / 5);
        if (param.type === 'int') {
          step = Math.max(1, Math.round(step));
        } else {
          step = Number(Math.max(0.05, step).toFixed(2));
        }
        // Keep step density bounded so single axis doesn't produce 1000 values alone
        if (span / step > 25) {
          step =
            param.type === 'int'
              ? Math.max(1, Math.ceil(span / 20))
              : Number((span / 20).toFixed(2));
        }

        axisDirectives.push({
          key: param.key,
          enabled: Boolean(dir.enabled),
          start: lo,
          end: Math.max(lo, hi),
          step,
        });
      }
    }
  }

  const priorityCombinations: { label: string; params: Record<string, StrategyParamValue> }[] = [];
  const seenSigs = new Set<string>();

  if (Array.isArray(raw.priorityCombinations)) {
    for (let i = 0; i < raw.priorityCombinations.length; i++) {
      const item = raw.priorityCombinations[i];
      const candidate: Record<string, StrategyParamValue> = {};
      if (Array.isArray(item?.values)) {
        for (const entry of item.values) {
          if (!entry?.key) continue;
          const param = paramMap.get(entry.key);
          if (!param) continue;
          if (param.type === 'bool' && typeof entry.boolValue === 'boolean') {
            candidate[param.key] = entry.boolValue;
          } else if (
            (param.type === 'int' || param.type === 'float') &&
            typeof entry.numberValue === 'number' &&
            Number.isFinite(entry.numberValue)
          ) {
            candidate[param.key] = clampNumericToParam(entry.numberValue, param);
          } else if (param.type === 'string' && typeof entry.stringValue === 'string') {
            candidate[param.key] = entry.stringValue;
          }
        }
      }
      const sanitized = sanitizeParamsToStrategy(
        { ...strategy, id: '', name: '', engine: 'pine', version: '', description: '', code: '', compiledValid: true, diagnostics: [] },
        candidate
      );
      const sig = strategy.params.map((p) => String(sanitized[p.key])).join('|');
      if (seenSigs.has(sig)) continue;
      seenSigs.add(sig);
      priorityCombinations.push({
        label: String(item?.label || `Gemini Set #${priorityCombinations.length + 1}`).slice(0, 64),
        params: sanitized,
      });
    }
  }

  return {
    model,
    hypothesisStatus: 'research_hypothesis_untested',
    strategyDiagnosis: String(
      raw.strategyDiagnosis || 'Parameter space structured strictly from active EA inputs.'
    ).trim(),
    rationale: String(
      raw.rationale || 'Focused search bounds and high-conviction parameter combinations generated by Gemini.'
    ).trim(),
    axisDirectives,
    priorityCombinations,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Applies Gemini AI axis directives onto existing GenericAxisConfig rows without
 * ever adding keys outside the active EA.
 */
export function applyGeminiDirectivesToAxes(
  currentAxes: GenericAxisConfig[],
  directives: GeminiAxisDirective[]
): GenericAxisConfig[] {
  const dirMap = new Map<string, GeminiAxisDirective>();
  for (const d of directives) {
    dirMap.set(d.key, d);
  }

  return currentAxes.map((ax) => {
    if (ax.type === 'string') return { ...ax, enabled: false };
    const dir = dirMap.get(ax.key);
    if (!dir) return ax;

    if (ax.type === 'bool') {
      return {
        ...ax,
        enabled: dir.enabled,
        includeFalse: dir.includeFalse ?? ax.includeFalse,
        includeTrue: dir.includeTrue ?? ax.includeTrue,
      };
    }

    return {
      ...ax,
      enabled: dir.enabled,
      start: dir.start !== undefined ? dir.start : ax.start,
      end: dir.end !== undefined ? dir.end : ax.end,
      step: dir.step !== undefined && dir.step > 0 ? dir.step : ax.step,
    };
  });
}
