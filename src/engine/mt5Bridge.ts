import {
  BacktestConfig,
  ModellingMode,
  OptimizationAlgorithm,
  OptimizationCriterion,
  StrategyDiagnostic,
  StrategyParam,
  StrategyParamValue,
  TradeRecord,
} from '../types/quant';
import { calcATR, calcEMA, calcRSI, crossover, crossunder } from './indicators';
import { StrategySignalResult } from './pineRuntime';

export function resolveModellingMode(config: {
  modellingMode?: ModellingMode;
  simulationMode?: 'quick_ohlc' | 'precision_tick';
}): ModellingMode {
  if (config.modellingMode) return config.modellingMode;
  return config.simulationMode === 'precision_tick' ? 'real_ticks' : 'ohlc_1m';
}

export function modellingToSimulationMode(mode: ModellingMode): 'quick_ohlc' | 'precision_tick' {
  return mode === 'real_ticks' || mode === 'every_tick' ? 'precision_tick' : 'quick_ohlc';
}

export const MODELLING_OPTIONS: { value: ModellingMode; label: string; modelCode: number }[] = [
  { value: 'real_ticks', label: 'Every tick based on real ticks', modelCode: 4 },
  { value: 'every_tick', label: 'Every tick', modelCode: 0 },
  { value: 'ohlc_1m', label: '1 minute OHLC', modelCode: 1 },
  { value: 'open_prices', label: 'Open prices only', modelCode: 2 },
];

export const OPTIMIZATION_ALGORITHM_OPTIONS: {
  value: OptimizationAlgorithm;
  label: string;
  cliCode: number;
}[] = [
  { value: 'gemini_ai', label: 'Gemini AI Director (Free · gemini-4-hydrogen)', cliCode: 3 },
  { value: 'monte_carlo', label: 'Monte Carlo Randomized Sweep', cliCode: 4 },
  { value: 'genetic', label: 'Fast genetic based algorithm', cliCode: 2 },
  { value: 'slow_complete', label: 'Slow complete algorithm', cliCode: 1 },
  { value: 'disabled', label: 'Disabled', cliCode: 0 },
];

export const OPTIMIZATION_CRITERION_OPTIONS: {
  value: OptimizationCriterion;
  label: string;
  cliCode: number;
}[] = [
  { value: 'profit_to_drawdown_max', label: 'Profit / Drawdown Ratio max', cliCode: 4 },
  { value: 'complex_max', label: 'Complex Criterion max', cliCode: 6 },
  { value: 'balance_max', label: 'Balance max', cliCode: 0 },
  { value: 'profit_factor_max', label: 'Profit Factor max', cliCode: 1 },
  { value: 'expected_payoff_max', label: 'Expected Payoff max', cliCode: 2 },
  { value: 'drawdown_min', label: 'Drawdown min', cliCode: 3 },
  { value: 'recovery_factor_max', label: 'Recovery Factor max', cliCode: 4 },
  { value: 'sharpe_max', label: 'Sharpe Ratio max', cliCode: 5 },
];

export function getModellingLabel(mode: ModellingMode): string {
  return MODELLING_OPTIONS.find((o) => o.value === mode)?.label ?? 'Every tick based on real ticks';
}

export function getMt5ModelCode(mode: ModellingMode): number {
  return MODELLING_OPTIONS.find((o) => o.value === mode)?.modelCode ?? 4;
}

export interface Mql5ParseResult {
  name: string;
  version: string;
  params: StrategyParam[];
  diagnostics: StrategyDiagnostic[];
  valid: boolean;
  usesDll: boolean;
  hasOnTick: boolean;
  hasOnInit: boolean;
}

