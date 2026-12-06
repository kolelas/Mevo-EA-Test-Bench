import type {
  ArchiveChunkValidationResult,
  BacktestResult,
  EquityPoint,
  MarketArchiveChunkIndexEntry,
  MarketArchiveChunkRecord,
  OptimisationRun,
  OptimisationSearchSummary,
  TickQuoteProvenance,
  TickRecord,
  UserOptimisationChunkRecord,
} from '../types/quant';
import { inferTickQuoteProvenance } from './marketData';

export const MAX_TICKS_PER_ARCHIVE_CHUNK = 5_000;
export const SAFE_ARCHIVE_CHUNK_BYTES = 750_000; // Safe margin inside Firestore's 1 MiB (1,048,576 B) limit
export const MAX_ARCHIVE_CHUNK_BYTES = 950_000;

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

export function buildDayKeyUtc(timestampUtc: number): string {
  const d = new Date(timestampUtc);
  return `${d.getUTCFullYear()}_${pad2(d.getUTCMonth() + 1)}_${pad2(d.getUTCDate())}`;
}

export function estimateFirestoreChunkBytes(chunk: Partial<MarketArchiveChunkRecord>): number {
  const payload = {
    symbol: chunk.symbol || '',
    chunkId: chunk.chunkId || '',
    published: Boolean(chunk.published),
    source: chunk.source || '',
    quoteProvenance: chunk.quoteProvenance || 'authentic_bid_ask',
    flags: chunk.flags || 'BID_ASK',
    fromUtc: chunk.fromUtc || 0,
    toUtc: chunk.toUtc || 0,
    count: chunk.count || 0,
    t: chunk.t || [],
    b: chunk.b || [],
    a: chunk.a || [],
    v: chunk.v || [],
    ...(Array.isArray(chunk.l) ? { l: chunk.l } : {}),
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  // Account for Firestore field metadata + document name overhead (~25% headroom)
  return Math.ceil(jsonBytes * 1.25) + 512;
}

export function validateArchiveChunkRecord(
  chunk: Partial<MarketArchiveChunkRecord> | null | undefined
): ArchiveChunkValidationResult {
  const errors: string[] = [];
  if (!chunk || typeof chunk !== 'object') {
    return { valid: false, estimatedBytes: 0, errors: ['Chunk must be an object.'] };
  }

  const symbol = typeof chunk.symbol === 'string' ? chunk.symbol.trim() : '';
  const chunkId = typeof chunk.chunkId === 'string' ? chunk.chunkId.trim() : '';
  const source = typeof chunk.source === 'string' ? chunk.source.trim() : '';

  if (!/^[A-Z0-9_-]{1,32}$/.test(symbol)) {
    errors.push(`Invalid chunk symbol "${symbol}".`);
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(chunkId)) {
    errors.push(`Invalid chunkId "${chunkId}".`);
  }
  if (typeof chunk.published !== 'boolean') {
    errors.push('Chunk published flag must be boolean.');
  }
  if (!source || source.length > 120) {
    errors.push('Chunk source label must be 1..120 characters.');
  }

  const count = chunk.count;
  const fromUtc = chunk.fromUtc;
  const toUtc = chunk.toUtc;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 6_000) {
    errors.push(`Invalid chunk count (${String(count)}).`);
  }
  if (typeof fromUtc !== 'number' || !Number.isFinite(fromUtc) || fromUtc <= 0) {
    errors.push(`Invalid fromUtc (${String(fromUtc)}).`);
  }
  if (typeof toUtc !== 'number' || !Number.isFinite(toUtc) || toUtc < (fromUtc || 0)) {
    errors.push(`Invalid toUtc (${String(toUtc)} < ${String(fromUtc)}).`);
  }

  const { t, b, a, v, l } = chunk;
  if (!Array.isArray(t) || !Array.isArray(b) || !Array.isArray(a) || !Array.isArray(v)) {
    errors.push('Columnar arrays t, b, a, v are required.');
  } else {
    if (typeof count === 'number' && (t.length !== count || b.length !== count || a.length !== count || v.length !== count)) {
      errors.push(
        `Columnar array length mismatch: count=${count}, t=${t.length}, b=${b.length}, a=${a.length}, v=${v.length}.`
      );
    }
    if (l !== undefined && (!Array.isArray(l) || l.length !== t.length)) {
      errors.push(`Optional last price array length mismatch (l=${Array.isArray(l) ? l.length : 'invalid'}, t=${t.length}).`);
    }

    let prevT = -Infinity;
    for (let i = 0; i < t.length; i++) {
      const ti = t[i];
      const bi = b[i];
      const ai = a[i];
      const vi = v[i];
      if (!Number.isFinite(ti) || ti <= 0) {
        errors.push(`Non-finite/non-positive timestamp at index ${i}.`);
        break;
      }
      if (ti < prevT) {
        errors.push(`Non-monotonic timestamp at index ${i} (${ti} < ${prevT}).`);
        break;
      }
      prevT = ti;

      if (!Number.isFinite(bi) || !Number.isFinite(ai) || bi <= 0 || ai <= 0 || ai < bi) {
        errors.push(`Invalid or crossed Bid/Ask quote at index ${i} (bid=${bi}, ask=${ai}).`);
        break;
      }
      if (!Number.isFinite(vi) || vi < 0) {
        errors.push(`Invalid volume at index ${i} (${vi}).`);
        break;
      }
      if (l && (!Number.isFinite(l[i]) || l[i] <= 0)) {
        errors.push(`Invalid last trade price at index ${i} (${l[i]}).`);
        break;
      }
    }

    if (t.length > 0 && typeof fromUtc === 'number' && typeof toUtc === 'number') {
      if (t[0] !== fromUtc || t[t.length - 1] !== toUtc) {
        errors.push(`Chunk bounds [${fromUtc}, ${toUtc}] do not match t[0]=${t[0]} / t[last]=${t[t.length - 1]}.`);
      }
    }
  }

  const estimatedBytes = estimateFirestoreChunkBytes(chunk);
  if (estimatedBytes > MAX_ARCHIVE_CHUNK_BYTES) {
    errors.push(
      `Chunk payload (${estimatedBytes.toLocaleString()} B est.) exceeds safe Firestore 1 MiB safety cap (${MAX_ARCHIVE_CHUNK_BYTES.toLocaleString()} B).`
    );
  }

  return {
    valid: errors.length === 0,
    estimatedBytes,
    errors,
  };
}

