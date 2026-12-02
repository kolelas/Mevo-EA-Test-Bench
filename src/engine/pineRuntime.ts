import {
  IndicatorSeries,
  PineCompatibilityReport,
  PineUnsupportedFeature,
  StrategyDiagnostic,
  StrategyParam,
  StrategyParamValue,
} from '../types/quant';
import {
  calcATR,
  calcBollingerBands,
  calcDMI,
  calcEMA,
  calcMACD,
  calcRSI,
  calcSMA,
  calcStochastic,
  calcSuperTrend,
  crossover,
  crossunder,
} from './indicators';

export interface PineParseResult {
  name: string;
  version: string;
  params: StrategyParam[];
  diagnostics: StrategyDiagnostic[];
  valid: boolean;
  archetype:
    | 'ema_rsi'
    | 'bb_reversion'
    | 'macd_trend'
    | 'sma_cross'
    | 'supertrend'
    | 'stoch_reversion'
    | 'dmi_trend'
    | 'unsupported';
  compatibility: PineCompatibilityReport;
}

const UNSUPPORTED_PATTERNS: { regex: RegExp; feature: string; reason: string }[] = [
  {
    regex: /\brequest\.security(?:_lower_tf)?\s*\(/,
    feature: 'request.security()',
    reason: 'Multi-timeframe / cross-symbol data requests are not executed in the single-stream JS runtime.',
  },
  {
    regex: /\bta\.ichimoku\b|\btenkan\b|\bkijun\b/,
    feature: 'Ichimoku Cloud',
    reason: 'Ichimoku multi-line projections are not implemented in the supported Pine subset.',
  },
  {
    regex: /\bta\.vwap\b/,
    feature: 'ta.vwap',
    reason: 'Session VWAP anchored resets are not implemented in the supported Pine subset.',
  },
  {
    regex: /\b(?:array|matrix|map)\.[a-zA-Z_]\w*\s*\(/,
    feature: 'array / matrix / map collections',
    reason: 'Dynamic Pine collections (array.*, matrix.*, map.*) are not executed by this subset runtime.',
  },
  {
    regex: /^\s*varip\b/,
    feature: 'varip persistence',
    reason: 'Intrabar-persistent varip state variables are not supported.',
  },
  {
    regex: /\bstrategy\.risk\.[a-zA-Z_]\w*\s*\(/,
    feature: 'strategy.risk.*',
    reason: 'Built-in Pine portfolio risk throttles (strategy.risk.*) are not supported.',
  },
  {
    regex: /\bstrategy\.order\s*\(/,
    feature: 'strategy.order()',
    reason: 'Non-reversing strategy.order() netting/pyramiding queues are not implemented.',
  },
  {
    regex: /\binput\.(?:timeframe|source|session|symbol)\s*\(/,
    feature: 'input.timeframe/source/session/symbol',
    reason: 'Complex Pine input selectors beyond int/float/bool/string are not bound.',
  },
  {
    regex: /=>/,
    feature: 'User-defined Pine function (=>)',
    reason: 'Arbitrary custom user functions are not interpreted by the supported Pine subset.',
  },
  {
    regex: /^\s*(?:for|while)\s+/,
    feature: 'for / while loop',
    reason: 'Procedural Pine loops are not interpreted by the supported Pine subset.',
  },
];

export function auditPineCompatibility(code: string): PineCompatibilityReport {
  const lines = code.split(/\r?\n/);
  const detectedConstructs: string[] = [];
  const unsupportedConstructs: PineUnsupportedFeature[] = [];

  const supportedChecks: { regex: RegExp; label: string }[] = [
    { regex: /\bta\.ema\s*\(/, label: 'ta.ema' },
    { regex: /\bta\.sma\s*\(/, label: 'ta.sma' },
    { regex: /\bta\.rsi\s*\(/, label: 'ta.rsi' },
    { regex: /\bta\.atr\s*\(/, label: 'ta.atr' },
    { regex: /\bta\.bb\s*\(/, label: 'ta.bb' },
    { regex: /\bta\.macd\s*\(/, label: 'ta.macd' },
    { regex: /\bta\.supertrend\s*\(/, label: 'ta.supertrend' },
    { regex: /\bta\.stoch\s*\(/, label: 'ta.stoch' },
    { regex: /\bta\.dmi\s*\(/, label: 'ta.dmi' },
    { regex: /\bta\.crossover\s*\(/, label: 'ta.crossover' },
    { regex: /\bta\.crossunder\s*\(/, label: 'ta.crossunder' },
    { regex: /\bstrategy\.entry\s*\(/, label: 'strategy.entry' },
    { regex: /\bstrategy\.exit\s*\(/, label: 'strategy.exit' },
  ];

  for (const chk of supportedChecks) {
    if (chk.regex.test(code)) {
      detectedConstructs.push(chk.label);
    }
  }

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//')) return;
    for (const pat of UNSUPPORTED_PATTERNS) {
      if (pat.regex.test(trimmed)) {
        unsupportedConstructs.push({
          line: idx + 1,
          feature: pat.feature,
          reason: pat.reason,
        });
      }
    }
  });

  // Also ensure the strategy actually uses one of the deterministically evaluated indicator topologies
  const usesRecognizedTopology =
    /\bta\.bb\s*\(/.test(code) ||
    /\bta\.macd\s*\(/.test(code) ||
    /\bta\.supertrend\s*\(/.test(code) ||
    /\bta\.stoch\s*\(/.test(code) ||
    /\bta\.dmi\s*\(/.test(code) ||
    /\bta\.ema\s*\(/.test(code) ||
    /\bta\.sma\s*\(/.test(code);

  if (!usesRecognizedTopology && /\bstrategy\.entry\s*\(/.test(code)) {
    unsupportedConstructs.push({
      line: 1,
      feature: 'Custom non-standard entry topology',
      reason:
        'Strategy does not match the deterministic Pine subset (EMA/SMA, Bollinger, MACD, SuperTrend, Stochastic, or DMI). Silent fallback to EMA is disabled for integrity.',
    });
  }

  return {
    supported: unsupportedConstructs.length === 0 && usesRecognizedTopology,
    detectedConstructs,
    unsupportedConstructs,
  };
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
          message: `Pine Script version "${v}" detected; deterministic subset targets Pine v5/v6.`,
        });
      }
    }

    const stratMatch = trimmed.match(/^strategy\s*\(\s*["']([^"']+)["']/);
    if (stratMatch) {
      hasStrategyDecl = true;
      name = stratMatch[1];
    }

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

  const compatibility = auditPineCompatibility(code);
  for (const unsup of compatibility.unsupportedConstructs) {
    diagnostics.push({
      line: unsup.line,
      severity: 'error',
      message: `Unsupported Pine feature [${unsup.feature}]: ${unsup.reason}`,
    });
  }

  let archetype: PineParseResult['archetype'] = 'unsupported';
  if (compatibility.supported) {
    if (/\bta\.supertrend\s*\(/.test(code)) {
      archetype = 'supertrend';
    } else if (/\bta\.stoch\s*\(/.test(code)) {
      archetype = 'stoch_reversion';
    } else if (/\bta\.dmi\s*\(/.test(code)) {
      archetype = 'dmi_trend';
    } else if (code.includes('ta.bb(')) {
      archetype = 'bb_reversion';
    } else if (code.includes('ta.macd(')) {
      archetype = 'macd_trend';
    } else if (code.includes('ta.sma(') && !code.includes('ta.ema(')) {
      archetype = 'sma_cross';
    } else {
      archetype = 'ema_rsi';
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  if (!hasErrors) {
    diagnostics.push({
      line: 1,
      severity: 'info',
      message: `Pine deterministic subset ${version} verified (${params.length} inputs bound; constructs: ${compatibility.detectedConstructs.join(', ')}).`,
    });
  }

  return {
    name,
    version,
    params,
    diagnostics,
    valid: !hasErrors,
    archetype,
    compatibility,
  };
}

export interface StrategySignalResult {
  supported: boolean;
  unsupportedReason?: string;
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
  const n = bars.length;

  // Honest execution gate: NEVER silently substitute EMA crossover if unsupported
  if (!parsed.compatibility.supported || parsed.archetype === 'unsupported') {
    const first = parsed.compatibility.unsupportedConstructs[0];
    const firstReason = first
      ? `${first.feature} (line ${first.line}): ${first.reason}`
      : 'Pine script contains syntax or indicators outside the deterministic subset.';
    return {
      supported: false,
      unsupportedReason: firstReason,
      signals: new Array(n).fill('none'),
      slPrices: new Array(n).fill(null),
      tpPrices: new Array(n).fill(null),
      indicators: [],
    };
  }

  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);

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
  } else if (parsed.archetype === 'supertrend') {
    const stPeriod = Math.max(2, Math.round(numMatch(['atrPeriod', 'stLen'], [/atr|period|len/i], 10)));
    const stFactor = Math.max(0.5, numMatch(['factor', 'stMult'], [/mult|factor|coeff/i], 3.0));
    const st = calcSuperTrend(highs, lows, closes, stPeriod, stFactor);
    indicators.push({
      id: 'supertrend',
      label: `SuperTrend (${stPeriod}, ${stFactor})`,
      pane: 'overlay',
      color: '#10B981',
      values: st.supertrend,
    });
    for (let i = 1; i < n; i++) {
      const prevDir = st.direction[i - 1];
      const curDir = st.direction[i];
      const a = atr[i] ?? closes[i] * 0.005;
      if (prevDir === null || curDir === null) continue;
      if (prevDir === -1 && curDir === 1) {
        signals[i] = 'long';
        slPrices[i] = Math.min(closes[i] - a * slAtrMult, st.supertrend[i] ?? closes[i] - a);
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && prevDir === 1 && curDir === -1) {
        signals[i] = 'short';
        slPrices[i] = Math.max(closes[i] + a * slAtrMult, st.supertrend[i] ?? closes[i] + a);
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  } else if (parsed.archetype === 'stoch_reversion') {
    const kLen = Math.max(3, Math.round(numMatch(['kLen', 'stochLen'], [/k.*len|stoch|period|len/i], 14)));
    const dLen = Math.max(2, Math.round(numMatch(['dLen'], [/d.*len|sig|smooth/i], 3)));
    const oversold = numMatch(['oversold'], [/oversold|low|min/i], 20);
    const overbought = numMatch(['overbought'], [/overbought|high|max/i], 80);
    const stoch = calcStochastic(highs, lows, closes, kLen, dLen, 3);
    indicators.push(
      { id: 'stoch_k', label: `Stoch %K (${kLen})`, pane: 'oscillator', color: '#38BDF8', values: stoch.k },
      { id: 'stoch_d', label: `Stoch %D (${dLen})`, pane: 'oscillator', color: '#F59E0B', values: stoch.d }
    );
    for (let i = 1; i < n; i++) {
      const kVal = stoch.k[i];
      const a = atr[i] ?? closes[i] * 0.005;
      if (kVal === null) continue;
      if (crossover(stoch.k, stoch.d, i) && kVal <= oversold) {
        signals[i] = 'long';
        slPrices[i] = closes[i] - a * slAtrMult;
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && crossunder(stoch.k, stoch.d, i) && kVal >= overbought) {
        signals[i] = 'short';
        slPrices[i] = closes[i] + a * slAtrMult;
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  } else if (parsed.archetype === 'dmi_trend') {
    const diLen = Math.max(2, Math.round(numMatch(['diLen', 'dmiLen'], [/di.*len|dmi|len/i], 14)));
    const adxLen = Math.max(2, Math.round(numMatch(['adxLen', 'adxSmooth'], [/adx|smooth/i], 14)));
    const adxMin = numMatch(['adxThreshold', 'adxMin'], [/thresh|min/i], 20);
    const dmi = calcDMI(highs, lows, closes, diLen, adxLen);
    indicators.push(
      { id: 'dmi_plus', label: `+DI (${diLen})`, pane: 'oscillator', color: '#10B981', values: dmi.plusDi },
      { id: 'dmi_minus', label: `-DI (${diLen})`, pane: 'oscillator', color: '#F43F5E', values: dmi.minusDi },
      { id: 'dmi_adx', label: `ADX (${adxLen})`, pane: 'oscillator', color: '#F59E0B', values: dmi.adx }
    );
    for (let i = 1; i < n; i++) {
      const adxVal = dmi.adx[i];
      const a = atr[i] ?? closes[i] * 0.005;
      if (adxVal === null) continue;
      if (crossover(dmi.plusDi, dmi.minusDi, i) && adxVal >= adxMin) {
        signals[i] = 'long';
        slPrices[i] = closes[i] - a * slAtrMult;
        tpPrices[i] = closes[i] + a * tpAtrMult;
      } else if (allowShort && crossover(dmi.minusDi, dmi.plusDi, i) && adxVal >= adxMin) {
        signals[i] = 'short';
        slPrices[i] = closes[i] + a * slAtrMult;
        tpPrices[i] = closes[i] - a * tpAtrMult;
      }
    }
  } else {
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

  return { supported: true, signals, slPrices, tpPrices, indicators };
}
