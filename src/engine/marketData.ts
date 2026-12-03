import {
  Bar,
  DataQualitySummary,
  DataRejectionReasons,
  DatasetInfo,
  MissingPeriodGap,
  TickQualityStatus,
  TickQuoteProvenance,
  TickRecord,
  Timeframe,
} from '../types/quant';

export function inferTickQuoteProvenance(
  flags?: string,
  source?: string,
  explicit?: TickQuoteProvenance
): TickQuoteProvenance {
  if (explicit) return explicit;
  const f = (flags || '').toUpperCase();
  const s = (source || '').toLowerCase();
  if (f === 'SYNTHETIC_BID_ASK' || s.includes('synthetic')) {
    return 'synthetic_simulator';
  }
  if (f === 'OHLC_SYNTH_TICK' || s.includes('ohlc-derived')) {
    return 'ohlc_derived_estimated';
  }
  if (f === 'TRADE' || s.includes('aggtrades') || s.includes('trade-derived')) {
    return 'executed_trade_estimated_spread';
  }
  return 'authentic_bid_ask';
}

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  M1: 60_000,
  M5: 5 * 60_000,
  M15: 15 * 60_000,
  M30: 30 * 60_000,
  H1: 60 * 60_000,
  H4: 4 * 60 * 60_000,
  D1: 24 * 60 * 60_000,
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function computeTicksFingerprint(
  ticks: Pick<TickRecord, 'timestampUtc' | 'symbol' | 'bid' | 'ask' | 'volume'>[]
): string {
  let h1 = 2166136261;
  let h2 = 0x811c9dc5 ^ ticks.length;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    const sample = `${t.symbol}|${t.timestampUtc}|${t.bid}|${t.ask}|${t.volume}`;
    for (let j = 0; j < sample.length; j++) {
      const c = sample.charCodeAt(j);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619);
      h2 ^= c + i;
      h2 = Math.imul(h2, 16777619);
    }
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export interface TickValidationSummary {
  ticks: TickRecord[];
  totalInput: number;
  recordsReceived: number;
  recordsAccepted: number;
  recordsRejected: number;
  recordsNormalized: number;
  headerSkipped: boolean;
  datasetSource: string;
  quoteProvenance: TickQuoteProvenance;
  rejectionReasons: DataRejectionReasons;
  validationWarnings: string[];
  fingerprint: string;
  validatedAtUtc: string;
  validCount: number;
  duplicatesRemoved: number;
  badQuotesRemoved: number;
  gapsDetected: number;
  missingPeriods: MissingPeriodGap[];
  firstTimestampUtc: number | null;
  lastTimestampUtc: number | null;
  spreadMinPrice: number;
  spreadMaxPrice: number;
  spreadAvgPrice: number;
  isIncomplete: boolean;
  qualityScore: number;
}

interface NormalizationHints {
  headerSkipped?: boolean;
  malformedRowsRejected?: number;
  normalizedCount?: number;
  warnings?: string[];
  datasetSource?: string;
  quoteProvenance?: TickQuoteProvenance;
}

