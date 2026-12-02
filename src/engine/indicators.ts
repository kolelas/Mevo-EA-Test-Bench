export function calcSMA(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  const p = Math.floor(period);
  if (!Number.isFinite(period) || p <= 0 || values.length < p) return out;
  let sum = 0;
  let invalidInWindow = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v)) {
      sum += v;
    } else {
      invalidInWindow++;
    }
    if (i >= p) {
      const old = values[i - p];
      if (Number.isFinite(old)) {
        sum -= old;
      } else {
        invalidInWindow--;
      }
    }
    if (i >= p - 1 && invalidInWindow === 0) {
      out[i] = sum / p;
    }
  }
  return out;
}

export function calcEMA(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  const p = Math.floor(period);
  if (!Number.isFinite(period) || p <= 0 || values.length < p) return out;
  const k = 2 / (p + 1);
  let prev: number | null = null;
  let runSum = 0;
  let runCount = 0;

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      prev = null;
      runSum = 0;
      runCount = 0;
      continue;
    }
    if (prev === null) {
      runSum += v;
      runCount++;
      if (runCount === p) {
        prev = runSum / p;
        out[i] = prev;
      }
    } else {
      prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

export function calcRSI(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  const p = Math.floor(period);
  if (!Number.isFinite(period) || p <= 0 || values.length <= p) return out;

  let avgGain = 0;
  let avgLoss = 0;
  let seeded = false;
  let seedCount = 0;
  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i < values.length; i++) {
    const cur = values[i];
    const prev = values[i - 1];
    if (!Number.isFinite(cur) || !Number.isFinite(prev)) {
      seeded = false;
      seedCount = 0;
      gainSum = 0;
      lossSum = 0;
      continue;
    }
    const diff = cur - prev;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    if (!seeded) {
      gainSum += gain;
      lossSum += loss;
      seedCount++;
      if (seedCount === p) {
        avgGain = gainSum / p;
        avgLoss = lossSum / p;
        seeded = true;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
    } else {
      avgGain = (avgGain * (p - 1) + gain) / p;
      avgLoss = (avgLoss * (p - 1) + loss) / p;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

export function calcATR(
  highs: number[],
  lows: number[],
  closes: number[],
  period = 14
): (number | null)[] {
  const len = Math.min(highs.length, lows.length, closes.length);
  const out: (number | null)[] = new Array(closes.length).fill(null);
  const p = Math.floor(period);
  if (!Number.isFinite(period) || p <= 0 || len <= p) return out;

  const tr: number[] = new Array(len).fill(NaN);
  if (Number.isFinite(highs[0]) && Number.isFinite(lows[0])) {
    tr[0] = Math.max(0, highs[0] - lows[0]);
  }
  for (let i = 1; i < len; i++) {
    if (
      !Number.isFinite(highs[i]) ||
      !Number.isFinite(lows[i]) ||
      !Number.isFinite(closes[i - 1])
    ) {
      continue;
    }
    const hl = highs[i] - lows[i];
    const hc = Math.abs(highs[i] - closes[i - 1]);
    const lc = Math.abs(lows[i] - closes[i - 1]);
    tr[i] = Math.max(hl, hc, lc);
  }

  let atr = 0;
  let seeded = false;
  let seedCount = 0;
  let trSum = 0;

  for (let i = 1; i < len; i++) {
    const val = tr[i];
    if (!Number.isFinite(val)) {
      seeded = false;
      seedCount = 0;
      trSum = 0;
      continue;
    }
    if (!seeded) {
      trSum += val;
      seedCount++;
      if (seedCount === p) {
        atr = trSum / p;
        seeded = true;
        out[i] = atr;
      }
    } else {
      atr = (atr * (p - 1) + val) / p;
      out[i] = atr;
    }
  }
  return out;
}

export function calcBollingerBands(
  values: number[],
  period = 20,
  mult = 2
): {
  middle: (number | null)[];
  upper: (number | null)[];
  lower: (number | null)[];
} {
  const p = Math.floor(period);
  const middle = calcSMA(values, p);
  const upper: (number | null)[] = new Array(values.length).fill(null);
  const lower: (number | null)[] = new Array(values.length).fill(null);
  if (!Number.isFinite(mult) || p <= 0) return { middle, upper, lower };

  for (let i = p - 1; i < values.length; i++) {
    const mean = middle[i];
    if (mean === null) continue;
    let sqSum = 0;
    let valid = true;
    for (let j = i - p + 1; j <= i; j++) {
      if (!Number.isFinite(values[j])) {
        valid = false;
        break;
      }
      const d = values[j] - mean;
      sqSum += d * d;
    }
    if (!valid) continue;
    const std = Math.sqrt(sqSum / p);
    upper[i] = mean + mult * std;
    lower[i] = mean - mult * std;
  }

  return { middle, upper, lower };
}

export function calcMACD(
  values: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9
): {
  macd: (number | null)[];
  signal: (number | null)[];
  histogram: (number | null)[];
} {
  const fast = calcEMA(values, fastPeriod);
  const slow = calcEMA(values, slowPeriod);
  const macd: (number | null)[] = values.map((_, i) =>
    fast[i] !== null && slow[i] !== null ? fast[i]! - slow[i]! : null
  );

  const validMacd: number[] = [];
  const validIndices: number[] = [];
  for (let i = 0; i < macd.length; i++) {
    if (macd[i] !== null) {
      validMacd.push(macd[i]!);
      validIndices.push(i);
    }
  }

  const rawSignal = calcEMA(validMacd, signalPeriod);
  const signal: (number | null)[] = new Array(values.length).fill(null);
  const histogram: (number | null)[] = new Array(values.length).fill(null);

  for (let k = 0; k < validIndices.length; k++) {
    const idx = validIndices[k];
    signal[idx] = rawSignal[k];
    if (macd[idx] !== null && rawSignal[k] !== null) {
      histogram[idx] = macd[idx]! - rawSignal[k]!;
    }
  }

  return { macd, signal, histogram };
}

export function crossover(
  a: (number | null)[],
  b: (number | null)[],
  index: number
): boolean {
  if (index <= 0) return false;
  const curA = a[index];
  const curB = b[index];
  const prevA = a[index - 1];
  const prevB = b[index - 1];
  if (curA === null || curB === null || prevA === null || prevB === null) {
    return false;
  }
  return prevA <= prevB && curA > curB;
}

export function crossunder(
  a: (number | null)[],
  b: (number | null)[],
  index: number
): boolean {
  if (index <= 0) return false;
  const curA = a[index];
  const curB = b[index];
  const prevA = a[index - 1];
  const prevB = b[index - 1];
  if (curA === null || curB === null || prevA === null || prevB === null) {
    return false;
  }
  return prevA >= prevB && curA < curB;
}

export function calcStochastic(
  highs: number[],
  lows: number[],
  closes: number[],
  kPeriod = 14,
  dPeriod = 3,
  smoothK = 1
): {
  k: (number | null)[];
  d: (number | null)[];
} {
  const len = Math.min(highs.length, lows.length, closes.length);
  const kp = Math.max(1, Math.floor(kPeriod));
  const dp = Math.max(1, Math.floor(dPeriod));
  const sk = Math.max(1, Math.floor(smoothK));
  const rawK: (number | null)[] = new Array(len).fill(null);

  for (let i = kp - 1; i < len; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    let valid = Number.isFinite(closes[i]);
    for (let j = i - kp + 1; j <= i; j++) {
      if (!Number.isFinite(highs[j]) || !Number.isFinite(lows[j])) {
        valid = false;
        break;
      }
      if (highs[j] > hi) hi = highs[j];
      if (lows[j] < lo) lo = lows[j];
    }
    if (!valid) continue;
    const range = hi - lo;
    rawK[i] = range > 0 ? Math.max(0, Math.min(100, ((closes[i] - lo) / range) * 100)) : 50;
  }

  const smoothSeries = (input: (number | null)[], p: number): (number | null)[] => {
    if (p <= 1) return input.slice();
    const res: (number | null)[] = new Array(input.length).fill(null);
    for (let i = p - 1; i < input.length; i++) {
      let sum = 0;
      let ok = true;
      for (let j = i - p + 1; j <= i; j++) {
        const v = input[j];
        if (v === null) {
          ok = false;
          break;
        }
        sum += v;
      }
      if (ok) res[i] = sum / p;
    }
    return res;
  };

  const k = smoothSeries(rawK, sk);
  const d = smoothSeries(k, dp);
  return { k, d };
}

export function calcSuperTrend(
  highs: number[],
  lows: number[],
  closes: number[],
  period = 10,
  multiplier = 3.0
): {
  supertrend: (number | null)[];
  direction: (1 | -1 | null)[];
} {
  const len = Math.min(highs.length, lows.length, closes.length);
  const supertrend: (number | null)[] = new Array(len).fill(null);
  const direction: (1 | -1 | null)[] = new Array(len).fill(null);
  const atr = calcATR(highs, lows, closes, Math.max(2, Math.floor(period)));
  const mult = Math.max(0.2, Number.isFinite(multiplier) ? multiplier : 3.0);

  let prevUpperBand = NaN;
  let prevLowerBand = NaN;
  let prevDir: 1 | -1 | null = null;

  for (let i = 0; i < len; i++) {
    const a = atr[i];
    if (
      a === null ||
      !Number.isFinite(highs[i]) ||
      !Number.isFinite(lows[i]) ||
      !Number.isFinite(closes[i])
    ) {
      continue;
    }
    const hl2 = (highs[i] + lows[i]) / 2;
    const basicUpper = hl2 + mult * a;
    const basicLower = hl2 - mult * a;
    const prevClose = i > 0 && Number.isFinite(closes[i - 1]) ? closes[i - 1] : closes[i];

    const upperBand =
      Number.isFinite(prevUpperBand) && (basicUpper < prevUpperBand || prevClose > prevUpperBand)
        ? basicUpper
        : Number.isFinite(prevUpperBand)
          ? prevUpperBand
          : basicUpper;

    const lowerBand =
      Number.isFinite(prevLowerBand) && (basicLower > prevLowerBand || prevClose < prevLowerBand)
        ? basicLower
        : Number.isFinite(prevLowerBand)
          ? prevLowerBand
          : basicLower;

    let dir: 1 | -1;
    if (prevDir === null) {
      dir = closes[i] >= upperBand ? 1 : -1;
    } else if (prevDir === -1 && closes[i] > upperBand) {
      dir = 1;
    } else if (prevDir === 1 && closes[i] < lowerBand) {
      dir = -1;
    } else {
      dir = prevDir;
    }

    supertrend[i] = dir === 1 ? lowerBand : upperBand;
    direction[i] = dir;
    prevUpperBand = upperBand;
    prevLowerBand = lowerBand;
    prevDir = dir;
  }

  return { supertrend, direction };
}

export function calcDMI(
  highs: number[],
  lows: number[],
  closes: number[],
  diLength = 14,
  adxSmoothing = 14
): {
  plusDi: (number | null)[];
  minusDi: (number | null)[];
  adx: (number | null)[];
} {
  const len = Math.min(highs.length, lows.length, closes.length);
  const p = Math.max(2, Math.floor(diLength));
  const sp = Math.max(2, Math.floor(adxSmoothing));
  const plusDi: (number | null)[] = new Array(len).fill(null);
  const minusDi: (number | null)[] = new Array(len).fill(null);
  const adx: (number | null)[] = new Array(len).fill(null);

  if (len <= p + sp) return { plusDi, minusDi, adx };

  const tr: number[] = new Array(len).fill(0);
  const dmPlus: number[] = new Array(len).fill(0);
  const dmMinus: number[] = new Array(len).fill(0);

  for (let i = 1; i < len; i++) {
    if (
      !Number.isFinite(highs[i]) ||
      !Number.isFinite(lows[i]) ||
      !Number.isFinite(highs[i - 1]) ||
      !Number.isFinite(lows[i - 1]) ||
      !Number.isFinite(closes[i - 1])
    ) {
      continue;
    }
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    dmPlus[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    dmMinus[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  const dxValues: number[] = [];

  for (let i = 1; i < len; i++) {
    if (i <= p) {
      smoothTr += tr[i];
      smoothPlus += dmPlus[i];
      smoothMinus += dmMinus[i];
      if (i === p && smoothTr > 0) {
        const pDi = (smoothPlus / smoothTr) * 100;
        const mDi = (smoothMinus / smoothTr) * 100;
        plusDi[i] = pDi;
        minusDi[i] = mDi;
        const diSum = pDi + mDi;
        dxValues.push(diSum > 0 ? (Math.abs(pDi - mDi) / diSum) * 100 : 0);
      }
    } else {
      smoothTr = smoothTr - smoothTr / p + tr[i];
      smoothPlus = smoothPlus - smoothPlus / p + dmPlus[i];
      smoothMinus = smoothMinus - smoothMinus / p + dmMinus[i];
      if (smoothTr > 0) {
        const pDi = (smoothPlus / smoothTr) * 100;
        const mDi = (smoothMinus / smoothTr) * 100;
        plusDi[i] = pDi;
        minusDi[i] = mDi;
        const diSum = pDi + mDi;
        const dx = diSum > 0 ? (Math.abs(pDi - mDi) / diSum) * 100 : 0;
        dxValues.push(dx);
        if (dxValues.length === sp) {
          adx[i] = dxValues.reduce((s, v) => s + v, 0) / sp;
        } else if (dxValues.length > sp && adx[i - 1] !== null) {
          adx[i] = ((adx[i - 1] as number) * (sp - 1) + dx) / sp;
        }
      }
    }
  }

  return { plusDi, minusDi, adx };
}
