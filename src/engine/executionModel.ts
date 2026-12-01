import {
  Bar,
  DatasetInfo,
  GridExposureMetrics,
  InstrumentSpec,
} from '../types/quant';

export function resolveInstrumentSpec(dataset: DatasetInfo): InstrumentSpec {
  if (dataset.instrumentSpec) return dataset.instrumentSpec;
  const upper = dataset.symbol.toUpperCase();
  const isCrypto = dataset.assetClass === 'Crypto';
  let baseCurrency = upper.slice(0, 3);
  let quoteCurrency = 'USD';
  if (/^[A-Z]{6}$/.test(upper)) {
    baseCurrency = upper.slice(0, 3);
    quoteCurrency = upper.slice(3, 6);
  } else if (upper.endsWith('USDT') || upper.endsWith('USDC')) {
    baseCurrency = upper.slice(0, upper.length - 4);
    quoteCurrency = 'USD';
  }
  const rawTickSize = dataset.pipSize / 10;
  const rawTickValue =
    baseCurrency === 'USD' && dataset.basePrice > 0
      ? (dataset.contractSize * rawTickSize) / dataset.basePrice
      : dataset.contractSize * rawTickSize;
  return {
    contractSize: dataset.contractSize,
    tickSize: rawTickSize,
    tickValue: Number(rawTickValue.toFixed(6)),
    pipSize: dataset.pipSize,
    marginLeverage: isCrypto ? 10 : 100,
    stopOutLevelPct: 50,
    swapLongPerLot: -4.0,
    swapShortPerLot: 0.5,
    accountCurrency: 'USD',
    baseCurrency,
    quoteCurrency,
    tripleSwapDay: isCrypto ? null : 3,
    rolloverHourUtc: 0,
    swapType: 'usd_per_lot',
  };
}

function resolvePairCurrencies(
  symbol: string,
  spec: InstrumentSpec
): { base: string; quote: string; acct: string } {
  const upper = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const acct = (spec.accountCurrency || 'USD').toUpperCase();
  if (spec.baseCurrency && spec.quoteCurrency) {
    return {
      base: spec.baseCurrency.toUpperCase(),
      quote: spec.quoteCurrency.toUpperCase(),
      acct,
    };
  }
  if (/^[A-Z]{6}$/.test(upper)) {
    return { base: upper.slice(0, 3), quote: upper.slice(3, 6), acct };
  }
  if (upper.endsWith('USDT') || upper.endsWith('USDC') || upper.endsWith('BUSD')) {
    return { base: upper.slice(0, upper.length - 4), quote: 'USD', acct };
  }
  if (upper.endsWith('USD')) {
    return { base: upper.slice(0, upper.length - 3), quote: 'USD', acct };
  }
  return { base: upper, quote: acct, acct };
}

/**
 * Converts a raw price difference (quote currency per unit) into account currency (USD).
 * Handles:
 * - USD-quoted pairs (EURUSD, XAUUSD, BTCUSDT): priceDiff * contractSize * lots
 * - USD-base pairs (USDJPY, USDCAD, USDCHF): (priceDiff * contractSize * lots) / currentPrice
 * - Cross pairs (GBPJPY, EURGBP): uses spec.conversionRateToAccountUsd when supplied, else calibrated tickValue ratio
 */
export function computePriceDeltaToUsd(
  priceDiff: number,
  lots: number,
  currentPrice: number,
  spec: InstrumentSpec,
  symbol: string
): number {
  if (!Number.isFinite(priceDiff) || !Number.isFinite(lots) || lots <= 0) return 0;
  const { base, quote, acct } = resolvePairCurrencies(symbol, spec);
  const quoteNorm = quote === 'USDT' || quote === 'USDC' ? 'USD' : quote;

  if (quoteNorm === acct) {
    return priceDiff * spec.contractSize * lots;
  }
  if (base === acct) {
    const refPrice = currentPrice > 1e-9 ? currentPrice : 1;
    return (priceDiff * spec.contractSize * lots) / refPrice;
  }
  if (
    typeof spec.conversionRateToAccountUsd === 'number' &&
    Number.isFinite(spec.conversionRateToAccountUsd) &&
    spec.conversionRateToAccountUsd > 0
  ) {
    return priceDiff * spec.contractSize * lots * spec.conversionRateToAccountUsd;
  }
  if (spec.tickSize > 0 && spec.tickValue > 0) {
    return (priceDiff / spec.tickSize) * spec.tickValue * lots;
  }
  return priceDiff * spec.contractSize * lots;
}