export function validateAndNormalizeTicks(
  rawTicks: Omit<TickRecord, 'qualityStatus'>[],
  expectedMaxGapMs = 15 * 60_000,
  hints?: NormalizationHints
): TickValidationSummary {
  const validSortable: { tick: Omit<TickRecord, 'qualityStatus'>; origIdx: number }[] = [];
  let badQuotesRemoved = 0;
  let malformedRow = hints?.malformedRowsRejected ?? 0;
  let invalidTimestamp = 0;
  let invalidQuote = 0;
  let crossedSpread = 0;
  let recordsNormalized = hints?.normalizedCount ?? 0;

  for (let i = 0; i < rawTicks.length; i++) {
    const t = rawTicks[i];
    if (t.flags === 'CSV_MALFORMED_ROW') {
      malformedRow++;
      badQuotesRemoved++;
      continue;
    }
    if (!Number.isFinite(t.timestampUtc) || t.timestampUtc <= 0) {
      invalidTimestamp++;
      badQuotesRemoved++;
      continue;
    }
    if (!Number.isFinite(t.bid) || !Number.isFinite(t.ask) || t.bid <= 0 || t.ask <= 0) {
      invalidQuote++;
      badQuotesRemoved++;
      continue;
    }
    if (t.ask < t.bid) {
      crossedSpread++;
      badQuotesRemoved++;
      continue;
    }

    let normLast = t.last;
    let normVol = t.volume;
    let rowNormalized = false;
    if (normLast === undefined || !Number.isFinite(normLast) || normLast <= 0) {
      normLast = t.bid;
      rowNormalized = true;
    }
    if (!Number.isFinite(normVol) || normVol < 0) {
      normVol = 1.0;
      rowNormalized = true;
    }
    if (rowNormalized) {
      recordsNormalized++;
    }

    const inferredProvenance = inferTickQuoteProvenance(
      t.flags,
      t.source || hints?.datasetSource,
      t.quoteProvenance ?? hints?.quoteProvenance
    );

    validSortable.push({
      tick: {
        ...t,
        last: normLast,
        volume: normVol,
        quoteProvenance: inferredProvenance,
      },
      origIdx: i,
    });
  }

  let outOfOrderCount = 0;
  for (let i = 1; i < validSortable.length; i++) {
    if (validSortable[i].tick.timestampUtc < validSortable[i - 1].tick.timestampUtc) {
      outOfOrderCount++;
    }
  }
  if (outOfOrderCount > 0) {
    recordsNormalized += outOfOrderCount;
  }

  const sorted = [...validSortable].sort((a, b) => a.tick.timestampUtc - b.tick.timestampUtc);
  const cleaned: TickRecord[] = [];
  const missingPeriods: MissingPeriodGap[] = [];
  let duplicatesRemoved = 0;
  let gapsDetected = 0;
  let spreadMinPrice = Infinity;
  let spreadMaxPrice = 0;
  let spreadSum = 0;

  let prevTs = -1;
  let prevBid = -1;
  let prevAsk = -1;

  for (const item of sorted) {
    const t = item.tick;
    if (t.timestampUtc === prevTs && t.bid === prevBid && t.ask === prevAsk) {
      duplicatesRemoved++;
      continue;
    }

    let status: TickQualityStatus = 'valid';
    if (prevTs > 0 && t.timestampUtc - prevTs > expectedMaxGapMs) {
      gapsDetected++;
      status = 'gap_detected';
      missingPeriods.push({
        fromUtc: prevTs,
        toUtc: t.timestampUtc,
        durationMinutes: Number(((t.timestampUtc - prevTs) / 60_000).toFixed(1)),
      });
    }

    const spread = Math.max(0, t.ask - t.bid);
    if (spread < spreadMinPrice) spreadMinPrice = spread;
    if (spread > spreadMaxPrice) spreadMaxPrice = spread;
    spreadSum += spread;

    cleaned.push({
      ...t,
      qualityStatus: status,
    });

    prevTs = t.timestampUtc;
    prevBid = t.bid;
    prevAsk = t.ask;
  }

  const totalInput = rawTicks.length;
  const recordsReceived = totalInput;
  const validCount = cleaned.length;
  const recordsRejected = badQuotesRemoved + duplicatesRemoved;
  const issueCount = duplicatesRemoved + badQuotesRemoved + gapsDetected;
  const qualityScore =
    totalInput === 0
      ? 0
      : Math.max(
          0,
          Math.min(100, Number((((totalInput - issueCount) / totalInput) * 100).toFixed(2)))
        );

  const rejectionReasons: DataRejectionReasons = {
    malformedRow,
    invalidTimestamp,
    invalidQuote,
    crossedSpread,
    duplicate: duplicatesRemoved,
  };

  const validationWarnings: string[] = [...(hints?.warnings ?? [])];
  if (malformedRow > 0) {
    validationWarnings.push(`Rejected ${malformedRow} malformed row(s) missing required timestamp/bid/ask fields.`);
  }
  if (invalidTimestamp > 0) {
    validationWarnings.push(`Rejected ${invalidTimestamp} record(s) with non-finite or non-positive timestamps.`);
  }
  if (invalidQuote > 0) {
    validationWarnings.push(`Rejected ${invalidQuote} record(s) with non-finite or non-positive Bid/Ask prices.`);
  }
  if (crossedSpread > 0) {
    validationWarnings.push(`Rejected ${crossedSpread} crossed-quote record(s) where Ask < Bid.`);
  }
  if (duplicatesRemoved > 0) {
    validationWarnings.push(`Removed ${duplicatesRemoved} exact duplicate tick(s).`);
  }
  if (outOfOrderCount > 0) {
    validationWarnings.push(`Re-sorted ${outOfOrderCount} out-of-order timestamp transition(s) chronologically.`);
  }
  if (gapsDetected > 0) {
    validationWarnings.push(`Detected ${gapsDetected} time gap(s) exceeding ${(expectedMaxGapMs / 60_000).toFixed(0)}m threshold.`);
  }
  if (validCount === 0 && totalInput > 0) {
    validationWarnings.push('All ingested rows failed data integrity validation.');
  }

  const datasetSource =
    hints?.datasetSource || cleaned[0]?.source || rawTicks[0]?.source || 'Normalized Tick Stream';
  const resolvedProvenance: TickQuoteProvenance =
    hints?.quoteProvenance ||
    cleaned[0]?.quoteProvenance ||
    inferTickQuoteProvenance(cleaned[0]?.flags || rawTicks[0]?.flags, datasetSource);

  if (validCount > 0 && spreadMaxPrice === 0) {
    validationWarnings.push(
      'All accepted records have Ask == Bid (zero spread). Spread costs will remain zero unless realistic Bid/Ask quotes are supplied.'
    );
  }

  return {
    ticks: cleaned,
    totalInput,
    recordsReceived,
    recordsAccepted: validCount,
    recordsRejected,
    recordsNormalized,
    headerSkipped: Boolean(hints?.headerSkipped),
    datasetSource,
    quoteProvenance: resolvedProvenance,
    rejectionReasons,
    validationWarnings,
    fingerprint: computeTicksFingerprint(cleaned),
    validatedAtUtc: new Date().toISOString(),
    validCount,
    duplicatesRemoved,
    badQuotesRemoved,
    gapsDetected,
    missingPeriods,
    firstTimestampUtc: cleaned.length > 0 ? cleaned[0].timestampUtc : null,
    lastTimestampUtc: cleaned.length > 0 ? cleaned[cleaned.length - 1].timestampUtc : null,
    spreadMinPrice: Number.isFinite(spreadMinPrice) ? spreadMinPrice : 0,
    spreadMaxPrice,
    spreadAvgPrice: validCount > 0 ? spreadSum / validCount : 0,
    isIncomplete: validCount === 0 || gapsDetected > 0,
    qualityScore,
  };
}

