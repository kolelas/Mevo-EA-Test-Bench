import { decompress as lzmaDecompress } from 'lzma1';
import { unzipSync } from 'fflate';
import { validateAndNormalizeTicks, TickValidationSummary } from './marketData';
import type { InstrumentSpec, TickRecord } from '../types/quant';

export interface ArchiveInstrumentPreset {
  symbol: string;
  dukascopySymbol?: string;
  binanceSymbol?: string;
  assetClass: 'Forex' | 'Commodities' | 'Crypto' | 'Indices';
  description: string;
  pointValue: number;
  pipSize: number;
  contractSize: number;
  nominalSpreadPips: number;
  instrumentSpec: InstrumentSpec;
}

export const ARCHIVE_INSTRUMENT_PRESETS: Record<string, ArchiveInstrumentPreset> = {
  EURUSD: {
    symbol: 'EURUSD',
    dukascopySymbol: 'EURUSD',
    assetClass: 'Forex',
    description: 'Euro / US Dollar Spot (Dukascopy Historical Tick Feed)',
    pointValue: 100_000,
    pipSize: 0.0001,
    contractSize: 100_000,
    nominalSpreadPips: 0.4,
    instrumentSpec: {
      contractSize: 100_000,
      tickSize: 0.00001,
      tickValue: 1,
      pipSize: 0.0001,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: -6.5,
      swapShortPerLot: 1.8,
      accountCurrency: 'USD',
      baseCurrency: 'EUR',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  },
  GBPUSD: {
    symbol: 'GBPUSD',
    dukascopySymbol: 'GBPUSD',
    assetClass: 'Forex',
    description: 'British Pound / US Dollar Spot (Dukascopy Historical Tick Feed)',
    pointValue: 100_000,
    pipSize: 0.0001,
    contractSize: 100_000,
    nominalSpreadPips: 0.6,
    instrumentSpec: {
      contractSize: 100_000,
      tickSize: 0.00001,
      tickValue: 1,
      pipSize: 0.0001,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: -5.2,
      swapShortPerLot: 1.1,
      accountCurrency: 'USD',
      baseCurrency: 'GBP',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  },
  USDJPY: {
    symbol: 'USDJPY',
    dukascopySymbol: 'USDJPY',
    assetClass: 'Forex',
    description: 'US Dollar / Japanese Yen (Dukascopy Historical Tick Feed)',
    pointValue: 1_000,
    pipSize: 0.01,
    contractSize: 100_000,
    nominalSpreadPips: 0.5,
    instrumentSpec: {
      contractSize: 100_000,
      tickSize: 0.001,
      tickValue: 1,
      pipSize: 0.01,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: 4.5,
      swapShortPerLot: -9.8,
      accountCurrency: 'USD',
      baseCurrency: 'USD',
      quoteCurrency: 'JPY',
      tripleSwapDay: 3,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  },
  XAUUSD: {
    symbol: 'XAUUSD',
    dukascopySymbol: 'XAUUSD',
    assetClass: 'Commodities',
    description: 'Gold Spot vs US Dollar (Dukascopy Historical Tick Feed)',
    pointValue: 1_000,
    pipSize: 0.01,
    contractSize: 100,
    nominalSpreadPips: 2.2,
    instrumentSpec: {
      contractSize: 100,
      tickSize: 0.01,
      tickValue: 1,
      pipSize: 0.01,
      marginLeverage: 50,
      stopOutLevelPct: 50,
      swapLongPerLot: -12.4,
      swapShortPerLot: 3.1,
      accountCurrency: 'USD',
      baseCurrency: 'XAU',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  },
  BTCUSDT: {
    symbol: 'BTCUSDT',
    dukascopySymbol: 'BTCUSD',
    binanceSymbol: 'BTCUSDT',
    assetClass: 'Crypto',
    description: 'Bitcoin / Tether Spot (Binance Vision aggTrades Archive)',
    pointValue: 10,
    pipSize: 1,
    contractSize: 1,
    nominalSpreadPips: 1.5,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.1,
      tickValue: 0.1,
      pipSize: 1,
      marginLeverage: 10,
      stopOutLevelPct: 50,
      swapLongPerLot: 0,
      swapShortPerLot: 0,
      accountCurrency: 'USD',
      baseCurrency: 'BTC',
      quoteCurrency: 'USDT',
      tripleSwapDay: null,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  ETHUSDT: {
    symbol: 'ETHUSDT',
    dukascopySymbol: 'ETHUSD',
    binanceSymbol: 'ETHUSDT',
    assetClass: 'Crypto',
    description: 'Ethereum / Tether Spot (Binance Vision aggTrades Archive)',
    pointValue: 100,
    pipSize: 0.01,
    contractSize: 1,
    nominalSpreadPips: 1.5,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.01,
      tickValue: 0.01,
      pipSize: 0.01,
      marginLeverage: 10,
      stopOutLevelPct: 50,
      swapLongPerLot: 0,
      swapShortPerLot: 0,
      accountCurrency: 'USD',
      baseCurrency: 'ETH',
      quoteCurrency: 'USDT',
      tripleSwapDay: null,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  NAS100: {
    symbol: 'NAS100',
    dukascopySymbol: 'USATECHIDXUSD',
    assetClass: 'Indices',
    description: 'US Tech 100 Index CFD (Dukascopy Historical Tick Feed)',
    pointValue: 1_000,
    pipSize: 1,
    contractSize: 1,
    nominalSpreadPips: 1.2,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.1,
      tickValue: 0.1,
      pipSize: 1,
      marginLeverage: 20,
      stopOutLevelPct: 50,
      swapLongPerLot: -3.2,
      swapShortPerLot: 0.4,
      accountCurrency: 'USD',
      baseCurrency: 'NAS100',
      quoteCurrency: 'USD',
      tripleSwapDay: 5,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  },
};

export function resolveArchiveInstrumentPreset(symbol: string): ArchiveInstrumentPreset {
  const upper = symbol.trim().toUpperCase();
  const known = ARCHIVE_INSTRUMENT_PRESETS[upper];
  if (known) return known;
  const isJpy = upper.includes('JPY');
  const isCrypto = upper.endsWith('USDT') || upper.endsWith('USD');
  const pipSize = isJpy ? 0.01 : upper.includes('XAU') ? 0.01 : 0.0001;
  return {
    symbol: upper,
    dukascopySymbol: upper,
    binanceSymbol: upper.endsWith('USDT') ? upper : undefined,
    assetClass: upper.endsWith('USDT') ? 'Crypto' : 'Forex',
    description: `${upper} Historical Archive`,
    pointValue: isJpy ? 1_000 : upper.includes('XAU') ? 1_000 : 100_000,
    pipSize,
    contractSize: isCrypto && upper.endsWith('USDT') ? 1 : 100_000,
    nominalSpreadPips: 1.0,
    instrumentSpec: {
      contractSize: isCrypto && upper.endsWith('USDT') ? 1 : 100_000,
      tickSize: pipSize / 10,
      tickValue: 1,
      pipSize,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: 0,
      swapShortPerLot: 0,
      accountCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 22,
      swapType: 'usd_per_lot',
    },
  };
}

/**
 * Decodes an uncompressed 20-byte big-endian Dukascopy binary tick stream into raw TickRecords.
 * Layout per 20-byte record:
 *   0..3  : uint32BE ms offset from hour start
 *   4..7  : int32BE  raw ask price (divided by pointValue)
 *   8..11 : int32BE  raw bid price (divided by pointValue)
 *  12..15 : float32BE ask volume
 *  16..19 : float32BE bid volume
 */
export function decodeDukascopyRawBytes(params: {
  symbol: string;
  hourStartUtcMs: number;
  pointValue: number;
  bytes: Uint8Array;
  sourceLabel?: string;
}): TickRecord[] {
  const {
    symbol,
    hourStartUtcMs,
    pointValue,
    bytes,
    sourceLabel = 'Dukascopy Historical Tick Archive (UTC)',
  } = params;

  const RECORD_SIZE = 20;
  const count = Math.floor(bytes.byteLength / RECORD_SIZE);
  if (count === 0) return [];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ticks: TickRecord[] = [];
  const cleanSymbol = symbol.trim().toUpperCase();

  for (let i = 0; i < count; i++) {
    const offset = i * RECORD_SIZE;
    const msOffset = view.getUint32(offset, false);
    const rawAsk = view.getInt32(offset + 4, false);
    const rawBid = view.getInt32(offset + 8, false);
    const askVol = view.getFloat32(offset + 12, false);
    const bidVol = view.getFloat32(offset + 16, false);

    const timestampUtc = hourStartUtcMs + msOffset;
    const ask = Number((rawAsk / pointValue).toFixed(6));
    const bid = Number((rawBid / pointValue).toFixed(6));
    const volSum =
      (Number.isFinite(askVol) ? askVol : 0) + (Number.isFinite(bidVol) ? bidVol : 0);

    if (bid > 0 && ask >= bid && Number.isFinite(timestampUtc)) {
      ticks.push({
        timestampUtc,
        symbol: cleanSymbol,
        bid,
        ask,
        volume: Number((volSum > 0 ? volSum : 1).toFixed(4)),
        flags: 'BID_ASK',
        quoteProvenance: 'authentic_bid_ask',
        source: sourceLabel,
        qualityStatus: 'valid',
      });
    }
  }

  return ticks;
}

/**
 * Decompresses and parses a Dukascopy `.bi5` (LZMA Alone) buffer into validated TickRecords.
 */
export function decodeDukascopyBi5(params: {
  symbol: string;
  hourStartUtcMs: number;
  pointValue: number;
  bi5Buffer: Uint8Array;
  sourceLabel?: string;
}): TickValidationSummary {
  const { bi5Buffer, symbol, hourStartUtcMs, pointValue, sourceLabel } = params;
  const resolvedSource = sourceLabel || 'Dukascopy Historical Tick Archive (UTC)';
  if (!bi5Buffer || bi5Buffer.byteLength === 0) {
    return validateAndNormalizeTicks([], 15 * 60_000, {
      datasetSource: resolvedSource,
      quoteProvenance: 'authentic_bid_ask',
    });
  }

  const decompressed = lzmaDecompress(bi5Buffer, { maxOutputLength: 32 * 1024 * 1024 });
  const rawTicks = decodeDukascopyRawBytes({
    symbol,
    hourStartUtcMs,
    pointValue,
    bytes: decompressed,
    sourceLabel: resolvedSource,
  });

  return validateAndNormalizeTicks(rawTicks, 15 * 60_000, {
    datasetSource: resolvedSource,
    quoteProvenance: 'authentic_bid_ask',
  });
}

/**
 * Normalizes Binance Vision timestamp (13-digit ms prior to 2025, 16-digit µs since Jan 2025 Spot).
 */
export function normalizeBinanceTimestampMs(rawTs: number): number {
  if (!Number.isFinite(rawTs) || rawTs <= 0) return NaN;
  // Microsecond epochs are ~1.7e15 (16 digits), millisecond epochs are ~1.7e12 (13 digits)
  if (rawTs >= 1e14) {
    return Math.floor(rawTs / 1000);
  }
  return Math.floor(rawTs);
}

/**
 * Parses Binance Vision `aggTrades` CSV content into normalized TickRecords.
 * Columns: agg_trade_id, price, quantity, first_trade_id, last_trade_id, transact_time, is_buyer_maker[, is_best_match]
 * Because aggTrades represent executed trades (not L1 quotes), Bid/Ask are bracketed symmetrically
 * around the trade price using half nominal spread (disclosed in source label).
 */
export function parseBinanceVisionAggTradesCsv(params: {
  symbol: string;
  csvText: string;
  nominalSpreadPips: number;
  pipSize: number;
  sourceLabel?: string;
  maxTicksPerRun?: number;
}): TickValidationSummary {
  const {
    symbol,
    csvText,
    nominalSpreadPips,
    pipSize,
    sourceLabel = 'Binance Vision Public aggTrades Archive (Trade-Derived L1 Spread)',
    maxTicksPerRun = 200_000,
  } = params;

  const halfSpread = Math.max(0, nominalSpreadPips * pipSize * 0.5);
  const lines = csvText.split(/\r?\n/);
  const cleanSymbol = symbol.trim().toUpperCase();
  const parsed: TickRecord[] = [];
  let headerSkipped = false;

  // For ultra-dense high-frequency crypto days (>200k trades/day), sample uniformly if needed
  // to keep memory bounded while preserving chronological open/close/volatility structure.
  const nonEmptyCount = lines.reduce((acc, l) => (l.trim() ? acc + 1 : acc), 0);
  const stride = nonEmptyCount > maxTicksPerRun ? Math.ceil(nonEmptyCount / maxTicksPerRun) : 1;

  let rowCounter = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    const cols = trimmed.split(',');
    if (cols.length < 6) continue;

    // Detect optional CSV header
    const firstColNum = Number(cols[0]);
    if (i === 0 && !Number.isFinite(firstColNum)) {
      headerSkipped = true;
      continue;
    }

    rowCounter += 1;
    if (stride > 1 && rowCounter % stride !== 1 && i !== lines.length - 1) {
      continue;
    }

    const price = Number(cols[1]);
    const qty = Number(cols[2]);
    const tsMs = normalizeBinanceTimestampMs(Number(cols[5]));

    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(tsMs)) {
      continue;
    }

    const bid = Number((price - halfSpread).toFixed(6));
    const ask = Number((price + halfSpread).toFixed(6));

    if (bid > 0 && ask >= bid) {
      parsed.push({
        timestampUtc: tsMs,
        symbol: cleanSymbol,
        bid,
        ask,
        last: price,
        volume: Number.isFinite(qty) && qty > 0 ? qty : 1,
        flags: 'TRADE',
        quoteProvenance: 'executed_trade_estimated_spread',
        source: sourceLabel,
        qualityStatus: 'valid',
      });
    }
  }

  const summary = validateAndNormalizeTicks(parsed, 15 * 60_000, {
    headerSkipped,
    datasetSource: sourceLabel,
    quoteProvenance: 'executed_trade_estimated_spread',
  });
  summary.validationWarnings = [
    `Executed-trade feed (${cleanSymbol}): Bid/Ask quotes are bracketed estimates (+/- ${(
      nominalSpreadPips *
      pipSize *
      0.5
    ).toFixed(6)}) around executed trade prices, not authentic L1 broker quotes.`,
    ...summary.validationWarnings,
  ];
  return summary;
}

/**
 * Extracts and parses a Binance Vision `.zip` archive containing a single `aggTrades` CSV file.
 */
export function decodeBinanceVisionZip(params: {
  symbol: string;
  zipBuffer: Uint8Array;
  nominalSpreadPips: number;
  pipSize: number;
  sourceLabel?: string;
}): TickValidationSummary {
  const { zipBuffer, symbol, nominalSpreadPips, pipSize, sourceLabel } = params;
  const files = unzipSync(zipBuffer);
  const csvEntryName = Object.keys(files).find((name) => name.toLowerCase().endsWith('.csv')) || Object.keys(files)[0];
  if (!csvEntryName) {
    return validateAndNormalizeTicks([], 15 * 60_000, {
      datasetSource: sourceLabel || 'Binance Vision Public aggTrades Archive',
      quoteProvenance: 'executed_trade_estimated_spread',
    });
  }
  const csvText = new TextDecoder('utf-8').decode(files[csvEntryName]);
  return parseBinanceVisionAggTradesCsv({
    symbol,
    csvText,
    nominalSpreadPips,
    pipSize,
    sourceLabel,
  });
}

export function buildDukascopyHourUrl(dukascopySymbol: string, date: Date): string {
  const year = date.getUTCFullYear();
  const monthZeroIndexed = String(date.getUTCMonth()).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');
  return `https://datafeed.dukascopy.com/datafeed/${encodeURIComponent(
    dukascopySymbol
  )}/${year}/${monthZeroIndexed}/${day}/${hour}h_ticks.bi5`;
}

export function buildBinanceVisionDailyAggTradesUrl(binanceSymbol: string, dateStr: string): string {
  // dateStr: YYYY-MM-DD
  const cleanSym = encodeURIComponent(binanceSymbol.toUpperCase());
  return `https://data.binance.vision/data/spot/daily/aggTrades/${cleanSym}/${cleanSym}-aggTrades-${dateStr}.zip`;
}

export function buildBinanceVisionMonthlyAggTradesUrl(binanceSymbol: string, monthStr: string): string {
  // monthStr: YYYY-MM
  const cleanSym = encodeURIComponent(binanceSymbol.toUpperCase());
  return `https://data.binance.vision/data/spot/monthly/aggTrades/${cleanSym}/${cleanSym}-aggTrades-${monthStr}.zip`;
}
