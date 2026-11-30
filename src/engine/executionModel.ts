import {
  Bar,
  DatasetInfo,
  GridExposureMetrics,
  InstrumentSpec,
} from '../types/quant';

export function resolveInstrumentSpec(dataset: DatasetInfo): InstrumentSpec {
  if (dataset.instrumentSpec) return dataset.instrumentSpec;
  return {
    contractSize: dataset.contractSize,
    tickSize: dataset.pipSize / 10,
    tickValue: dataset.contractSize * (dataset.pipSize / 10),
    pipSize: dataset.pipSize,
    marginLeverage: 100,
    stopOutLevelPct: 50,
    swapLongPerLot: -4.0,
    swapShortPerLot: 0.5,
    accountCurrency: 'USD',
  };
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
  const notional = lots * spec.contractSize * (symbol.endsWith('USD') ? price : 1);
  return Math.max(0, notional / Math.max(1, spec.marginLeverage));
}

/**
 * Computes overnight swap / rollover financing cost across UTC day boundaries.
 * Applies triple swap on Wednesday (UTC day === 3) for spot FX/Metals.
 */
export function computeOvernightSwapUsd(
  entryTimeMs: number,
  exitTimeMs: number,
  direction: 'long' | 'short',
  lots: number,
  spec: InstrumentSpec,
  is24x7Crypto = false
): number {
  if (exitTimeMs <= entryTimeMs || lots <= 0) return 0;
  const dayMs = 86_400_000;
  const startDay = Math.floor(entryTimeMs / dayMs);
  const endDay = Math.floor(exitTimeMs / dayMs);
  if (endDay <= startDay) return 0;

  const dailyRate = direction === 'long' ? spec.swapLongPerLot : spec.swapShortPerLot;
  let totalSwap = 0;

  for (let d = startDay + 1; d <= endDay; d++) {
    const dt = new Date(d * dayMs);
    const weekday = dt.getUTCDay();
    const mult = !is24x7Crypto && weekday === 3 ? 3 : 1;
    totalSwap += dailyRate * lots * mult;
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
  spec: InstrumentSpec
): GridExposureMetrics {
  const maxMarginUtilizationPct =
    initialCapital > 0 ? Number(((maxMarginUsedUsd / initialCapital) * 100).toFixed(2)) : 0;
  const pipValTotal = Math.max(0.01, maxOpenLots * spec.contractSize * spec.pipSize);
  const stopOutReserve = initialCapital * (1 - spec.stopOutLevelPct / 100);
  const adverseMoveToStopOutPips =
    maxOpenLots > 0 ? Number((stopOutReserve / pipValTotal).toFixed(1)) : null;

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