export function buildDataQualitySummary(summary: TickValidationSummary): DataQualitySummary {
  return {
    datasetSource: summary.datasetSource,
    quoteProvenance: summary.quoteProvenance,
    recordsReceived: summary.recordsReceived,
    recordsAccepted: summary.recordsAccepted,
    recordsRejected: summary.recordsRejected,
    recordsNormalized: summary.recordsNormalized,
    headerSkipped: summary.headerSkipped,
    rejectionReasons: { ...summary.rejectionReasons },
    validationWarnings: [...summary.validationWarnings],
    fingerprint: summary.fingerprint,
    validatedAtUtc: summary.validatedAtUtc,
  };
}

export function aggregateTicksToBars(
  ticks: TickRecord[],
  timeframe: Timeframe
): Bar[] {
  const validTicks = ticks.filter(
    (t) =>
      Number.isFinite(t.timestampUtc) &&
      t.timestampUtc > 0 &&
      Number.isFinite(t.bid) &&
      t.bid > 0
  );
  if (validTicks.length === 0) return [];

  let orderedTicks = validTicks;
  for (let i = 1; i < validTicks.length; i++) {
    if (validTicks[i].timestampUtc < validTicks[i - 1].timestampUtc) {
      orderedTicks = [...validTicks].sort((a, b) => a.timestampUtc - b.timestampUtc);
      break;
    }
  }
  const tfMs = TIMEFRAME_MS[timeframe];
  const bars: Bar[] = [];

  const firstAsk =
    Number.isFinite(orderedTicks[0].ask) && orderedTicks[0].ask >= orderedTicks[0].bid
      ? orderedTicks[0].ask
      : orderedTicks[0].bid;

  let currentBucket = Math.floor(orderedTicks[0].timestampUtc / tfMs) * tfMs;
  let open = orderedTicks[0].bid;
  let high = orderedTicks[0].bid;
  let low = orderedTicks[0].bid;
  let close = orderedTicks[0].bid;
  let volume = 0;
  let tickCount = 0;
  let spreadSum = 0;
  let closeBid = orderedTicks[0].bid;
  let closeAsk = firstAsk;

  for (const tick of orderedTicks) {
    const bucket = Math.floor(tick.timestampUtc / tfMs) * tfMs;
    const safeAsk =
      Number.isFinite(tick.ask) && tick.ask >= tick.bid ? tick.ask : tick.bid;
    const safeVol =
      Number.isFinite(tick.volume) && tick.volume >= 0 ? tick.volume : 0;

    if (bucket !== currentBucket) {
      bars.push({
        time: currentBucket,
        open,
        high,
        low,
        close,
        volume: Number(volume.toFixed(2)),
        tickCount,
        avgSpread: tickCount > 0 ? spreadSum / tickCount : 0,
        closeBid,
        closeAsk,
      });
      currentBucket = bucket;
      open = tick.bid;
      high = tick.bid;
      low = tick.bid;
      close = tick.bid;
      volume = 0;
      tickCount = 0;
      spreadSum = 0;
    }
    if (tick.bid > high) high = tick.bid;
    if (tick.bid < low) low = tick.bid;
    close = tick.bid;
    closeBid = tick.bid;
    closeAsk = safeAsk;
    volume += safeVol;
    spreadSum += Math.max(0, safeAsk - tick.bid);
    tickCount++;
  }

  bars.push({
    time: currentBucket,
    open,
    high,
    low,
    close,
    volume: Number(volume.toFixed(2)),
    tickCount,
    avgSpread: tickCount > 0 ? spreadSum / tickCount : 0,
    closeBid,
    closeAsk,
  });

  return bars;
}