export function parseMql5Source(code: string, fileName?: string): Mql5ParseResult {
  const lines = code.split(/\r?\n/);
  const diagnostics: StrategyDiagnostic[] = [];
  const params: StrategyParam[] = [];
  let name = fileName ? fileName.replace(/\.(mq5|ex5)$/i, '') : 'MQL5 Expert Advisor';
  let version = '1.00';
  let usesDll = false;
  let hasOnTick = false;
  let hasOnInit = false;

  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    const trimmed = line.trim();

    const descMatch = trimmed.match(/^#property\s+description\s+"([^"]+)"/);
    if (descMatch && name === 'MQL5 Expert Advisor') {
      name = descMatch[1];
    }

    const verMatch = trimmed.match(/^#property\s+version\s+"([^"]+)"/);
    if (verMatch) {
      version = verMatch[1];
    }

    if (/^#import\s+"[^"]*\.dll"/i.test(trimmed)) {
      usesDll = true;
      diagnostics.push({
        line: lineNum,
        severity: 'warning',
        message:
          'External DLL import detected: MT5 remote testing workers prohibit DLL execution for sandbox security.',
      });
    }

    if (/void\s+OnTick\s*\(/.test(trimmed)) hasOnTick = true;
    if (/int\s+OnInit\s*\(/.test(trimmed)) hasOnInit = true;

    // Extract MQL5 input parameters: input/sinput/extern int|uint|long|double|float|bool|string
    const inputMatch = trimmed.match(
      /^(?:input|sinput|extern)\s+(int|uint|long|double|float|bool|string)\s+([a-zA-Z_]\w*)\s*=\s*([^;]+);(?:\s*\/\/\s*(.*))?/
    );
    if (inputMatch) {
      const mqlType = inputMatch[1];
      const key = inputMatch[2];
      const rawVal = inputMatch[3].trim();
      const label = inputMatch[4]?.trim() || key.replace(/^Inp/, '');

      if (mqlType === 'int' || mqlType === 'uint' || mqlType === 'long') {
        const def = parseInt(rawVal, 10);
        if (Number.isFinite(def)) {
          params.push({
            key,
            label,
            type: 'int',
            defaultValue: def,
            value: def,
            min: Math.min(0, def),
            max: Math.max(200, Math.abs(def) * 4),
            step: 1,
          });
        }
      } else if (mqlType === 'double' || mqlType === 'float') {
        const def = parseFloat(rawVal);
        if (Number.isFinite(def)) {
          params.push({
            key,
            label,
            type: 'float',
            defaultValue: def,
            value: def,
            min: Math.min(0, def),
            max: Math.max(50, Math.abs(def) * 4),
            step: 0.1,
          });
        }
      } else if (mqlType === 'bool') {
        const def = rawVal.toLowerCase() === 'true';
        params.push({
          key,
          label,
          type: 'bool',
          defaultValue: def,
          value: def,
        });
      } else if (mqlType === 'string') {
        const strMatch = rawVal.match(/^"(.*)"$/) || rawVal.match(/^'(.*)'$/);
        const def = strMatch ? strMatch[1] : rawVal;
        params.push({
          key,
          label,
          type: 'string',
          defaultValue: def,
          value: def,
        });
      }
    }
  });

  if (!hasOnTick) {
    diagnostics.push({
      line: 1,
      severity: 'error',
      message: 'Missing required void OnTick() event handler in MQL5 Expert Advisor.',
    });
  }

  if (!hasOnInit) {
    diagnostics.push({
      line: 1,
      severity: 'info',
      message: 'Optional int OnInit() not declared; default initialization will be used.',
    });
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  if (!hasErrors) {
    diagnostics.push({
      line: 1,
      severity: 'info',
      message: `MQL5 source validated (${params.length} input parameters · ${
        usesDll ? 'DLL Compatibility Warning' : 'Remote Agent Safe'
      }).`,
    });
  }

  return {
    name,
    version,
    params,
    diagnostics,
    valid: !hasErrors,
    usesDll,
    hasOnTick,
    hasOnInit,
  };
}

export function generateMt5TesterIni(
  config: BacktestConfig,
  optAlgorithm: OptimizationAlgorithm = 'disabled',
  optCriterion: OptimizationCriterion = 'complex_max'
): string {
  const modelling = resolveModellingMode(config);
  const model = getMt5ModelCode(modelling);
  const optCode =
    OPTIMIZATION_ALGORITHM_OPTIONS.find((o) => o.value === optAlgorithm)?.cliCode ?? 0;
  const critCode =
    OPTIMIZATION_CRITERION_OPTIONS.find((o) => o.value === optCriterion)?.cliCode ?? 6;

  const periodMap: Record<string, string> = {
    M1: 'M1',
    M5: 'M5',
    M15: 'M15',
    M30: 'M30',
    H1: 'H1',
    H4: 'H4',
    D1: 'D1',
  };

  const paramLines = Object.entries(config.params)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  return [
    '; Auto-generated MetaTrader 5 Strategy Tester CLI Configuration',
    '[Tester]',
    `Expert=${config.strategyName.replace(/\s+/g, '_')}.ex5`,
    `Symbol=${config.symbol}`,
    `Period=${periodMap[config.timeframe] || 'H1'}`,
    `Model=${model}`,
    `ExecutionMode=0`,
    `Optimization=${optCode}`,
    `OptimizationCriterion=${critCode}`,
    `FromDate=${config.dateFrom.replace(/-/g, '.')}`,
    `ToDate=${config.dateTo.replace(/-/g, '.')}`,
    `ForwardMode=0`,
    `Deposit=${config.initialCapital}`,
    `Currency=USD`,
    `Leverage=1:100`,
    `Report=reports\\${config.strategyId}_${config.symbol}.htm`,
    `ReplaceReport=1`,
    `ShutdownTerminal=1`,
    '',
    '[TesterInputs]',
    paramLines || '; Default EA inputs',
  ].join('\n');
}

export interface GridBotSpec {
  isGridBot: boolean;
  gridStepPips: number;
  maxOrders: number;
  lotMultiplier: number;
  basketTpPips: number;
  basketSlPips: number;
  allowLong: boolean;
  allowShort: boolean;
  useTrendFilter: boolean;
  fastLen: number;
  slowLen: number;
  rsiLen: number;
}

export function detectGridBotSpec(
  strategyName: string,
  code: string,
  params: Record<string, StrategyParamValue>,
  pipSize: number
): GridBotSpec {
  const keys = Object.keys(params);
  const joinedKeys = keys.join(' ');
  const isGridBot =
    /grid|martingale|basket|dca|averaging|gridstep|grid_step|maxorders|max_orders|maxlevels|lotmult/i.test(
      `${strategyName} ${joinedKeys}`
    ) ||
    /(?:grid_?step|grid_?dist|max_?orders|lot_?mult|basket_?tp)/i.test(code);

  const entries = Object.entries(params);
  const findNum = (pat: RegExp): number | undefined => {
    for (const [k, v] of entries) {
      if (typeof v === 'number' && Number.isFinite(v) && pat.test(k)) return v;
    }
    return undefined;
  };
  const findBool = (pat: RegExp): boolean | undefined => {
    for (const [k, v] of entries) {
      if (typeof v === 'boolean' && pat.test(k)) return v;
    }
    return undefined;
  };

  const toPips = (raw: number, keyHint = ''): number => {
    if (raw <= 0) return 0;
    // MQL5 grid EAs commonly specify GridStep / TP in Points (e.g. 200 pts = 20 pips)
    if (raw >= 60 || /point|pt/i.test(keyHint)) {
      return Math.max(4, raw / (pipSize <= 0.001 ? 10 : 10));
    }
    return Math.max(4, raw);
  };

  const stepEntry = entries.find(
    ([k, v]) =>
      typeof v === 'number' &&
      Number.isFinite(v) &&
      /grid.*step|grid.*dist|step.*pip|step.*pt|grid.*gap|pip.*step|distance/i.test(k)
  );
  const rawStep = stepEntry ? Number(stepEntry[1]) : 20;
  const gridStepPips = Math.min(180, Math.max(5, toPips(rawStep, stepEntry?.[0] || '')));

  const rawMaxOrders = findNum(/max.*order|max.*level|max.*trade|max.*layer|grid.*count|max.*grid/i);
  const maxOrders = Math.min(18, Math.max(2, Math.round(rawMaxOrders ?? 6)));

  const rawMult = findNum(/lot.*mult|martingale|multiplier|scale.*lot|lot_?exp/i);
  const lotMultiplier = Math.min(2.2, Math.max(1.0, rawMult ?? 1.35));

  const tpEntry = entries.find(
    ([k, v]) =>
      typeof v === 'number' &&
      Number.isFinite(v) &&
      v > 0 &&
      /basket.*tp|take.*profit|\btp\b|target/i.test(k)
  );
  const rawTp = tpEntry ? Number(tpEntry[1]) : gridStepPips * 1.4;
  const basketTpPips = Math.min(300, Math.max(6, toPips(rawTp, tpEntry?.[0] || '')));

  const slEntry = entries.find(
    ([k, v]) =>
      typeof v === 'number' &&
      Number.isFinite(v) &&
      v > 0 &&
      /basket.*sl|stop.*loss|\bsl\b/i.test(k)
  );
  const rawSl = slEntry ? Number(slEntry[1]) : 0;
  const basketSlPips = rawSl > 0 ? Math.min(1500, Math.max(gridStepPips * 2, toPips(rawSl, slEntry?.[0] || ''))) : 0;

  const allowLong = findBool(/allow.*buy|enable.*buy|trade.*long/i) ?? true;
  const allowShort = findBool(/allow.*sell|allow.*short|enable.*sell|bidirectional/i) ?? true;
  const useTrendFilter = findBool(/use.*trend|use.*filter|trend.*filter|ema.*filter|rsi.*filter/i) ?? false;

  const fastRaw = findNum(/fast.*(?:ema|ma|len|per)|ema.*1/i);
  const slowRaw = findNum(/slow.*(?:ema|ma|len|per)|ema.*2/i);
  const rsiRaw = findNum(/rsi.*(?:len|per|period)/i);
  const fastLen = Math.min(40, Math.max(3, Math.round(fastRaw ?? 10)));
  const slowLen = Math.min(120, Math.max(fastLen + 4, Math.round(slowRaw ?? 28)));
  const rsiLen = Math.min(40, Math.max(3, Math.round(rsiRaw ?? 14)));

  return {
    isGridBot,
    gridStepPips,
    maxOrders,
    lotMultiplier,
    basketTpPips,
    basketSlPips,
    allowLong,
    allowShort,
    useTrendFilter,
    fastLen,
    slowLen,
    rsiLen,
  };
}

export interface IndicatorCache {
  barsKey?: string;
  ema: Map<number, (number | null)[]>;
  rsi: Map<number, (number | null)[]>;
  atr: Map<number, (number | null)[]>;
}

export function createIndicatorCache(): IndicatorCache {
  return {
    barsKey: undefined,
    ema: new Map(),
    rsi: new Map(),
    atr: new Map(),
  };
}

function computeBarsCacheSignature(
  bars: { open: number; high: number; low: number; close: number; time?: number }[]
): string {
  const n = bars.length;
  if (n === 0) return '0';
  const first = bars[0];
  const mid = bars[Math.floor(n / 2)];
  const last = bars[n - 1];
  return `${n}|${first.time ?? ''}:${first.close}|${mid.time ?? ''}:${mid.close}|${last.time ?? ''}:${last.close}`;
}

export function evaluateMql5StrategyBars(
  code: string,
  bars: { open: number; high: number; low: number; close: number; time?: number }[],
  params: Record<string, StrategyParamValue>,
  cache?: IndicatorCache
): StrategySignalResult {
  if (cache) {
    const sig = computeBarsCacheSignature(bars);
    if (cache.barsKey !== sig) {
      cache.barsKey = sig;
      cache.ema.clear();
      cache.rsi.clear();
      cache.atr.clear();
    }
  }
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const n = bars.length;

  const entries = Object.entries(params);
  const numericEntries = entries.filter(
    ([, v]) => typeof v === 'number' && Number.isFinite(v)
  ) as [string, number][];
  const boolEntries = entries.filter(([, v]) => typeof v === 'boolean') as [
    string,
    boolean,
  ][];
  const usedKeys = new Set<string>();

  const claimNum = (patterns: RegExp[]): number | undefined => {
    for (const pat of patterns) {
      const hit = numericEntries.find(([k]) => !usedKeys.has(k) && pat.test(k));
      if (hit) {
        usedKeys.add(hit[0]);
        return hit[1];
      }
    }
    return undefined;
  };

  const claimBool = (patterns: RegExp[]): boolean | undefined => {
    for (const pat of patterns) {
      const hit = boolEntries.find(([k]) => !usedKeys.has(k) && pat.test(k));
      if (hit) {
        usedKeys.add(hit[0]);
        return hit[1];
      }
    }
    return undefined;
  };

  // 1. Semantic matches strictly across inputs declared inside this EA
  let fastRaw = claimNum([
    /^(?:inp)?fast(?:ema|ma|sma|period|len)?$/i,
    /fast|short_?(?:ma|ema|len|per)|quick|len_?1|period_?1|ma_?1/i,
  ]);
  let slowRaw = claimNum([
    /^(?:inp)?slow(?:ema|ma|sma|period|len)?$/i,
    /slow|long_?(?:ma|ema|len|per)|trend|macro|len_?2|period_?2|ma_?2/i,
  ]);
  let breakoutRaw = claimNum([/breakout|donchian|channel|lookback|\bbars\b/i]);
  let rsiRaw = claimNum([/rsi.*(?:len|per|period)?/i, /osc/i]);
  let atrRaw = claimNum([/atr.*(?:len|per|period)?/i]);
  let slRaw = claimNum([/(?:^|_)sl(?:_|$)|stop_?loss|stop.*atr|sl.*mult|risk/i]);
  let tpRaw = claimNum([/(?:^|_)tp(?:_|$)|take_?profit|target|tp.*mult|reward/i]);

  // 2. Positional fallback ONLY for plausible period/multiplier params (never Magic/Hour/GridStep/Color)
  const nonPeriodKey =
    /magic|lot|hour|min|sec|slip|spread|step|dist|point|pip|level|order|layer|max|count|color|clr|corner|font|alert|delay|wait|digits|percent|pct|panel|hud|xdist|ydist/i;
  const unusedInts = numericEntries.filter(
    ([k, v]) => !usedKeys.has(k) && Number.isInteger(v) && v >= 2 && v <= 120 && !nonPeriodKey.test(k)
  );
  const unusedFloats = numericEntries.filter(
    ([k, v]) => !usedKeys.has(k) && !Number.isInteger(v) && v > 0 && v <= 15 && !nonPeriodKey.test(k)
  );

  if (fastRaw === undefined && unusedInts.length > 0) {
    const pick = unusedInts.shift()!;
    usedKeys.add(pick[0]);
    fastRaw = pick[1];
  }
  if (slowRaw === undefined && unusedInts.length > 0) {
    const pick = unusedInts.shift()!;
    usedKeys.add(pick[0]);
    slowRaw = pick[1];
  }
  if (rsiRaw === undefined && unusedInts.length > 0) {
    const pick = unusedInts.shift()!;
    usedKeys.add(pick[0]);
    rsiRaw = pick[1];
  }
  if (breakoutRaw === undefined && unusedInts.length > 0) {
    const pick = unusedInts.shift()!;
    usedKeys.add(pick[0]);
    breakoutRaw = pick[1];
  }
  if (slRaw === undefined && unusedFloats.length > 0) {
    const pick = unusedFloats.shift()!;
    usedKeys.add(pick[0]);
    slRaw = pick[1];
  }
  if (tpRaw === undefined && unusedFloats.length > 0) {
    const pick = unusedFloats.shift()!;
    usedKeys.add(pick[0]);
    tpRaw = pick[1];
  }

  const fastLen = Math.min(40, Math.max(2, Math.round(fastRaw ?? 10)));
  const slowLen = Math.min(120, Math.max(fastLen + 2, Math.round(slowRaw ?? Math.max(fastLen * 2, 26))));
  const rsiLen = Math.max(2, Math.min(50, Math.round(rsiRaw ?? 14)));
  const atrLen = Math.max(2, Math.min(50, Math.round(atrRaw ?? 14)));
  const slMult = Math.min(12, Math.max(0.2, slRaw ?? 1.6));
  const tpMult = Math.min(18, Math.max(0.3, tpRaw ?? 2.4));
  const breakoutLookback = Math.min(80, Math.max(4, Math.round(breakoutRaw ?? 20)));

  const useBreakoutFlag = claimBool([/breakout|donchian|channel/i]);
  const enableBreakout =
    useBreakoutFlag !== undefined
      ? useBreakoutFlag
      : code.includes('Donchian') || code.includes('iHighest');
  const allowShort = claimBool([/short|sell|bidirectional/i]) ?? true;
  const useRsiGuard = claimBool([/rsi|filter|guard/i]) ?? true;
  const reverseMode = claimBool([/reverse|invert|flip/i]) ?? false;

  const getEma = (period: number) => {
    if (!cache) return calcEMA(closes, period);
    let hit = cache.ema.get(period);
    if (!hit) {
      hit = calcEMA(closes, period);
      cache.ema.set(period, hit);
    }
    return hit;
  };
  const getRsi = (period: number) => {
    if (!cache) return calcRSI(closes, period);
    let hit = cache.rsi.get(period);
    if (!hit) {
      hit = calcRSI(closes, period);
      cache.rsi.set(period, hit);
    }
    return hit;
  };
  const getAtr = (period: number) => {
    if (!cache) return calcATR(highs, lows, closes, period);
    let hit = cache.atr.get(period);
    if (!hit) {
      hit = calcATR(highs, lows, closes, period);
      cache.atr.set(period, hit);
    }
    return hit;
  };

  const fastEma = getEma(fastLen);
  const slowEma = getEma(slowLen);
  const rsi = getRsi(rsiLen);
  const atr = getAtr(atrLen);

  const signals: ('long' | 'short' | 'close' | 'none')[] = new Array(n).fill('none');
  const slPrices: (number | null)[] = new Array(n).fill(null);
  const tpPrices: (number | null)[] = new Array(n).fill(null);

  const startBar = enableBreakout ? Math.max(breakoutLookback, slowLen) : slowLen;

  for (let i = startBar; i < n; i++) {
    const a = atr[i] ?? closes[i] * 0.005;
    const r = rsi[i] ?? 50;
    let sig: 'long' | 'short' | 'none' = 'none';

    if (enableBreakout) {
      let prevHigh = -Infinity;
      let prevLow = Infinity;
      for (let k = i - breakoutLookback; k < i; k++) {
        if (highs[k] > prevHigh) prevHigh = highs[k];
        if (lows[k] < prevLow) prevLow = lows[k];
      }
      if (closes[i] > prevHigh && (fastEma[i] ?? closes[i]) > (slowEma[i] ?? 0)) {
        sig = 'long';
      } else if (closes[i] < prevLow && (fastEma[i] ?? closes[i]) < (slowEma[i] ?? Infinity)) {
        sig = 'short';
      }
    } else {
      const longOk = !useRsiGuard || r < 70;
      const shortOk = !useRsiGuard || r > 30;
      if (crossover(fastEma, slowEma, i) && longOk) {
        sig = 'long';
      } else if (crossunder(fastEma, slowEma, i) && shortOk) {
        sig = 'short';
      }
    }

    if (reverseMode && sig !== 'none') {
      sig = sig === 'long' ? 'short' : 'long';
    }
    if (!allowShort && sig === 'short') {
      sig = 'none';
    }

    if (sig === 'long') {
      signals[i] = 'long';
      slPrices[i] = closes[i] - a * slMult;
      tpPrices[i] = closes[i] + a * tpMult;
    } else if (sig === 'short') {
      signals[i] = 'short';
      slPrices[i] = closes[i] + a * slMult;
      tpPrices[i] = closes[i] - a * tpMult;
    }
  }

  return {
    supported: true,
    signals,
    slPrices,
    tpPrices,
    indicators: [
      { id: 'mt5_fast_ema', label: `MQL5 Fast EMA (${fastLen})`, pane: 'overlay', color: '#38BDF8', values: fastEma },
      { id: 'mt5_slow_ema', label: `MQL5 Slow EMA (${slowLen})`, pane: 'overlay', color: '#F59E0B', values: slowEma },
      { id: 'mt5_rsi', label: `MQL5 RSI (${rsiLen})`, pane: 'oscillator', color: '#A78BFA', values: rsi },
    ],
  };
}

function parseMt5Number(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\u00A0/g, '').replace(/\s+/g, '').replace(/,/g, '');
  const m = cleaned.match(/^[-+]?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function parseMt5TimestampMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const normalized = raw.trim().replace(/\./g, '-');
  // Treat MT5 timestamps deterministically as UTC if no timezone suffix is present
  const isoCandidate = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(normalized)
    ? `${normalized.replace(' ', 'T')}${/[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized) ? '' : 'Z'}`
    : normalized;
  const ts = Date.parse(isoCandidate);
  return Number.isFinite(ts) ? ts : null;
}

interface OpenMt5DealLeg {
  dealId: string;
  positionId: string | null;
  orderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  ts: number;
  price: number;
  remainingVolume: number;
  commissionRemaining: number; // signed MT5 cashflow
  swapRemaining: number; // signed MT5 cashflow
  comment: string;
}

export interface Mt5HtmlParseOutput {
  trades: TradeRecord[];
  summary: Record<string, string>;
  validation: import('../types/quant').Mt5ReportValidation;
}

export function parseMt5HtmlReport(htmlText: string): Mt5HtmlParseOutput {
  const summary: Record<string, string> = {};
  const trades: TradeRecord[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
  const stripTags = (s: string) =>
    s
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  // Dynamic column mapping when MT5 Deals header row is present
  let colMap = {
    time: 0,
    deal: 1,
    symbol: 2,
    type: 3,
    direction: 4,
    volume: 5,
    price: 6,
    order: 7,
    commission: 8,
    swap: 9,
    profit: 10,
    balance: -1,
    comment: 11,
    position: -1,
  };
  let inDealsTable = false;

  const openLegs: OpenMt5DealLeg[] = [];
  let dealsParsed = 0;
  let unmatchedCloseDeals = 0;
  let tradeCounter = 1;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(htmlText)) !== null) {
    const cells: string[] = [];
    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
      cells.push(stripTags(cellMatch[1]));
    }
    if (cells.length === 0) continue;

    // Detect Deals table header row
    const lowerCells = cells.map((c) => c.toLowerCase());
    if (
      lowerCells.includes('deal') &&
      lowerCells.includes('type') &&
      lowerCells.includes('direction') &&
      lowerCells.includes('profit')
    ) {
      inDealsTable = true;
      colMap = {
        time: lowerCells.findIndex((c) => c === 'time'),
        deal: lowerCells.findIndex((c) => c === 'deal'),
        symbol: lowerCells.findIndex((c) => c === 'symbol'),
        type: lowerCells.findIndex((c) => c === 'type'),
        direction: lowerCells.findIndex((c) => c === 'direction'),
        volume: lowerCells.findIndex((c) => c === 'volume'),
        price: lowerCells.findIndex((c) => c === 'price'),
        order: lowerCells.findIndex((c) => c === 'order'),
        commission: lowerCells.findIndex((c) => c === 'commission'),
        swap: lowerCells.findIndex((c) => c === 'swap'),
        profit: lowerCells.findIndex((c) => c === 'profit'),
        balance: lowerCells.findIndex((c) => c === 'balance'),
        comment: lowerCells.findIndex((c) => c === 'comment'),
        position: lowerCells.findIndex((c) => c === 'position' || c === 'position id'),
      };
      continue;
    }

    // Parse summary key-value rows (supports 2-cell or multi-pair 4/6-cell MT5 summary rows)
    const isBuySellRow =
      cells.length >= 11 &&
      (cells[colMap.type >= 0 ? colMap.type : 3]?.toLowerCase() === 'buy' ||
        cells[colMap.type >= 0 ? colMap.type : 3]?.toLowerCase() === 'sell');

    if (!isBuySellRow && !inDealsTable && cells.length >= 2 && cells.length <= 6 && cells.length % 2 === 0) {
      for (let i = 0; i < cells.length; i += 2) {
        const k = cells[i]?.replace(/:$/, '').trim();
        const v = cells[i + 1]?.trim();
        if (k && v && !/^\d{4}\.\d{2}\.\d{2}/.test(k)) {
          summary[k] = v;
        }
      }
    }

    if (cells.length >= 11 && isBuySellRow) {
      const idxTime = colMap.time >= 0 ? colMap.time : 0;
      const idxDeal = colMap.deal >= 0 ? colMap.deal : 1;
      const idxSym = colMap.symbol >= 0 ? colMap.symbol : 2;
      const idxType = colMap.type >= 0 ? colMap.type : 3;
      const idxDir = colMap.direction >= 0 ? colMap.direction : 4;
      const idxVol = colMap.volume >= 0 ? colMap.volume : 5;
      const idxPrice = colMap.price >= 0 ? colMap.price : 6;
      const idxOrder = colMap.order >= 0 ? colMap.order : 7;
      const idxComm = colMap.commission >= 0 ? colMap.commission : 8;
      const idxSwap = colMap.swap >= 0 ? colMap.swap : 9;
      const idxProfit = colMap.profit >= 0 ? colMap.profit : 10;
      const idxComment =
        colMap.comment >= 0
          ? colMap.comment
          : cells.length >= 13
            ? 12
            : 11;

      const ts = parseMt5TimestampMs(cells[idxTime]);
      const dealId = cells[idxDeal] || String(dealsParsed + 1);
      const symbol = (cells[idxSym] || '').toUpperCase();
      const dealSide = cells[idxType].toLowerCase() === 'buy' ? 'buy' : 'sell';
      const dirRaw = cells[idxDir].toLowerCase().trim();
      const volume = parseMt5Number(cells[idxVol]) ?? 0;
      const price = parseMt5Number(cells[idxPrice]) ?? 0;
      const orderId = (cells[idxOrder] || '').trim();
      const rawComm = parseMt5Number(cells[idxComm]) ?? 0; // signed cashflow
      const rawSwap = parseMt5Number(cells[idxSwap]) ?? 0; // signed cashflow
      const rawProfit = parseMt5Number(cells[idxProfit]) ?? 0;
      const comment = (cells[idxComment] || '').trim();
      const explicitPosCell = colMap.position >= 0 ? (cells[colMap.position] || '').trim() : '';
      const commentPosMatch = comment.match(/(?:pos(?:ition)?\s*[:=#]?\s*|#)([a-zA-Z0-9_-]+)/i);
      const positionId = explicitPosCell || (commentPosMatch ? commentPosMatch[1] : null);

      if (ts === null || price <= 0 || volume <= 0) {
        errors.push(`Invalid deal row #${dealId}: missing valid timestamp, price, or volume.`);
        continue;
      }
      dealsParsed++;

      const isInOut = dirRaw === 'in/out' || dirRaw.includes('in/out');
      const isOut = isInOut || dirRaw === 'out' || dirRaw === 'out by' || dirRaw.startsWith('out');
      const isIn = isInOut || dirRaw === 'in';

      let remainingToClose = isOut ? volume : 0;
      let leftoverOpenVol = isIn && !isOut ? volume : 0;

      if (isOut) {
        const expectedOpenSide: 'buy' | 'sell' = dealSide === 'sell' ? 'buy' : 'sell';

        const findMatchingLegIdx = (): number => {
          // 1. Exact Position ID match if available
          if (positionId) {
            const posIdx = openLegs.findIndex(
              (l) => l.remainingVolume > 1e-9 && l.symbol === symbol && l.positionId === positionId
            );
            if (posIdx >= 0) return posIdx;
          }
          // 2. Exact Order ID match if identical
          if (orderId) {
            const ordIdx = openLegs.findIndex(
              (l) => l.remainingVolume > 1e-9 && l.symbol === symbol && l.orderId === orderId
            );
            if (ordIdx >= 0) return ordIdx;
          }
          // 3. FIFO opposite-side match on the same symbol
          return openLegs.findIndex(
            (l) => l.remainingVolume > 1e-9 && l.symbol === symbol && l.side === expectedOpenSide
          );
        };

        let matchedAtLeastOnce = false;
        while (remainingToClose > 1e-9) {
          const legIdx = findMatchingLegIdx();
          if (legIdx < 0) break;

          matchedAtLeastOnce = true;
          const leg = openLegs[legIdx];
          const closeVol = Math.min(remainingToClose, leg.remainingVolume);
          const legShare = closeVol / leg.remainingVolume;
          const outShare = closeVol / volume;

          const legCommCash = leg.commissionRemaining * legShare;
          const legSwapCash = leg.swapRemaining * legShare;
          const outCommCash = rawComm * outShare;
          const outSwapCash = rawSwap * outShare;
          const grossPnl = rawProfit * outShare;

          const totalCommCost = Number((-(legCommCash + outCommCash)).toFixed(4));
          const totalSwapCost = Number((-(legSwapCash + outSwapCash)).toFixed(4));
          const netPnl = Number((grossPnl + legCommCash + outCommCash + legSwapCash + outSwapCash).toFixed(2));

          leg.remainingVolume -= closeVol;
          leg.commissionRemaining -= legCommCash;
          leg.swapRemaining -= legSwapCash;
          remainingToClose -= closeVol;

          if (leg.remainingVolume <= 1e-9) {
            openLegs.splice(legIdx, 1);
          }

          const holdingMinutes = Math.max(0, Math.round((ts - leg.ts) / 60_000));
          trades.push({
            id: `MT5-${tradeCounter++}`,
            direction: leg.side === 'buy' ? 'long' : 'short',
            entryTime: leg.ts,
            exitTime: ts,
            entryPrice: leg.price,
            exitPrice: price,
            volume: Number(closeVol.toFixed(4)),
            sl: null,
            tp: null,
            grossPnl: Number(grossPnl.toFixed(2)),
            commission: Number(Math.abs(totalCommCost).toFixed(2)),
            slippageCost: 0,
            spreadCost: 0,
            swapCost: Number(totalSwapCost.toFixed(2)),
            netPnl,
            returnPct: 0,
            holdingBars: Math.max(1, Math.round(holdingMinutes / 60)),
            holdingMinutes,
            exitReason: /sl|stop/i.test(comment)
              ? 'stop_loss'
              : /tp|take/i.test(comment)
                ? 'take_profit'
                : /so|stop out/i.test(comment)
                  ? 'stop_out'
                  : 'signal',
            entryBarIndex: Math.max(0, tradeCounter - 2),
            exitBarIndex: Math.max(1, tradeCounter - 1),
            comment: comment || `MT5 Deal #${dealId}${positionId ? ` (pos ${positionId})` : ''}`,
          });
        }

        if (!matchedAtLeastOnce) {
          // Do NOT fabricate entryTime = ts - 3600000 or entryPrice = exitPrice
          unmatchedCloseDeals++;
          errors.push(
            `Unmatched MT5 exit deal #${dealId} (${symbol} ${dealSide} ${dirRaw}) without a matching opening 'in' deal; entry price and holding duration cannot be verified.`
          );
          const totalCommCost = Number(Math.abs(rawComm).toFixed(2));
          const totalSwapCost = Number((-rawSwap).toFixed(2));
          const netPnl = Number((rawProfit + rawComm + rawSwap).toFixed(2));
          trades.push({
            id: `MT5-UNMATCHED-${tradeCounter++}`,
            direction: dealSide === 'sell' ? 'long' : 'short',
            entryTime: 0,
            exitTime: ts,
            entryPrice: 0,
            exitPrice: price,
            volume,
            sl: null,
            tp: null,
            grossPnl: Number(rawProfit.toFixed(2)),
            commission: totalCommCost,
            slippageCost: 0,
            spreadCost: 0,
            swapCost: totalSwapCost,
            netPnl,
            returnPct: 0,
            holdingBars: 0,
            holdingMinutes: 0,
            exitReason: 'signal',
            entryBarIndex: 0,
            exitBarIndex: Math.max(1, tradeCounter - 1),
            comment: `${comment || 'MT5 Unmatched Exit'} [UNVERIFIED ENTRY]`,
          });
        } else if (isInOut && remainingToClose > 1e-9) {
          leftoverOpenVol = remainingToClose;
        }
      }

      if (isIn && leftoverOpenVol > 1e-9) {
        const ratio = leftoverOpenVol / volume;
        openLegs.push({
          dealId,
          positionId,
          orderId,
          symbol,
          side: dealSide,
          ts,
          price,
          remainingVolume: leftoverOpenVol,
          commissionRemaining: rawComm * ratio,
          swapRemaining: rawSwap * ratio,
          comment,
        });
      }
    }
  }

  const unmatchedOpenDeals = openLegs.filter((l) => l.remainingVolume > 1e-9).length;
  if (unmatchedOpenDeals > 0) {
    warnings.push(`${unmatchedOpenDeals} opening 'in' deal(s) remained unclosed at end of MT5 report.`);
  }

  const reconciledNetProfit = Number(trades.reduce((s, t) => s + t.netPnl, 0).toFixed(2));
  const reportedNetProfit = parseMt5Number(summary['Total Net Profit']);
  const netProfitDelta =
    reportedNetProfit !== null
      ? Number(Math.abs(reconciledNetProfit - reportedNetProfit).toFixed(2))
      : null;

  if (netProfitDelta !== null && netProfitDelta > Math.max(0.5, trades.length * 0.05)) {
    errors.push(
      `Reconciled trade net profit ($${reconciledNetProfit.toFixed(2)}) differs from MT5 summary Total Net Profit ($${reportedNetProfit!.toFixed(2)}) by $${netProfitDelta.toFixed(2)}.`
    );
  }

  if (dealsParsed === 0) {
    errors.push('No MT5 Deals rows were found in the Strategy Tester HTML report.');
  }

  const pairedTrades = trades.filter((t) => t.entryTime > 0 && t.entryPrice > 0).length;

  return {
    trades,
    summary,
    validation: {
      valid: errors.length === 0 && pairedTrades > 0 && unmatchedCloseDeals === 0,
      dealsParsed,
      pairedTrades,
      unmatchedOpenDeals,
      unmatchedCloseDeals,
      reconciledNetProfit,
      reportedNetProfit,
      netProfitDelta,
      errors,
      warnings,
    },
  };
}