/**
 * Calculates required margin in account currency (USD) for an open position.
 */
export function computeRequiredMarginUsd(
  lots: number,
  price: number,
  spec: InstrumentSpec,
  symbol: string
): number {
  if (lots <= 0) return 0;
  const { base, quote, acct } = resolvePairCurrencies(symbol, spec);
  const quoteNorm = quote === 'USDT' || quote === 'USDC' ? 'USD' : quote;

  let notionalUsd: number;
  if (base === acct) {
    // e.g. USDJPY: 1 lot = $100,000 base notional
    notionalUsd = lots * spec.contractSize;
  } else if (quoteNorm === acct) {
    // e.g. EURUSD, XAUUSD, BTCUSDT: base quantity * price in USD
    notionalUsd = lots * spec.contractSize * Math.max(0, price);
  } else if (
    typeof spec.conversionRateToAccountUsd === 'number' &&
    Number.isFinite(spec.conversionRateToAccountUsd) &&
    spec.conversionRateToAccountUsd > 0
  ) {
    // e.g. GBPJPY: notional in quote (price * contractSize * lots) converted to USD
    notionalUsd = lots * spec.contractSize * Math.max(0, price) * spec.conversionRateToAccountUsd;
  } else {
    notionalUsd = lots * spec.contractSize;
  }

  return Math.max(0, notionalUsd / Math.max(1, spec.marginLeverage));
}

/**
 * Computes overnight swap / rollover financing cost across rollover boundaries.
 * Respects instrumentSpec.rolloverHourUtc (default 0 UTC), instrumentSpec.tripleSwapDay
 * (default Wednesday=3 for non-24x7 assets, null for crypto), and instrumentSpec.swapType.
 */
export function computeOvernightSwapUsd(
  entryTimeMs: number,
  exitTimeMs: number,
  direction: 'long' | 'short',
  lots: number,
  spec: InstrumentSpec,
  is24x7Crypto = false,
  referencePrice = 1,
  symbol = ''
): number {
  if (exitTimeMs <= entryTimeMs || lots <= 0) return 0;
  const dayMs = 86_400_000;
  const rolloverHour = Math.max(0, Math.min(23, Math.floor(spec.rolloverHourUtc ?? 0)));
  const offsetMs = rolloverHour * 3_600_000;

  const startDay = Math.floor((entryTimeMs - offsetMs) / dayMs);
  const endDay = Math.floor((exitTimeMs - offsetMs) / dayMs);
  if (endDay <= startDay) return 0;

  const rawRate = direction === 'long' ? spec.swapLongPerLot : spec.swapShortPerLot;
  let dailyUsdPerLot = rawRate;
  if (spec.swapType === 'points') {
    const pointSize = spec.tickSize > 0 ? spec.tickSize : spec.pipSize / 10;
    const pointValuePerLot =
      spec.tickSize > 0 && spec.tickValue > 0
        ? spec.tickValue
        : computePriceDeltaToUsd(pointSize, 1, referencePrice, spec, symbol);
    dailyUsdPerLot = rawRate * pointValuePerLot;
  } else if (spec.swapType === 'percentage') {
    // Annual % financing divided by 360 days applied to currency-converted 1-lot USD notional
    const notionalPerLot =
      computeRequiredMarginUsd(1, referencePrice, spec, symbol) *
      Math.max(1, spec.marginLeverage);
    dailyUsdPerLot = (rawRate / 100 / 360) * notionalPerLot;
  }

  const tripleDay =
    is24x7Crypto
      ? null
      : spec.tripleSwapDay === undefined
        ? 3
        : spec.tripleSwapDay;

  let totalSwap = 0;
  for (let d = startDay + 1; d <= endDay; d++) {
    const dt = new Date(d * dayMs + offsetMs);
    const weekday = dt.getUTCDay();
    const mult = tripleDay !== null && weekday === tripleDay ? 3 : 1;
    totalSwap += dailyUsdPerLot * lots * mult;
  }
  // Convention: positive swapCost in TradeRecord represents net cost (negative swap credit reduces cost)
  return Number((-totalSwap).toFixed(2));
}