/**
 * Generates deterministic SYNTHETIC price series for software development &
 * unit-testing ONLY. Explicitly tagged as SYNTHETIC_SIMULATOR — never
 * attributed to real brokers or presented as historical market evidence.
 */
export function generateHistoricalTicks(
  dataset: DatasetInfo,
  dateFrom: string,
  dateTo: string,
  ticksPerBarEstimate = 12
): TickRecord[] {
  const startMs = Date.parse(`${dateFrom}T00:00:00.000Z`);
  const endMs = Date.parse(`${dateTo}T23:59:59.000Z`);
  const safeStart = Number.isFinite(startMs) ? startMs : Date.parse('2026-09-01T00:00:00.000Z');
  const safeEnd = Number.isFinite(endMs) && endMs > safeStart ? endMs : safeStart + 14 * 86_400_000;

  const spanMs = Math.max(86_400_000, safeEnd - safeStart);
  const totalHours = Math.max(24, spanMs / 3_600_000);
  const desiredCount = Math.max(800, Math.floor(totalHours * ticksPerBarEstimate));
  const count = Math.min(35_000, desiredCount);
  const stepMs = Math.max(1_000, Math.floor(spanMs / Math.max(1, count - 1)));

  const rng = mulberry32(hashString(`${dataset.symbol}:SYNTHETIC:${dateFrom}`));
  const ticks: TickRecord[] = [];

  let price = dataset.basePrice;
  const vol = dataset.volatility;
  const baseSpread = dataset.avgSpreadPips * dataset.pipSize;

  let regimeDrift = 0;
  for (let i = 0; i < count; i++) {
    if (i % 140 === 0) {
      const cycle = Math.sin(i / 220) * 0.65 + (rng() - 0.48) * 0.9;
      regimeDrift = cycle * vol * 0.32;
    }

    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);

    const shock = z * vol * price * 0.0014 + regimeDrift * price * 0.00035;
    price = Math.max(dataset.pipSize * 10, price + shock);

    const spreadJitter = baseSpread * (0.75 + rng() * 0.65);
    const decimals = dataset.pipSize < 0.001 ? 5 : 2;
    const bid = Number(price.toFixed(decimals));
    const ask = Number((bid + spreadJitter).toFixed(decimals));

    ticks.push({
      timestampUtc: safeStart + i * stepMs,
      symbol: dataset.symbol,
      bid,
      ask,
      last: bid,
      volume: Number((0.5 + rng() * 14.5).toFixed(2)),
      flags: 'SYNTHETIC_BID_ASK',
      quoteProvenance: 'synthetic_simulator',
      source: 'MEVO Synthetic Test Simulator (Non-Historical)',
      qualityStatus: 'valid',
    });
  }

  return ticks;
}

