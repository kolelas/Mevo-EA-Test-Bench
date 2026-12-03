import type {
  BacktestResult,
  EquityPoint,
  MarketArchiveChunkIndexEntry,
  MarketArchiveChunkRecord,
  OptimisationSearchSummary,
  TickRecord,
} from '../types/quant';

export const MAX_TICKS_PER_ARCHIVE_CHUNK = 5_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function buildMonthKeyUtc(timestampUtc: number): string {
  const d = new Date(timestampUtc);
  return `${d.getUTCFullYear()}_${pad2(d.getUTCMonth() + 1)}`;
}

/**
 * Partitions an arbitrarily large sorted/unsorted tick array into time-ordered
 * columnar chunks (<= MAX_TICKS_PER_ARCHIVE_CHUNK per chunk) keyed by YYYY_MM_pNNN.
 * Safe for multi-year datasets inside 1 MiB Firestore documents.
 */
export function chunkTicksColumnar(params: {
  symbol: string;
  source: string;
  ticks: TickRecord[];
  published: boolean;
  maxTicksPerChunk?: number;
}): {
  chunks: MarketArchiveChunkRecord[];
  indexEntries: MarketArchiveChunkIndexEntry[];
} {
  const {
    symbol,
    source,
    ticks,
    published,
    maxTicksPerChunk = MAX_TICKS_PER_ARCHIVE_CHUNK,
  } = params;

  const cleanSymbol = symbol.trim().toUpperCase();
  const limit = Math.max(1, Math.min(6_000, Math.floor(maxTicksPerChunk)));
  if (!cleanSymbol || ticks.length === 0) {
    return { chunks: [], indexEntries: [] };
  }

  const sorted = [...ticks]
    .filter(
      (tick) =>
        Number.isFinite(tick.timestampUtc) &&
        tick.timestampUtc > 0 &&
        Number.isFinite(tick.bid) &&
        Number.isFinite(tick.ask) &&
        tick.bid > 0 &&
        tick.ask >= tick.bid
    )
    .sort((a, b) => a.timestampUtc - b.timestampUtc);

  if (sorted.length === 0) {
    return { chunks: [], indexEntries: [] };
  }

  // Group strictly by UTC month, then split each month cleanly into <= limit slices
  const byMonth = new Map<string, TickRecord[]>();
  for (const tick of sorted) {
    const key = buildMonthKeyUtc(tick.timestampUtc);
    const bucket = byMonth.get(key);
    if (bucket) {
      bucket.push(tick);
    } else {
      byMonth.set(key, [tick]);
    }
  }

  const chunks: MarketArchiveChunkRecord[] = [];
  const indexEntries: MarketArchiveChunkIndexEntry[] = [];

  for (const [monthKey, monthTicks] of byMonth.entries()) {
    let part = 0;
    for (let offset = 0; offset < monthTicks.length; offset += limit) {
      const slice = monthTicks.slice(offset, offset + limit);
      const chunkId = `${monthKey}_p${pad3(part)}`;
      part += 1;

      const t: number[] = new Array(slice.length);
      const b: number[] = new Array(slice.length);
      const a: number[] = new Array(slice.length);
      const v: number[] = new Array(slice.length);

      for (let i = 0; i < slice.length; i++) {
        t[i] = slice[i].timestampUtc;
        b[i] = slice[i].bid;
        a[i] = slice[i].ask;
        v[i] = Number.isFinite(slice[i].volume) ? slice[i].volume : 1;
      }

      const fromUtc = t[0];
      const toUtc = t[t.length - 1];

      chunks.push({
        symbol: cleanSymbol,
        chunkId,
        published,
        source,
        fromUtc,
        toUtc,
        count: slice.length,
        t,
        b,
        a,
        v,
      });

      indexEntries.push({
        chunkId,
        fromUtc,
        toUtc,
        count: slice.length,
      });
    }
  }

  return { chunks, indexEntries };
}

/**
 * Unpacks a compact columnar chunk document back into standard TickRecord[].
 */
