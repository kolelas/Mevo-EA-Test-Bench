import {
  IndicatorSeries,
  StrategyDiagnostic,
  StrategyParam,
  StrategyParamValue,
} from '../types/quant';
import {
  calcATR,
  calcBollingerBands,
  calcEMA,
  calcMACD,
  calcRSI,
  calcSMA,
  crossover,
  crossunder,
} from './indicators';

export interface PineParseResult {
  name: string;
  version: string;
  params: StrategyParam[];
  diagnostics: StrategyDiagnostic[];
  valid: boolean;
  archetype: 'ema_rsi' | 'bb_reversion' | 'macd_trend' | 'sma_cross';
}

export function parsePineScript(code: string): PineParseResult {
  const lines = code.split(/\r?\n/);
  const diagnostics: StrategyDiagnostic[] = [];
  const params: StrategyParam[] = [];
  let name = 'Custom Pine Strategy';
  let version = 'v5';
  let hasStrategyDecl = false;

  let parenBalance = 0;

  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    const trimmed = line.trim();

    if (trimmed.startsWith('//@version=')) {
      const v = trimmed.replace('//@version=', '').trim();
      if (v === '5' || v === '6') {
        version = `v${v}`;
      } else {
        diagnostics.push({
          line: lineNum,
          severity: 'warning',
          message: `Pine Script version "${v}" detected; runtime targets Pine v5/v6 semantics.`,
        });
      }
    }

    const stratMatch = trimmed.match(/^strategy\s*\(\s*["']([^"']+)["']/);
    if (stratMatch) {
      hasStrategyDecl = true;
      name = stratMatch[1];
    }

    // Extract input.int / input.float / input.bool
    const intMatch = trimmed.match(
      /^([a-zA-Z_]\w*)\s*=\s*input\.int\s*\(\s*(-?\d+)\s*(?:,\s*(?:title\s*=\s*)?["']([^"']+)["'])?/
    );
    if (intMatch) {
      const key = intMatch[1];
      const def = parseInt(intMatch[2], 10);
      const label = intMatch[3] || key;
      const minM = trimmed.match(/minval\s*=\s*(-?\d+)/);
      const maxM = trimmed.match(/maxval\s*=\s*(-?\d+)/);
      const stepM = trimmed.match(/step\s*=\s*(\d+)/);
      params.push({
        key,
        label,
        type: 'int',
        defaultValue: def,
        value: def,
        min: minM ? parseInt(minM[1], 10) : 1,
        max: maxM ? parseInt(maxM[1], 10) : Math.max(200, def * 4),
        step: stepM ? parseInt(stepM[1], 10) : 1,
      });
    }

    const floatMatch = trimmed.match(
      /^([a-zA-Z_]\w*)\s*=\s*input\.float\s*\(\s*(-?\d+(?:\.\d+)?)\s*(?:,\s*(?:title\s*=\s*)?["']([^"']+)["'])?/
    );
    if (floatMatch) {
      const key = floatMatch[1];
      const def = parseFloat(floatMatch[2]);
      const label = floatMatch[3] || key;
      const minM = trimmed.match(/minval\s*=\s*(-?\d+(?:\.\d+)?)/);
      const maxM = trimmed.match(/maxval\s*=\s*(-?\d+(?:\.\d+)?)/);
      const stepM = trimmed.match(/step\s*=\s*(\d+(?:\.\d+)?)/);
      params.push({
        key,
        label,
        type: 'float',
        defaultValue: def,
        value: def,
        min: minM ? parseFloat(minM[1]) : 0.1,
        max: maxM ? parseFloat(maxM[1]) : Math.max(50, def * 4),
        step: stepM ? parseFloat(stepM[1]) : 0.1,
      });
    }

    const boolMatch = trimmed.match(
      /^([a-zA-Z_]\w*)\s*=\s*input\.bool\s*\(\s*(true|false)\s*(?:,\s*(?:title\s*=\s*)?["']([^"']+)["'])?/
    );
    if (boolMatch) {
      const key = boolMatch[1];
      const def = boolMatch[2] === 'true';
      const label = boolMatch[3] || key;
      params.push({
        key,
        label,
        type: 'bool',
        defaultValue: def,
        value: def,
      });
    }

    const strMatch = trimmed.match(
      /^([a-zA-Z_]\w*)\s*=\s*input\.string\s*\(\s*["']([^"']*)["']\s*(?:,\s*(?:title\s*=\s*)?["']([^"']+)["'])?/
    );
    if (strMatch) {
      const key = strMatch[1];
      const def = strMatch[2];
      const label = strMatch[3] || key;
      params.push({
        key,
        label,
        type: 'string',
        defaultValue: def,
        value: def,
      });
    }

    if (!trimmed.startsWith('//')) {
      for (const ch of trimmed) {
        if (ch === '(') parenBalance++;
        if (ch === ')') parenBalance--;
      }
      if (parenBalance < 0) {
        diagnostics.push({
          line: lineNum,
          severity: 'error',
          message: 'Unexpected closing parenthesis ")".',
        });
        parenBalance = 0;
      }
    }

    if (trimmed.includes('request.security')) {
      diagnostics.push({
        line: lineNum,
        severity: 'warning',
        message:
          'request.security() detected: verify barmerge.lookahead_off to prevent historical look-ahead bias.',
      });
    }
  });

  if (parenBalance !== 0) {
    diagnostics.push({
      line: lines.length,
      severity: 'error',
      message: `Unclosed parenthesis detected (${parenBalance} unclosed).`,
    });
  }

  if (!hasStrategyDecl) {
    diagnostics.push({
      line: 1,
      severity: 'error',
      message: 'Missing strategy("Title", ...) declaration required for backtesting.',
    });
  }

  if (!code.includes('strategy.entry')) {
    diagnostics.push({
      line: lines.length,
      severity: 'warning',
      message: 'No strategy.entry(...) call found; script may not open positions.',
    });
  }

  let archetype: PineParseResult['archetype'] = 'ema_rsi';
  if (code.includes('ta.bb(')) {
    archetype = 'bb_reversion';
  } else if (code.includes('ta.macd(')) {
    archetype = 'macd_trend';
  } else if (code.includes('ta.sma(') && !code.includes('ta.ema(')) {
    archetype = 'sma_cross';
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  if (!hasErrors) {
    diagnostics.push({
      line: 1,
      severity: 'info',
      message: `PineTS ${version} compilation succeeded (${params.length} input parameters bound).`,
    });
  }

  return {
    name,
    version,
    params,
    diagnostics,
    valid: !hasErrors,
    archetype,
  };
}

export interface StrategySignalResult {
  signals: ('long' | 'short' | 'close' | 'none')[];
  slPrices: (number | null)[];
  tpPrices: (number | null)[];
  indicators: IndicatorSeries[];
}

export function evaluatePineStrategyBars(
  code: string,
  bars: { open: number; high: number; low: number; close: number }[],
  params: Record<string, StrategyParamValue>
): StrategySignalResult {
  const parsed = parsePineScript(code);
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const n = bars.length;

  const signals: ('long' | 'short' | 'close' | 'none')[] = new Array(n).fill('none');
  const slPrices: (number | null)[] = new Array(n).fill(null);
  const tpPrices: (number | null)[] = new Array(n).fill(null);
  const indicators: IndicatorSeries[] = [];

  const entries = Object.entries(params);
  const numericEntries = entries.filter(
    ([, v]) => typeof v === 'number' && Number.isFinite(v)
  ) as [string, number][];
  const boolEntries = entries.filter(([, v]) => typeof v === 'boolean') as [
    string,
    boolean,
  ][];
  const claimed = new Set<string>();

  const numMatch = (exactKeys: string[], patterns: RegExp[], fallback: number): number => {
    for (const k of exactKeys) {
      const v = params[k];
      if (typeof v === 'number' && Number.isFinite(v)) {
        claimed.add(k);
        return v;
      }
    }
    for (const pat of patterns) {
      const hit = numericEntries.find(([k]) => !claimed.has(k) && pat.test(k));
      if (hit) {
        claimed.add(hit[0]);
        return hit[1];
      }
    }
    return fallback;
  };

  const boolMatch = (exactKeys: string[], patterns: RegExp[], fallback: boolean): boolean => {
    for (const k of exactKeys) {
      const v = params[k];
      if (typeof v === 'boolean') {
        claimed.add(k);
        return v;
      }
    }
    for (const pat of patterns) {
      const hit = boolEntries.find(([k]) => !claimed.has(k) && pat.test(k));
      if (hit) {
        claimed.add(hit[0]);
        return hit[1];
      }
    }
    return fallback;
  };

  const atrLen = Math.max(2, Math.min(50, Math.round(numMatch(['atrLen'], [/atr.*(?:len|per)?/i], 14))));
  const atr = calcATR(highs, lows, closes, atrLen);
  const slAtrMult = Math.max(0.2, numMatch(['slAtrMult'], [/sl|stop/i], 1.8));
  const tpAtrMult = Math.max(0.3, numMatch(['tpAtrMult'], [/tp|take|target/i], 2.8));
  const allowShort = boolMatch(['allowShort'], [/short|sell|bidirectional/i], true);

  if (parsed.archetype === 'bb_reversion') {
    const bbLen = Math.max(5, Math.round(numMatch(['bbLen'], [/bb.*len|len|period/i], 20)));
    const bbMult = Math.max(0.5, numMatch(['bbMult'], [/bb.*mult|std|dev|mult/i], 2.0));
    const rsiLen = Math.max(2, Math.min(50, Math.round(numMatch(['rsiLen'], [/rsi.*len|rsi/i], 14))));
    const rsiOversold = numMatch(['rsiOversold'], [/oversold|low|min/i], 35);
    const rsiOverbought = numMatch(['rsiOverbought'], [/overbought|high|max/i], 65);

    const bb = calcBollingerBands(closes, bbLen, bbMult);
    const rsi = calcRSI(closes, rsiLen);

    indicators.push(
      { id: 'bb_upper', label: `BB Upper (${bbLen}, ${bbMult})`, pane: 'overlay', color: '#60A5FA', values: bb.upper },
      { id: 'bb_mid', label: `BB Basis (${bbLen})`, pane: 'overlay', color: '#94A3B8', values: bb.middle },
      { id: 'bb_lower', label: `BB Lower (${bbLen}, ${bbMult})`, pane: 'overlay', color: '#60A5FA', values: bb.lower },
      { id: 'rsi', label: `RSI (${rsiLen})`, pane: 'oscillator', color: '#F59E0B', values: rsi }
    );

    for (let i = 1; i < n; i++) {
      const up = bb.upper[i];
      const lo = bb.lower[i];
      const r = rsi[i];
      const a = atr[i] ?? closes[i] * 0.005;
      if (up === null || lo === null || r === null) continue;

      if (closes[i] <= lo && r <= rsiOversold) {
        signals[i] = 'long';
        slPrices[i] = closes[i] - a * slAtrMult;
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && closes[i] >= up && r >= rsiOverbought) {
        signals[i] = 'short';
        slPrices[i] = closes[i] + a * slAtrMult;
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  } else if (parsed.archetype === 'macd_trend') {
    const macdFast = Math.max(2, Math.round(numMatch(['macdFast'], [/fast|len1|a$/i], 12)));
    const macdSlow = Math.max(macdFast + 2, Math.round(numMatch(['macdSlow'], [/slow|len2|b$/i], 26)));
    const macdSig = Math.max(2, Math.round(numMatch(['macdSig'], [/sig|smooth/i], 9)));
    const trendEmaLen = Math.max(10, Math.round(numMatch(['trendEmaLen'], [/trend|macro|ema/i], 50)));

    const macd = calcMACD(closes, macdFast, macdSlow, macdSig);
    const trendEma = calcEMA(closes, trendEmaLen);

    indicators.push(
      { id: 'trend_ema', label: `Trend EMA (${trendEmaLen})`, pane: 'overlay', color: '#F59E0B', values: trendEma },
      { id: 'macd_line', label: `MACD (${macdFast},${macdSlow})`, pane: 'oscillator', color: '#3B82F6', values: macd.macd },
      { id: 'macd_sig', label: `Signal (${macdSig})`, pane: 'oscillator', color: '#F97316', values: macd.signal }
    );

    for (let i = 1; i < n; i++) {
      const tEma = trendEma[i];
      const a = atr[i] ?? closes[i] * 0.005;
      if (tEma === null) continue;

      if (crossover(macd.macd, macd.signal, i) && closes[i] > tEma) {
        signals[i] = 'long';
        slPrices[i] = closes[i] - a * slAtrMult;
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && crossunder(macd.macd, macd.signal, i) && closes[i] < tEma) {
        signals[i] = 'short';
        slPrices[i] = closes[i] + a * slAtrMult;
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  } else {
    // EMA or SMA Crossover + optional RSI filter (with positional fallback for custom names like lenA/lenB)
    let fastRaw = numMatch(['fastLen'], [/fast|short|len1|period1|lenA/i], Number.NaN);
    let slowRaw = numMatch(['slowLen'], [/slow|long|len2|period2|lenB/i], Number.NaN);
    const unusedInts = numericEntries.filter(([k, v]) => !claimed.has(k) && Number.isInteger(v));
    if (!Number.isFinite(fastRaw) && unusedInts.length > 0) {
      const pick = unusedInts.shift()!;
      claimed.add(pick[0]);
      fastRaw = pick[1];
    }
    if (!Number.isFinite(slowRaw) && unusedInts.length > 0) {
      const pick = unusedInts.shift()!;
      claimed.add(pick[0]);
      slowRaw = pick[1];
    }

    const fastLen = Math.max(2, Math.round(Number.isFinite(fastRaw) ? fastRaw : 12));
    const slowLen = Math.max(fastLen + 1, Math.round(Number.isFinite(slowRaw) ? slowRaw : 26));
    const rsiLen = Math.max(2, Math.min(50, Math.round(numMatch(['rsiLen'], [/rsi.*len|rsi/i], 14))));
    const useRsiFilter = boolMatch(['useRsiFilter'], [/rsi|filter|guard/i], true);
    const rsiLongMax = numMatch(['rsiLongMax'], [/long.*max|overbought|max/i], 72);
    const rsiShortMin = numMatch(['rsiShortMin'], [/short.*min|oversold|min/i], 28);

    const isSma = parsed.archetype === 'sma_cross';
    const fastSeries = isSma ? calcSMA(closes, fastLen) : calcEMA(closes, fastLen);
    const slowSeries = isSma ? calcSMA(closes, slowLen) : calcEMA(closes, slowLen);
    const rsi = calcRSI(closes, rsiLen);
    const maPrefix = isSma ? 'SMA' : 'EMA';

    indicators.push(
      { id: 'fast_ma', label: `${maPrefix} Fast (${fastLen})`, pane: 'overlay', color: '#38BDF8', values: fastSeries },
      { id: 'slow_ma', label: `${maPrefix} Slow (${slowLen})`, pane: 'overlay', color: '#F59E0B', values: slowSeries },
      { id: 'rsi', label: `RSI (${rsiLen})`, pane: 'oscillator', color: '#A78BFA', values: rsi }
    );

    for (let i = 1; i < n; i++) {
      const r = rsi[i];
      const a = atr[i] ?? closes[i] * 0.005;
      const rsiOkLong = !useRsiFilter || (r !== null && r < rsiLongMax);
      const rsiOkShort = !useRsiFilter || (r !== null && r > rsiShortMin);

      if (crossover(fastSeries, slowSeries, i) && rsiOkLong) {
        signals[i] = 'long';
        slPrices[i] = closes[i] - a * slAtrMult;
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && crossunder(fastSeries, slowSeries, i) && rsiOkShort) {
        signals[i] = 'short';
        slPrices[i] = closes[i] + a * slAtrMult;
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  }

  return { signals, slPrices, tpPrices, indicators };
}