/**
 * Partitions an arbitrarily large sorted/unsorted tick array into time-ordered
 * columnar chunks (<= MAX_TICKS_PER_ARCHIVE_CHUNK & <= SAFE_ARCHIVE_CHUNK_BYTES per chunk)
 * keyed by either YYYY_MM_pNNN ('month') or YYYY_MM_DD_pNNN ('day').
 * Preserves quoteProvenance, flags, and optional last trade prices losslessly.
 */
export function chunkTicksColumnar(params: {
  symbol: string;
  source: string;
  ticks: TickRecord[];
  published: boolean;
  maxTicksPerChunk?: number;
  maxChunkBytes?: number;
  partitionBy?: 'month' | 'day';
  quoteProvenance?: TickQuoteProvenance;
  flags?: string;
  includeLastPrices?: boolean;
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
    maxChunkBytes = SAFE_ARCHIVE_CHUNK_BYTES,
    partitionBy = 'month',
    quoteProvenance,
    flags,
    includeLastPrices = false,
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
        tick.ask >= tick.bid &&
        (!Number.isFinite(tick.volume) || tick.volume >= 0)
    )
    .sort((a, b) => a.timestampUtc - b.timestampUtc);

  if (sorted.length === 0) {
    return { chunks: [], indexEntries: [] };
  }

  // Global exact deduplication prior to slicing across chunk boundaries
  const deduped: TickRecord[] = [];
  let prevT = -1;
  let prevB = -1;
  let prevA = -1;
  for (const tick of sorted) {
    if (tick.timestampUtc === prevT && tick.bid === prevB && tick.ask === prevA) {
      continue;
    }
    deduped.push(tick);
    prevT = tick.timestampUtc;
    prevB = tick.bid;
    prevA = tick.ask;
  }

  const resolvedFlags = flags || deduped[0]?.flags || 'BID_ASK';
  const resolvedProvenance = inferTickQuoteProvenance(
    resolvedFlags,
    source,
    quoteProvenance ?? deduped[0]?.quoteProvenance
  );
  const hasAnyLast =
    includeLastPrices ||
    resolvedProvenance === 'executed_trade_estimated_spread' ||
    deduped.some((t) => typeof t.last === 'number' && Number.isFinite(t.last) && t.last > 0);

  const byPartition = new Map<string, TickRecord[]>();
  for (const tick of deduped) {
    const key = partitionBy === 'day' ? buildDayKeyUtc(tick.timestampUtc) : buildMonthKeyUtc(tick.timestampUtc);
    const bucket = byPartition.get(key);
    if (bucket) {
      bucket.push(tick);
    } else {
      byPartition.set(key, [tick]);
    }
  }

  const chunks: MarketArchiveChunkRecord[] = [];
  const indexEntries: MarketArchiveChunkIndexEntry[] = [];

  for (const [partitionKey, partTicks] of byPartition.entries()) {
    let part = 0;
    let offset = 0;
    while (offset < partTicks.length) {
      let take = Math.min(limit, partTicks.length - offset);
      let candidateChunk: MarketArchiveChunkRecord | null = null;

      while (take >= 1) {
        const slice = partTicks.slice(offset, offset + take);
        const chunkId = `${partitionKey}_p${pad3(part)}`;
        const t: number[] = new Array(slice.length);
        const b: number[] = new Array(slice.length);
        const a: number[] = new Array(slice.length);
        const v: number[] = new Array(slice.length);
        const l: number[] | undefined = hasAnyLast ? new Array(slice.length) : undefined;

        for (let i = 0; i < slice.length; i++) {
          t[i] = slice[i].timestampUtc;
          b[i] = slice[i].bid;
          a[i] = slice[i].ask;
          v[i] = Number.isFinite(slice[i].volume) && slice[i].volume >= 0 ? slice[i].volume : 1;
          if (l) {
            const rawLast = slice[i].last;
            l[i] = typeof rawLast === 'number' && Number.isFinite(rawLast) && rawLast > 0 ? rawLast : slice[i].bid;
          }
        }

        const fromUtc = t[0];
        const toUtc = t[t.length - 1];
        const built: MarketArchiveChunkRecord = {
          symbol: cleanSymbol,
          chunkId,
          published,
          source: source.slice(0, 120),
          quoteProvenance: resolvedProvenance,
          flags: resolvedFlags.slice(0, 40),
          fromUtc,
          toUtc,
          count: slice.length,
          t,
          b,
          a,
          v,
          ...(l ? { l } : {}),
        };

        if (take === 1 || estimateFirestoreChunkBytes(built) <= maxChunkBytes) {
          candidateChunk = built;
          break;
        }
        take = Math.max(1, Math.floor(take / 2));
      }

      if (candidateChunk) {
        chunks.push(candidateChunk);
        indexEntries.push({
          chunkId: candidateChunk.chunkId,
          fromUtc: candidateChunk.fromUtc,
          toUtc: candidateChunk.toUtc,
          count: candidateChunk.count,
        });
        part += 1;
        offset += take;
      } else {
        offset += 1;
      }
    }
  }

  return { chunks, indexEntries };
}

