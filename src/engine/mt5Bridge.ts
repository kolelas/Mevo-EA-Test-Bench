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
  ema: Map<number, (number | null)[]>;
  rsi: Map<number, (number | null)[]>;
  atr: Map<number, (number | null)[]>;
}

export function createIndicatorCache(): IndicatorCache {
  return {
    ema: new Map(),
    rsi: new Map(),
    atr: new Map(),
  };
}

export function evaluateMql5StrategyBars(
  code: string,
  bars: { open: number; high: number; low: number; close: number }[],
  params: Record<string, StrategyParamValue>,
  cache?: IndicatorCache
): StrategySignalResult {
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

export function parseMt5HtmlReport(htmlText: string): {
  trades: TradeRecord[];
  summary: Record<string, string>;
} {
  const summary: Record<string, string> = {};
  const trades: TradeRecord[] = [];

  // Extract key-value rows commonly found in MetaTrader 5 HTML Strategy Tester Reports
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
  const stripTags = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();

  let rowMatch: RegExpExecArray | null;
  let tradeCounter = 1;

  while ((rowMatch = rowRegex.exec(htmlText)) !== null) {
    const cells: string[] = [];
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
      cells.push(stripTags(cellMatch[1]));
    }
    if (cells.length === 2 && cells[0] && cells[1]) {
      summary[cells[0].replace(/:$/, '')] = cells[1];
    }
    // Detect MT5 Deals row: Time | Deal | Symbol | Type (buy/sell) | Direction (in/out) | Volume | Price | Order | Commission | Swap | Profit
    if (cells.length >= 11 && (cells[3].toLowerCase() === 'buy' || cells[3].toLowerCase() === 'sell')) {
      const ts = Date.parse(cells[0].replace(/\./g, '-')) || Date.now();
      const direction = cells[3].toLowerCase() === 'buy' ? 'long' : 'short';
      const volume = parseFloat(cells[5]) || 0.1;
      const price = parseFloat(cells[6]) || 0;
      const commission = Math.abs(parseFloat(cells[8]) || 0);
      const netPnl = parseFloat(cells[10].replace(/\s+/g, '')) || 0;

      if (cells[4].toLowerCase().includes('out') && price > 0) {
        trades.push({
          id: `MT5-${tradeCounter++}`,
          direction,
          entryTime: ts - 3_600_000,
          exitTime: ts,
          entryPrice: price,
          exitPrice: price,
          volume,
          sl: null,
          tp: null,
          grossPnl: netPnl + commission,
          commission,
          slippageCost: 0,
          spreadCost: 0,
          netPnl,
          returnPct: 0,
          holdingBars: 1,
          holdingMinutes: 60,
          exitReason: 'signal',
          entryBarIndex: Math.max(0, tradeCounter - 2),
          exitBarIndex: Math.max(1, tradeCounter - 1),
          comment: cells[11] || 'MT5 Native Deal',
        });
      }
    }
  }

  return { trades, summary };
}