/**
 * Models discontinuous price gaps on Stop-Loss and Take-Profit execution:
 * If a bar opens beyond the stop or target price, fill occurs at bar.open
 * rather than the idealized trigger price (realistic adverse/positive gap fill).
 */
export function evaluateBarGapOrTriggerExit(
  direction: 'long' | 'short',
  bar: Pick<Bar, 'open' | 'high' | 'low'>,
  sl: number | null,
  tp: number | null
): { reason: 'stop_loss' | 'take_profit'; exitPrice: number } | null {
  if (direction === 'long') {
    if (sl !== null && bar.open <= sl) {
      return { reason: 'stop_loss', exitPrice: bar.open };
    }
    if (tp !== null && bar.open >= tp) {
      return { reason: 'take_profit', exitPrice: bar.open };
    }
    if (sl !== null && bar.low <= sl) {
      return { reason: 'stop_loss', exitPrice: sl };
    }
    if (tp !== null && bar.high >= tp) {
      return { reason: 'take_profit', exitPrice: tp };
    }
  } else {
    if (sl !== null && bar.open >= sl) {
      return { reason: 'stop_loss', exitPrice: bar.open };
    }
    if (tp !== null && bar.open <= tp) {
      return { reason: 'take_profit', exitPrice: bar.open };
    }
    if (sl !== null && bar.high >= sl) {
      return { reason: 'stop_loss', exitPrice: sl };
    }
    if (tp !== null && bar.low <= tp) {
      return { reason: 'take_profit', exitPrice: tp };
    }
  }
  return null;
}

export function summarizeGridExposure(
  isGridOrMartingale: boolean,
  maxBasketLayers: number,
  maxOpenLots: number,
  maxMarginUsedUsd: number,
  initialCapital: number,
  stopOutEvents: number,
  spec: InstrumentSpec,
  referencePrice = 1,
  symbol = 'EURUSD'
): GridExposureMetrics {
  const maxMarginUtilizationPct =
    initialCapital > 0 ? Number(((maxMarginUsedUsd / initialCapital) * 100).toFixed(2)) : 0;
  const onePipUsdTotal = Math.max(
    0.01,
    computePriceDeltaToUsd(spec.pipSize, Math.max(0.01, maxOpenLots), referencePrice, spec, symbol)
  );
  const stopOutEquityThreshold =
    maxMarginUsedUsd > 0
      ? (spec.stopOutLevelPct / 100) * maxMarginUsedUsd
      : initialCapital * (spec.stopOutLevelPct / 100);
  const stopOutReserve = Math.max(0, initialCapital - stopOutEquityThreshold);
  const adverseMoveToStopOutPips =
    maxOpenLots > 0 ? Number((stopOutReserve / onePipUsdTotal).toFixed(1)) : null;

  return {
    isGridOrMartingale,
    maxBasketLayers,
    maxOpenLots: Number(maxOpenLots.toFixed(2)),
    maxMarginUsedUsd: Number(maxMarginUsedUsd.toFixed(2)),
    maxMarginUtilizationPct,
    stopOutEvents,
    adverseMoveToStopOutPips,
    safetyWarning: isGridOrMartingale
      ? 'Grid/Martingale survival on a historical sample does not guarantee safety under extreme unidirectional moves or liquidity gaps.'
      : 'Single-position exposure tracked against instrument margin and stop-out threshold.',
  };
}