export function unpackColumnarChunk(chunk: MarketArchiveChunkRecord): TickRecord[] {
  const len = Math.min(chunk.t.length, chunk.b.length, chunk.a.length, chunk.v.length);
  const out: TickRecord[] = new Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = {
      timestampUtc: chunk.t[i],
      symbol: chunk.symbol,
      bid: chunk.b[i],
      ask: chunk.a[i],
      volume: chunk.v[i],
      flags: 'BID_ASK',
      source: chunk.source,
      qualityStatus: 'valid',
    };
  }
  return out;
}

/**
 * Merges newly imported chunk descriptors into an existing archive manifest's chunkIndex,
 * updating chronological bounds and exact tick count without double-counting replaced chunks.
 */
export function mergeArchiveChunkIndex(
  existing: MarketArchiveChunkIndexEntry[],
  incoming: MarketArchiveChunkIndexEntry[]
): {
  chunkIndex: MarketArchiveChunkIndexEntry[];
  fromUtc: number;
  toUtc: number;
  totalTicks: number;
  chunkCount: number;
} {
  const map = new Map<string, MarketArchiveChunkIndexEntry>();
  for (const item of existing) {
    if (item && item.chunkId && item.count > 0) {
      map.set(item.chunkId, item);
    }
  }
  for (const item of incoming) {
    if (item && item.chunkId && item.count > 0) {
      map.set(item.chunkId, item);
    }
  }

  const merged = Array.from(map.values()).sort((x, y) => x.fromUtc - y.fromUtc || x.chunkId.localeCompare(y.chunkId));
  let fromUtc = 0;
  let toUtc = 0;
  let totalTicks = 0;

  for (const entry of merged) {
    if (fromUtc === 0 || entry.fromUtc < fromUtc) fromUtc = entry.fromUtc;
    if (entry.toUtc > toUtc) toUtc = entry.toUtc;
    totalTicks += entry.count;
  }

  return {
    chunkIndex: merged,
    fromUtc,
    toUtc,
    totalTicks,
    chunkCount: merged.length,
  };
}

/**
 * Selects only the archive chunk IDs overlapping the user's [dateFromUtc, dateToUtc] window.
 */
export function selectChunksForRange(
  chunkIndex: MarketArchiveChunkIndexEntry[],
  dateFromUtc: number,
  dateToUtc: number
): MarketArchiveChunkIndexEntry[] {
  return chunkIndex
    .filter((c) => c.toUtc >= dateFromUtc && c.fromUtc <= dateToUtc)
    .sort((a, b) => a.fromUtc - b.fromUtc || a.chunkId.localeCompare(b.chunkId));
}

function downsampleEquityCurve(points: EquityPoint[], maxPoints = 350): EquityPoint[] {
  if (points.length <= maxPoints) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  const out: EquityPoint[] = [];
  for (let i = 0; i < maxPoints; i++) {
    const idx = i === maxPoints - 1 ? points.length - 1 : Math.round(i * step);
    out.push(points[idx]);
  }
  return out;
}

/**
 * Strips oversized tick/candle arrays from a BacktestResult so persisted user backtest
 * documents remain comfortably inside Firestore's 1 MiB document size ceiling.
 */
export function compactBacktestForCloud(result: BacktestResult): BacktestResult {
  return {
    ...result,
    equityCurve: downsampleEquityCurve(result.equityCurve || [], 350),
    trades: (result.trades || []).slice(0, 400),
    bars: (result.bars || []).slice(-300),
    indicators: (result.indicators || []).map((ind) => ({
      ...ind,
      values: ind.values.slice(-300),
    })),
  };
}

export function compactOptimisationForCloud(
  summary: OptimisationSearchSummary
): OptimisationSearchSummary {
  return {
    ...summary,
    runs: (summary.runs || []).slice(0, 100),
    top10ByProfitToDrawdown: (summary.top10ByProfitToDrawdown || []).slice(0, 10),
  };
}
