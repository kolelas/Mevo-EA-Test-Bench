import type {
  DatasetInfo,
  MarketArchiveChunkIndexEntry,
  MarketArchiveSummary,
  TickQuoteProvenance,
  TickRecord,
  Timeframe,
} from '../types/quant';
import { aggregateTicksToBars, inferTickQuoteProvenance } from './marketData';
import { mergeArchiveChunkIndex } from './tickArchive';

export interface ArchiveChunkGap {
  afterChunkId: string;
  beforeChunkId: string;
  fromUtc: number;
  toUtc: number;
  durationMinutes: number;
}

/**
 * Computes chronological time gaps strictly exceeding `minGapMs` between consecutive
 * archived chunks in an instrument manifest.
 */
export function computeChunkCoverageGaps(
  chunkIndex: MarketArchiveChunkIndexEntry[],
  minGapMs = 6 * 60 * 60_000
): ArchiveChunkGap[] {
  if (!Array.isArray(chunkIndex) || chunkIndex.length < 2) return [];
  const sorted = [...chunkIndex].sort(
    (a, b) => a.fromUtc - b.fromUtc || a.chunkId.localeCompare(b.chunkId)
  );
  const gaps: ArchiveChunkGap[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const diff = curr.fromUtc - prev.toUtc;
    if (diff > minGapMs) {
      gaps.push({
        afterChunkId: prev.chunkId,
        beforeChunkId: curr.chunkId,
        fromUtc: prev.toUtc,
        toUtc: curr.fromUtc,
        durationMinutes: Number((diff / 60_000).toFixed(1)),
      });
    }
  }
  return gaps;
}

/**
 * Removes a chunk entry from an archive's chunkIndex and recomputes aggregate
 * bounds and tick counts while preserving valid positive timestamps for Firestore rules.
 */
export function removeChunkFromIndex(
  chunkIndex: MarketArchiveChunkIndexEntry[],
  chunkIdToRemove: string,
  fallbackBounds?: { fromUtc: number; toUtc: number }
): {
  chunkIndex: MarketArchiveChunkIndexEntry[];
  fromUtc: number;
  toUtc: number;
  totalTicks: number;
  chunkCount: number;
} {
  const remaining = (chunkIndex || []).filter((entry) => entry.chunkId !== chunkIdToRemove);
  const merged = mergeArchiveChunkIndex(remaining, []);
  if (merged.chunkCount === 0) {
    const safeFrom =
      fallbackBounds && fallbackBounds.fromUtc > 0 ? fallbackBounds.fromUtc : Date.now();
    const safeTo =
      fallbackBounds && fallbackBounds.toUtc >= safeFrom ? fallbackBounds.toUtc : safeFrom;
    return {
      chunkIndex: [],
      fromUtc: safeFrom,
      toUtc: safeTo,
      totalTicks: 0,
      chunkCount: 0,
    };
  }
  return merged;
}

export function computeNextArchiveExtensionRange(
  archive: MarketArchiveSummary,
  nowUtcMs = Date.now()
): {
  source: 'dukascopy' | 'binance_vision';
  symbol: string;
  fromDate: string;
  toDate: string;
} {
  const source: 'dukascopy' | 'binance_vision' =
    archive.archiveSource === 'binance_vision' ? 'binance_vision' : 'dukascopy';
  const anchorMs = archive.toUtc && archive.toUtc > 0 ? archive.toUtc : nowUtcMs - 7 * 86_400_000;
  const fromDate = new Date(anchorMs).toISOString().slice(0, 10);
  const todayStr = new Date(nowUtcMs).toISOString().slice(0, 10);
  const toDate = todayStr >= fromDate ? todayStr : fromDate;
  return {
    source,
    symbol: archive.symbol,
    fromDate,
    toDate,
  };
}