/**
 * Unpacks a compact columnar chunk document back into standard TickRecord[],
 * preserving explicit quoteProvenance, flags, and optional last trade price.
 */
export function unpackColumnarChunk(
  chunk: Pick<
    MarketArchiveChunkRecord,
    'symbol' | 'source' | 'quoteProvenance' | 'flags' | 't' | 'b' | 'a' | 'v' | 'l'
  >
): TickRecord[] {
  const len = Math.min(chunk.t.length, chunk.b.length, chunk.a.length, chunk.v.length);
  const out: TickRecord[] = new Array(len);
  const resolvedProvenance = inferTickQuoteProvenance(chunk.flags, chunk.source, chunk.quoteProvenance);
  const resolvedFlags =
    chunk.flags ||
    (resolvedProvenance === 'executed_trade_estimated_spread'
      ? 'TRADE'
      : resolvedProvenance === 'ohlc_derived_estimated'
        ? 'OHLC_SYNTH_TICK'
        : resolvedProvenance === 'synthetic_simulator'
          ? 'SYNTHETIC_BID_ASK'
          : 'BID_ASK');
  const hasLast = Array.isArray(chunk.l) && chunk.l.length === len;

  for (let i = 0; i < len; i++) {
    out[i] = {
      timestampUtc: chunk.t[i],
      symbol: chunk.symbol,
      bid: chunk.b[i],
      ask: chunk.a[i],
      ...(hasLast && chunk.l ? { last: chunk.l[i] } : {}),
      volume: chunk.v[i],
      flags: resolvedFlags,
      quoteProvenance: resolvedProvenance,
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

  const merged = Array.from(map.values()).sort(
    (x, y) => x.fromUtc - y.fromUtc || x.chunkId.localeCompare(y.chunkId)
  );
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

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively removes object keys whose value is `undefined` and converts
 * `undefined` array elements to `null`, preventing Firebase Firestore SDK errors
 * (`Unsupported field value: undefined`) during `setDoc` and `updateDoc`.
 */
export function stripUndefinedForFirestore<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : stripUndefinedForFirestore(item)
    ) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (val !== undefined) {
        out[key] = stripUndefinedForFirestore(val);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * Strips oversized tick/candle arrays and `undefined` properties from a BacktestResult
 * so persisted user backtest documents remain inside Firestore limits and schema rules.
 */
export function compactBacktestForCloud(result: BacktestResult): BacktestResult {
  return stripUndefinedForFirestore({
    ...result,
    equityCurve: downsampleEquityCurve(result.equityCurve || [], 350),
    trades: (result.trades || []).slice(0, 400),
    bars: (result.bars || []).slice(-300),
    indicators: (result.indicators || []).map((ind) => ({
      ...ind,
      values: ind.values.slice(-300),
    })),
  });
}

export function compactOptimisationForCloud(
  summary: OptimisationSearchSummary
): OptimisationSearchSummary {
  const compactedCheckpoint = summary.checkpoint
    ? {
        ...summary.checkpoint,
        testedFingerprints: (summary.checkpoint.testedFingerprints || []).slice(-4000),
        ...(Array.isArray(summary.checkpoint.populationGenomes)
          ? { populationGenomes: summary.checkpoint.populationGenomes.slice(0, 72) }
          : {}),
      }
    : undefined;

  return stripUndefinedForFirestore({
    ...summary,
    runs: (summary.runs || []).slice(0, 100),
    top10ByProfitToDrawdown: (summary.top10ByProfitToDrawdown || []).slice(0, 10),
    ...(compactedCheckpoint ? { checkpoint: compactedCheckpoint } : {}),
  });
}

export const OPTIMISATION_RUNS_PER_CHUNK = 200;
export const OPTIMISATION_FINGERPRINTS_PER_CHUNK = 4_000;

function computeOptimisationArchiveFingerprint(
  summary: OptimisationSearchSummary,
  runCount: number,
  fpCount: number
): string {
  const payload = JSON.stringify({
    testRunId: summary.testRunId || '',
    algorithm: summary.algorithm,
    loopStatus: summary.loopStatus || '',
    runCount,
    fpCount,
    firstRunId: summary.runs?.[0]?.id || '',
    lastRunId: summary.runs?.[Math.max(0, runCount - 1)]?.id || '',
    firstFp: summary.checkpoint?.testedFingerprints?.[0] || '',
    lastFp: summary.checkpoint?.testedFingerprints?.[Math.max(0, fpCount - 1)] || '',
    cursorIndexBig:
      summary.checkpoint?.cursorIndexBig ?? String(summary.checkpoint?.cursorIndex ?? 0),
  });
  let h = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `optarch_${(h >>> 0).toString(36).padStart(7, '0')}`;
}

export function chunkOptimisationForCloud(
  summary: OptimisationSearchSummary
): {
  manifestSummary: OptimisationSearchSummary;
  chunks: UserOptimisationChunkRecord[];
  archiveFingerprint: string;
} {
  const allRuns = summary.runs || [];
  const allFingerprints = summary.checkpoint?.testedFingerprints || [];
  const chunks: UserOptimisationChunkRecord[] = [];
  let seq = 0;

  for (let i = 0, part = 0; i < allRuns.length; i += OPTIMISATION_RUNS_PER_CHUNK, part++) {
    const slice = stripUndefinedForFirestore(
      allRuns.slice(i, i + OPTIMISATION_RUNS_PER_CHUNK)
    );
    chunks.push({
      chunkId: `runs_p${String(part).padStart(3, '0')}`,
      chunkIndex: seq++,
      chunkType: 'runs',
      count: slice.length,
      runs: slice,
    });
  }

  for (let i = 0, part = 0; i < allFingerprints.length; i += OPTIMISATION_FINGERPRINTS_PER_CHUNK, part++) {
    const slice = allFingerprints.slice(i, i + OPTIMISATION_FINGERPRINTS_PER_CHUNK);
    chunks.push({
      chunkId: `fp_p${String(part).padStart(3, '0')}`,
      chunkIndex: seq++,
      chunkType: 'fingerprints',
      count: slice.length,
      fingerprints: slice,
    });
  }

  const archiveFingerprint = computeOptimisationArchiveFingerprint(
    summary,
    allRuns.length,
    allFingerprints.length
  );
  const compactManifest = compactOptimisationForCloud(summary);
  const manifestSummary: OptimisationSearchSummary = stripUndefinedForFirestore({
    ...compactManifest,
    archiveChunkCount: chunks.length,
    archiveComplete: true,
    archiveFingerprint,
  });

  return {
    manifestSummary,
    chunks,
    archiveFingerprint,
  };
}

export function reassembleOptimisationFromCloud(params: {
  manifestSummary: OptimisationSearchSummary;
  chunks: UserOptimisationChunkRecord[];
  expectedChunkIds?: string[];
  archiveComplete?: boolean;
}): {
  summary: OptimisationSearchSummary;
  complete: boolean;
  missingChunkIds: string[];
} {
  const { manifestSummary, chunks, expectedChunkIds = [], archiveComplete = true } = params;
  const byId = new Map<string, UserOptimisationChunkRecord>();
  for (const ch of chunks) {
    if (ch && ch.chunkId) byId.set(ch.chunkId, ch);
  }

  const missingChunkIds = expectedChunkIds.filter((id) => !byId.has(id));
  const sortedChunks = Array.from(byId.values()).sort(
    (a, b) => a.chunkIndex - b.chunkIndex || a.chunkId.localeCompare(b.chunkId)
  );

  const restoredRuns: OptimisationRun[] = [];
  const restoredFingerprints: string[] = [];

  for (const ch of sortedChunks) {
    if (ch.chunkType === 'runs' && Array.isArray(ch.runs)) {
      restoredRuns.push(...ch.runs);
    } else if (ch.chunkType === 'fingerprints' && Array.isArray(ch.fingerprints)) {
      restoredFingerprints.push(...ch.fingerprints);
    }
  }

  const complete = Boolean(archiveComplete && missingChunkIds.length === 0);
  const runs = restoredRuns.length > 0 ? restoredRuns : manifestSummary.runs || [];
  const checkpoint = manifestSummary.checkpoint
    ? {
        ...manifestSummary.checkpoint,
        testedFingerprints:
          restoredFingerprints.length > 0
            ? restoredFingerprints
            : manifestSummary.checkpoint.testedFingerprints || [],
      }
    : undefined;

  return {
    summary: {
      ...manifestSummary,
      runs,
      ...(checkpoint ? { checkpoint } : {}),
      archiveComplete: complete,
      archiveChunkCount: sortedChunks.length,
    },
    complete,
    missingChunkIds,
  };
}