export function synthesizeTicksFromBars(
  bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[],
  symbol: string,
  provider: string,
  spreadValue: number
): TickRecord[] {
  const ticks: TickRecord[] = [];
  const decimals = spreadValue < 0.001 ? 5 : 2;
  for (const bar of bars) {
    const bullFirst = bar.close >= bar.open;
    const path = bullFirst
      ? [bar.open, bar.low, bar.high, bar.close]
      : [bar.open, bar.high, bar.low, bar.close];
    for (let k = 0; k < 4; k++) {
      const bid = Number(path[k].toFixed(decimals));
      const ask = Number((bid + spreadValue).toFixed(decimals));
      ticks.push({
        timestampUtc: bar.time + k * 12_000,
        symbol,
        bid,
        ask,
        last: bid,
        volume: Number((bar.volume / 4).toFixed(2)),
        flags: 'OHLC_SYNTH_TICK',
        quoteProvenance: 'ohlc_derived_estimated',
        source: provider,
        qualityStatus: 'valid',
      });
    }
  }
  return ticks;
}

function isLikelyCsvHeaderFirstColumn(firstCol: string): boolean {
  const trimmed = firstCol.trim();
  if (!trimmed) return false;
  const num = Number(trimmed);
  if (Number.isFinite(num)) return false;
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) return false;
  return /[a-zA-Z]/.test(trimmed);
}

export function parseCsvTicks(
  csvText: string,
  symbol: string,
  provider = 'Uploaded CSV Feed'
): TickValidationSummary {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const raw: Omit<TickRecord, 'qualityStatus'>[] = [];
  let headerSkipped = false;
  let normalizedCount = 0;
  let missingLastCount = 0;
  let missingOrInvalidVolumeCount = 0;
  let secondsTimestampCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = line.split(/[,;\t]/).map((p) => p.trim());
    if (i === 0 && isLikelyCsvHeaderFirstColumn(parts[0] || '')) {
      headerSkipped = true;
      continue; // Header row
    }
    if (parts.length < 3) {
      raw.push({
        timestampUtc: NaN,
        symbol,
        bid: NaN,
        ask: NaN,
        last: NaN,
        volume: 0,
        flags: 'CSV_MALFORMED_ROW',
        source: provider,
      });
      continue;
    }

    let ts = Number(parts[0]);
    if (!Number.isFinite(ts)) {
      ts = Date.parse(parts[0]);
    } else if (ts > 0 && ts < 10_000_000_000) {
      ts *= 1000;
      secondsTimestampCount++;
      normalizedCount++;
    }

    const bid = Number(parts[1]);
    const ask = Number(parts[2]);
    const rawLast = parts[3] !== undefined && parts[3] !== '' ? Number(parts[3]) : NaN;
    const rawVolume = parts[4] !== undefined && parts[4] !== '' ? Number(parts[4]) : NaN;

    const lastOk = Number.isFinite(rawLast) && rawLast > 0;
    const volOk = Number.isFinite(rawVolume) && rawVolume >= 0;

    if (!lastOk && Number.isFinite(bid) && bid > 0) {
      missingLastCount++;
    }
    if (!volOk && Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask >= bid) {
      missingOrInvalidVolumeCount++;
    }

    raw.push({
      timestampUtc: ts,
      symbol,
      bid,
      ask,
      last: lastOk ? rawLast : NaN,
      volume: volOk ? rawVolume : NaN,
      flags: 'CSV_UPLOADED_BID_ASK',
      quoteProvenance: 'authentic_bid_ask',
      source: provider,
    });
  }

  const warnings: string[] = [];
  if (secondsTimestampCount > 0) {
    warnings.push(`Normalized ${secondsTimestampCount} Unix-seconds timestamp(s) to UTC milliseconds.`);
  }
  if (missingLastCount > 0) {
    warnings.push(`Filled missing/non-finite 'last' price with Bid on ${missingLastCount} row(s).`);
  }
  if (missingOrInvalidVolumeCount > 0) {
    warnings.push(`Normalized missing/negative volume to 1.0 on ${missingOrInvalidVolumeCount} row(s).`);
  }

  return validateAndNormalizeTicks(raw, 15 * 60_000, {
    headerSkipped,
    normalizedCount,
    warnings,
    datasetSource: provider,
    quoteProvenance: 'authentic_bid_ask',
  });
}