export function filterAdminArchives(
  archives: MarketArchiveSummary[],
  filters: {
    search?: string;
    assetClass?: string;
    visibility?: 'all' | 'published' | 'draft';
    provenance?: 'all' | TickQuoteProvenance;
  }
): MarketArchiveSummary[] {
  const q = (filters.search || '').trim().toLowerCase();
  const assetFilter = filters.assetClass && filters.assetClass !== 'all' ? filters.assetClass : null;
  const visFilter = filters.visibility || 'all';
  const provFilter = filters.provenance && filters.provenance !== 'all' ? filters.provenance : null;

  return archives
    .filter((arc) => {
      if (assetFilter && arc.assetClass !== assetFilter) return false;
      if (visFilter === 'published' && !arc.published) return false;
      if (visFilter === 'draft' && arc.published) return false;
      const resolvedProv: TickQuoteProvenance =
        arc.quoteProvenance ||
        (arc.archiveSource === 'binance_vision'
          ? 'executed_trade_estimated_spread'
          : 'authentic_bid_ask');
      if (provFilter && resolvedProv !== provFilter) return false;
      if (q) {
        const hay = `${arc.symbol} ${arc.provider} ${arc.assetClass} ${arc.archiveSource} ${arc.description || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export function filterMarketDatasets(
  datasets: DatasetInfo[],
  archiveSummaries: Record<string, MarketArchiveSummary>,
  filters: {
    search?: string;
    assetClass?: string;
    provenance?: 'all' | 'shared_archive' | TickQuoteProvenance;
  }
): DatasetInfo[] {
  const q = (filters.search || '').trim().toLowerCase();
  const assetFilter = filters.assetClass && filters.assetClass !== 'all' ? filters.assetClass : null;
  const provFilter = filters.provenance && filters.provenance !== 'all' ? filters.provenance : null;

  return datasets.filter((ds) => {
    if (assetFilter && ds.assetClass !== assetFilter) return false;
    const shared = archiveSummaries[ds.symbol];
    const resolvedProv: TickQuoteProvenance =
      shared?.quoteProvenance ||
      ds.quoteProvenance ||
      (ds.isSynthetic
        ? 'synthetic_simulator'
        : ds.provenanceType === 'uploaded'
          ? 'authentic_bid_ask'
          : ds.provenanceType === 'downloaded'
            ? inferTickQuoteProvenance(undefined, ds.provider)
            : 'synthetic_simulator');

    if (provFilter === 'shared_archive') {
      if (!shared) return false;
    } else if (provFilter && resolvedProv !== provFilter) {
      return false;
    }

    if (q) {
      const hay = `${ds.symbol} ${ds.name} ${ds.assetClass} ${ds.provider} ${ds.licenseNote}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function validateDateWindow(
  dateFrom: string,
  dateTo: string
): { valid: boolean; fromUtc: number; toUtc: number; error?: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    return {
      valid: false,
      fromUtc: 0,
      toUtc: 0,
      error: `Invalid date format (${dateFrom || 'empty'} → ${dateTo || 'empty'}). Expected YYYY-MM-DD.`,
    };
  }
  const fromUtc = Date.parse(`${dateFrom}T00:00:00.000Z`);
  const toUtc = Date.parse(`${dateTo}T23:59:59.999Z`);
  if (!Number.isFinite(fromUtc) || !Number.isFinite(toUtc)) {
    return {
      valid: false,
      fromUtc: 0,
      toUtc: 0,
      error: `Unparseable date bounds (${dateFrom} → ${dateTo}).`,
    };
  }
  if (fromUtc > toUtc) {
    return {
      valid: false,
      fromUtc,
      toUtc,
      error: `Invalid date window: start date (${dateFrom}) cannot be after end date (${dateTo}).`,
    };
  }
  return { valid: true, fromUtc, toUtc };
}

export function filterTicksByDateWindow(
  ticks: TickRecord[],
  dateFrom: string,
  dateTo: string
): TickRecord[] {
  if (!Array.isArray(ticks) || ticks.length === 0) return [];
  const check = validateDateWindow(dateFrom, dateTo);
  if (!check.valid) return [];
  return ticks.filter((t) => t.timestampUtc >= check.fromUtc && t.timestampUtc <= check.toUtc);
}

export function escapeCsvCell(value: string | number): string {
  const raw = String(value);
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

export function buildNormalizedTicksCsv(
  ticks: TickRecord[],
  decimals: number,
  fallbackProvenance?: TickQuoteProvenance
): string {
  const header =
    'timestamp_utc,symbol,bid,ask,last,volume,flags,quote_provenance,source,quality_status';
  const rows = ticks.map((t) => {
    const qp = inferTickQuoteProvenance(t.flags, t.source, t.quoteProvenance || fallbackProvenance);
    return [
      new Date(t.timestampUtc).toISOString(),
      t.symbol,
      t.bid.toFixed(decimals),
      t.ask.toFixed(decimals),
      t.last !== undefined ? t.last.toFixed(decimals) : '',
      t.volume.toFixed(2),
      t.flags,
      qp,
      t.source,
      t.qualityStatus,
    ]
      .map(escapeCsvCell)
      .join(',');
  });
  return [header, ...rows].join('\n');
}

export function buildOhlcBarsCsv(
  ticks: TickRecord[],
  symbol: string,
  timeframe: Timeframe,
  decimals: number
): { csv: string; barCount: number } {
  const bars = aggregateTicksToBars(ticks, timeframe);
  const header = 'time_utc,symbol,timeframe,open,high,low,close,volume,tick_count,avg_spread';
  const rows = bars.map((bar) =>
    [
      new Date(bar.time).toISOString(),
      symbol,
      timeframe,
      bar.open.toFixed(decimals),
      bar.high.toFixed(decimals),
      bar.low.toFixed(decimals),
      bar.close.toFixed(decimals),
      bar.volume.toFixed(2),
      bar.tickCount,
      bar.avgSpread.toFixed(Math.min(6, decimals + 1)),
    ]
      .map(escapeCsvCell)
      .join(',')
  );
  return {
    csv: [header, ...rows].join('\n'),
    barCount: bars.length,
  };
}

export function buildNormalizedTicksJsonPayload(params: {
  dataset: DatasetInfo;
  ticks: TickRecord[];
  dateFrom: string;
  dateTo: string;
}): {
  symbol: string;
  dateFrom: string;
  dateTo: string;
  provenanceType: DatasetInfo['provenanceType'];
  quoteProvenance: TickQuoteProvenance;
  isEstimatedOrSynthetic: boolean;
  storageScope: string;
  isSynthetic: boolean;
  provider: string;
  tickCount: number;
  ticks: TickRecord[];
} {
  const { dataset, ticks, dateFrom, dateTo } = params;
  const datasetProvenance =
    dataset.quoteProvenance ||
    inferTickQuoteProvenance(ticks[0]?.flags, dataset.provider);
  const normalizedTicks = ticks.map((t) => ({
    ...t,
    quoteProvenance: inferTickQuoteProvenance(t.flags, t.source, t.quoteProvenance || datasetProvenance),
  }));
  return {
    symbol: dataset.symbol,
    dateFrom,
    dateTo,
    provenanceType: dataset.provenanceType,
    quoteProvenance: datasetProvenance,
    isEstimatedOrSynthetic: datasetProvenance !== 'authentic_bid_ask',
    storageScope: dataset.storageScope || (dataset.isSynthetic ? 'synthetic_preset' : 'session_only'),
    isSynthetic: dataset.isSynthetic,
    provider: dataset.provider,
    tickCount: normalizedTicks.length,
    ticks: normalizedTicks,
  };
}
