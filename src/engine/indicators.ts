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
