import type {
  ArchiveChunkValidationResult,
  BacktestResult,
  EquityPoint,
  MarketArchiveChunkIndexEntry,
  MarketArchiveChunkRecord,
  OptimisationArchiveChunkBoundary,
  OptimisationArchiveVerificationStatus,
  OptimisationRun,
  OptimisationSearchSummary,
  TickQuoteProvenance,
  TickRecord,
  UserOptimisationChunkRecord,
} from '../types/quant';
import {
  computeOptimisationArchiveSha256,
  computeOptimisationChunkSha256,
} from './contentHash';
import { inferTickQuoteProvenance } from './marketData';
import { validateAndMigrateCheckpoint } from './testingLoop';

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

export const OPTIMISATION_ARCHIVE_VERSION = 2;
export const OPTIMISATION_RUNS_PER_CHUNK = 200;
export const MAX_OPTIMISATION_FP_CHUNK_ITEMS = 5_000;
export const MAX_OPTIMISATION_ARCHIVE_CHUNKS = 5_000;
export const SAFE_OPTIMISATION_CHUNK_BYTES = 750_000;
export const MAX_OPTIMISATION_ARCHIVE_DOC_BYTES = 950_000;

export class OptimisationArchiveLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptimisationArchiveLimitError';
  }
}

export class OptimisationArchiveIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptimisationArchiveIntegrityError';
  }
}

function measureUtf8JsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Losslessly sanitizes an OptimisationSearchSummary for single-document persistence
 * without silently truncating runs, fingerprints, or checkpoint state.
 * Rejects oversized summaries that require chunkOptimisationForCloud().
 */
export function compactOptimisationForCloud(
  summary: OptimisationSearchSummary,
  maxBytes = MAX_OPTIMISATION_ARCHIVE_DOC_BYTES
): OptimisationSearchSummary {
  const sanitized = stripUndefinedForFirestore(summary);
  const bytes = measureUtf8JsonBytes(sanitized);
  if (bytes > maxBytes) {
    throw new OptimisationArchiveLimitError(
      `Optimisation summary (${bytes.toLocaleString()} B) exceeds the single-document limit (${maxBytes.toLocaleString()} B). Use chunkOptimisationForCloud() for multi-chunk archival instead of truncating history.`
    );
  }
  return sanitized;
}

function buildArchiveSha256ForSummary(
  summary: OptimisationSearchSummary,
  chunkManifest: OptimisationArchiveChunkBoundary[],
  totalRuns: number,
  totalFingerprints: number
): string {
  return computeOptimisationArchiveSha256({
    archiveVersion: OPTIMISATION_ARCHIVE_VERSION,
    testRunId: summary.testRunId,
    strategyId: summary.strategyId ?? summary.checkpoint?.strategyId,
    strategyName: summary.strategyName,
    symbol: summary.symbol ?? summary.checkpoint?.symbol,
    timeframe: summary.timeframe ?? summary.checkpoint?.timeframe,
    dateFrom: summary.dateFrom,
    dateTo: summary.dateTo,
    algorithm: summary.algorithm,
    criterion: summary.criterion,
    searchMode: summary.searchMode ?? summary.checkpoint?.searchMode,
    loopStatus: summary.loopStatus ?? summary.checkpoint?.status,
    totalPlanned: summary.totalPlanned,
    totalExecuted: summary.totalExecuted,
    totalConfigurationSpaceBig:
      summary.totalConfigurationSpaceBig ??
      summary.checkpoint?.totalConfigurationSpaceBig ??
      (typeof summary.totalConfigurationSpace === 'number'
        ? String(summary.totalConfigurationSpace)
        : ''),
    remainingCombinations: summary.remainingCombinations ?? summary.checkpoint?.remainingCombinations ?? 0,
    cursorIndexBig:
      summary.checkpoint?.cursorIndexBig ?? String(summary.checkpoint?.cursorIndex ?? 0),
    checkpointIntegrityHash: summary.checkpoint?.integrityHash,
    totalRuns,
    totalFingerprints,
    chunkManifest,
  });
}

export function chunkOptimisationForCloud(
  summary: OptimisationSearchSummary,
  options?: {
    maxRunsPerChunk?: number;
    maxFingerprintsPerChunk?: number;
    maxChunkBytes?: number;
    maxDocBytes?: number;
    maxChunks?: number;
  }
): {
  manifestSummary: OptimisationSearchSummary;
  chunks: UserOptimisationChunkRecord[];
  archiveFingerprint: string;
} {
  const maxRunsPerChunk = Math.max(
    1,
    Math.floor(options?.maxRunsPerChunk ?? OPTIMISATION_RUNS_PER_CHUNK)
  );
  const maxFingerprintsPerChunk = Math.max(
    1,
    Math.floor(options?.maxFingerprintsPerChunk ?? MAX_OPTIMISATION_FP_CHUNK_ITEMS)
  );
  const maxChunkBytes = Math.max(2048, options?.maxChunkBytes ?? SAFE_OPTIMISATION_CHUNK_BYTES);
  const maxDocBytes = Math.max(4096, options?.maxDocBytes ?? MAX_OPTIMISATION_ARCHIVE_DOC_BYTES);
  const maxChunks = Math.max(1, Math.floor(options?.maxChunks ?? MAX_OPTIMISATION_ARCHIVE_CHUNKS));

  const allRuns = summary.runs || [];
  const allFingerprints = summary.checkpoint?.testedFingerprints || [];
  const chunks: UserOptimisationChunkRecord[] = [];
  const chunkManifest: OptimisationArchiveChunkBoundary[] = [];
  let seq = 0;

  const assertChunkBudget = () => {
    if (chunks.length >= maxChunks) {
      throw new OptimisationArchiveLimitError(
        `Optimisation archive requires more than the maximum allowed ${maxChunks.toLocaleString()} chunks (${allRuns.length.toLocaleString()} runs, ${allFingerprints.length.toLocaleString()} fingerprints). Split the run or export offline JSON.`
      );
    }
  };

  // Stream runs into byte-bounded chunks without duplicating the full runs array
  for (let offset = 0, part = 0; offset < allRuns.length; part++) {
    assertChunkBudget();
    let take = Math.min(maxRunsPerChunk, allRuns.length - offset);
    let chosenSlice: OptimisationRun[] | null = null;
    const chunkId = `runs_p${String(part).padStart(3, '0')}`;

    while (take >= 1) {
      const candidateSlice = stripUndefinedForFirestore(allRuns.slice(offset, offset + take));
      const estBytes = measureUtf8JsonBytes({
        chunkId,
        chunkIndex: seq,
        chunkType: 'runs',
        count: candidateSlice.length,
        runs: candidateSlice,
      });
      if (estBytes <= maxChunkBytes) {
        chosenSlice = candidateSlice;
        break;
      }
      if (take === 1) {
        throw new OptimisationArchiveLimitError(
          `Single optimisation run at index ${offset} (${estBytes.toLocaleString()} B) exceeds the ${maxChunkBytes.toLocaleString()} B chunk storage limit.`
        );
      }
      take = Math.max(1, Math.floor(take / 2));
    }

    const slice = chosenSlice!;
    const startOffset = offset;
    const endOffset = offset + slice.length;
    const contentSha256 = computeOptimisationChunkSha256({
      chunkId,
      chunkIndex: seq,
      chunkType: 'runs',
      count: slice.length,
      runs: slice,
    });
    chunks.push({
      chunkId,
      chunkIndex: seq,
      chunkType: 'runs',
      startOffset,
      endOffset,
      count: slice.length,
      contentSha256,
      runs: slice,
    });
    chunkManifest.push({
      chunkId,
      chunkIndex: seq,
      chunkType: 'runs',
      startOffset,
      endOffset,
      count: slice.length,
      contentSha256,
    });
    seq += 1;
    offset = endOffset;
  }

  // Stream fingerprints into byte-bounded chunks without copying the whole array
  for (let offset = 0, part = 0; offset < allFingerprints.length; part++) {
    assertChunkBudget();
    let take = Math.min(maxFingerprintsPerChunk, allFingerprints.length - offset);
    let chosenSlice: string[] | null = null;
    const chunkId = `fp_p${String(part).padStart(3, '0')}`;

    while (take >= 1) {
      const candidateSlice = allFingerprints.slice(offset, offset + take);
      const estBytes = measureUtf8JsonBytes({
        chunkId,
        chunkIndex: seq,
        chunkType: 'fingerprints',
        count: candidateSlice.length,
        fingerprints: candidateSlice,
      });
      if (estBytes <= maxChunkBytes) {
        chosenSlice = candidateSlice;
        break;
      }
      if (take === 1) {
        throw new OptimisationArchiveLimitError(
          `Fingerprint entry at index ${offset} (${estBytes.toLocaleString()} B) exceeds the ${maxChunkBytes.toLocaleString()} B chunk storage limit.`
        );
      }
      take = Math.max(1, Math.floor(take / 2));
    }

    const slice = chosenSlice!;
    const startOffset = offset;
    const endOffset = offset + slice.length;
    const contentSha256 = computeOptimisationChunkSha256({
      chunkId,
      chunkIndex: seq,
      chunkType: 'fingerprints',
      count: slice.length,
      fingerprints: slice,
    });
    chunks.push({
      chunkId,
      chunkIndex: seq,
      chunkType: 'fingerprints',
      startOffset,
      endOffset,
      count: slice.length,
      contentSha256,
      fingerprints: slice,
    });
    chunkManifest.push({
      chunkId,
      chunkIndex: seq,
      chunkType: 'fingerprints',
      startOffset,
      endOffset,
      count: slice.length,
      contentSha256,
    });
    seq += 1;
    offset = endOffset;
  }

  const archiveFingerprint = buildArchiveSha256ForSummary(
    summary,
    chunkManifest,
    allRuns.length,
    allFingerprints.length
  );

  // Build manifestSummary without duplicating runs[] or testedFingerprints[] in memory/manifest
  const lightweightCheckpoint = summary.checkpoint
    ? stripUndefinedForFirestore({
        ...summary.checkpoint,
        testedFingerprints: [],
      })
    : undefined;

  const manifestSummary: OptimisationSearchSummary = stripUndefinedForFirestore({
    ...summary,
    runs: [],
    top10ByProfitToDrawdown: (summary.top10ByProfitToDrawdown || []).slice(0, 10),
    ...(lightweightCheckpoint ? { checkpoint: lightweightCheckpoint } : {}),
    archiveVersion: OPTIMISATION_ARCHIVE_VERSION,
    archiveChunkCount: chunks.length,
    archiveTotalRuns: allRuns.length,
    archiveTotalFingerprints: allFingerprints.length,
    archiveChunkManifest: chunkManifest,
    archiveComplete: true,
    archiveFingerprint,
    archiveVerified: true,
    archiveVerificationStatus: 'verified',
  });

  const manifestBytes = measureUtf8JsonBytes(manifestSummary);
  if (manifestBytes > maxDocBytes) {
    throw new OptimisationArchiveLimitError(
      `Optimisation archive manifest (${manifestBytes.toLocaleString()} B) exceeds the ${maxDocBytes.toLocaleString()} B document storage limit (${chunks.length} chunks).`
    );
  }

  return {
    manifestSummary,
    chunks,
    archiveFingerprint,
  };
}

export interface ReassembleOptimisationResult {
  summary: OptimisationSearchSummary;
  complete: boolean;
  verified: boolean;
  verificationStatus: OptimisationArchiveVerificationStatus;
  error?: string;
  missingChunkIds: string[];
  duplicateChunkIds: string[];
  corruptedChunkIds: string[];
  reorderedChunkIds: string[];
}

export function reassembleOptimisationFromCloud(params: {
  manifestSummary: OptimisationSearchSummary;
  chunks: UserOptimisationChunkRecord[];
  expectedChunkIds?: string[];
  archiveFingerprint?: string;
  archiveComplete?: boolean;
  expectedGenerationId?: string;
  strict?: boolean;
}): ReassembleOptimisationResult {
  const {
    manifestSummary,
    chunks,
    expectedChunkIds = [],
    archiveFingerprint,
    archiveComplete = true,
    expectedGenerationId,
    strict = false,
  } = params;

  const duplicateChunkIds: string[] = [];
  const seenChunkIds = new Set<string>();
  const seenChunkIndices = new Set<number>();
  const duplicateIndexChunkIds: string[] = [];
  const byId = new Map<string, UserOptimisationChunkRecord>();

  for (const ch of chunks) {
    if (!ch || typeof ch.chunkId !== 'string' || !ch.chunkId) {
      duplicateChunkIds.push('(invalid_chunk_id)');
      continue;
    }
    if (seenChunkIds.has(ch.chunkId)) {
      duplicateChunkIds.push(ch.chunkId);
      continue;
    }
    seenChunkIds.add(ch.chunkId);
    if (typeof ch.chunkIndex === 'number') {
      if (seenChunkIndices.has(ch.chunkIndex)) {
        duplicateIndexChunkIds.push(ch.chunkId);
      }
      seenChunkIndices.add(ch.chunkIndex);
    }
    byId.set(ch.chunkId, ch);
  }

  const effectiveDigest = archiveFingerprint ?? manifestSummary.archiveFingerprint;
  const isV2Signed =
    (typeof manifestSummary.archiveVersion === 'number' && manifestSummary.archiveVersion >= 2) ||
    Array.isArray(manifestSummary.archiveChunkManifest) ||
    (typeof effectiveDigest === 'string' && effectiveDigest.startsWith('sha256_'));

  // Handle interrupted partial uploads honestly
  if (!archiveComplete) {
    const missingFromExpected = expectedChunkIds.filter((id) => !byId.has(id));
    const msg = 'Archive upload or commit did not complete (archiveComplete=false).';
    if (strict) {
      throw new OptimisationArchiveIntegrityError(msg);
    }
    return {
      summary: {
        ...manifestSummary,
        runs: [],
        archiveComplete: false,
        archiveVerified: false,
        archiveVerificationStatus: 'incomplete',
        archiveVerificationError: msg,
        archiveChunkCount: byId.size,
      },
      complete: false,
      verified: false,
      verificationStatus: 'incomplete',
      error: msg,
      missingChunkIds: missingFromExpected,
      duplicateChunkIds: Array.from(new Set([...duplicateChunkIds, ...duplicateIndexChunkIds])),
      corruptedChunkIds: [],
      reorderedChunkIds: [],
    };
  }

  // Strict SHA-256 verification path for v2 archives
  if (isV2Signed) {
    const chunkManifest = manifestSummary.archiveChunkManifest;
    const corruptedChunkIds: string[] = [];
    const reorderedChunkIds: string[] = [];
    const missingChunkIds: string[] = [];
    const issues: string[] = [];

    if (!Array.isArray(chunkManifest) || typeof effectiveDigest !== 'string' || !effectiveDigest.startsWith('sha256_')) {
      issues.push('Archive v2 metadata is missing archiveChunkManifest or SHA-256 digest.');
    }

    if (duplicateChunkIds.length > 0) {
      issues.push(`Duplicate chunk ID(s) detected: ${duplicateChunkIds.join(', ')}.`);
    }
    if (duplicateIndexChunkIds.length > 0) {
      issues.push(`Duplicate chunkIndex sequence detected on chunk(s): ${duplicateIndexChunkIds.join(', ')}.`);
    }

    const restoredRuns: OptimisationRun[] = [];
    const restoredFingerprints: string[] = [];

    if (Array.isArray(chunkManifest)) {
      if (
        typeof manifestSummary.archiveChunkCount === 'number' &&
        manifestSummary.archiveChunkCount !== chunkManifest.length
      ) {
        issues.push(
          `Manifest chunkCount (${manifestSummary.archiveChunkCount}) does not match archiveChunkManifest length (${chunkManifest.length}).`
        );
      }

      if (expectedChunkIds.length > 0) {
        if (
          expectedChunkIds.length !== chunkManifest.length ||
          expectedChunkIds.some((id, idx) => chunkManifest[idx]?.chunkId !== id)
        ) {
          reorderedChunkIds.push(
            ...expectedChunkIds.filter((id, idx) => chunkManifest[idx]?.chunkId !== id)
          );
          issues.push('Top-level chunkIds list does not match manifest chunk ordering.');
        }
      }

      const expectedIdSet = new Set(chunkManifest.map((m) => m.chunkId));
      for (const id of byId.keys()) {
        if (!expectedIdSet.has(id)) {
          corruptedChunkIds.push(id);
          issues.push(`Unexpected extra chunk "${id}" not declared in archive manifest.`);
        }
      }

      let expectedRunOffset = 0;
      let expectedFpOffset = 0;

      for (let idx = 0; idx < chunkManifest.length; idx++) {
        const entry = chunkManifest[idx];
        const ch = byId.get(entry.chunkId);
        if (!ch) {
          missingChunkIds.push(entry.chunkId);
          continue;
        }

        if (entry.chunkIndex !== idx || ch.chunkIndex !== entry.chunkIndex) {
          reorderedChunkIds.push(entry.chunkId);
        }

        if (
          expectedGenerationId &&
          typeof ch.generationId === 'string' &&
          ch.generationId.length > 0 &&
          ch.generationId !== expectedGenerationId
        ) {
          corruptedChunkIds.push(entry.chunkId);
          issues.push(
            `Chunk "${entry.chunkId}" belongs to mismatched generation "${ch.generationId}" (expected "${expectedGenerationId}").`
          );
          continue;
        }

        if (ch.chunkType !== entry.chunkType || ch.count !== entry.count) {
          corruptedChunkIds.push(entry.chunkId);
          continue;
        }

        if (entry.chunkType === 'runs') {
          if (
            entry.startOffset !== expectedRunOffset ||
            entry.endOffset !== expectedRunOffset + entry.count ||
            !Array.isArray(ch.runs) ||
            ch.runs.length !== entry.count
          ) {
            corruptedChunkIds.push(entry.chunkId);
            continue;
          }
          expectedRunOffset = entry.endOffset;
        } else {
          if (
            entry.startOffset !== expectedFpOffset ||
            entry.endOffset !== expectedFpOffset + entry.count ||
            !Array.isArray(ch.fingerprints) ||
            ch.fingerprints.length !== entry.count
          ) {
            corruptedChunkIds.push(entry.chunkId);
            continue;
          }
          expectedFpOffset = entry.endOffset;
        }

        const computedChunkHash = computeOptimisationChunkSha256({
          chunkId: ch.chunkId,
          chunkIndex: ch.chunkIndex,
          chunkType: ch.chunkType,
          count: ch.count,
          runs: ch.runs,
          fingerprints: ch.fingerprints,
        });

        if (
          computedChunkHash !== entry.contentSha256 ||
          (typeof ch.contentSha256 === 'string' && ch.contentSha256 !== entry.contentSha256)
        ) {
          corruptedChunkIds.push(entry.chunkId);
          continue;
        }

        if (ch.chunkType === 'runs' && ch.runs) {
          restoredRuns.push(...ch.runs);
        } else if (ch.chunkType === 'fingerprints' && ch.fingerprints) {
          restoredFingerprints.push(...ch.fingerprints);
        }
      }

      if (missingChunkIds.length > 0) {
        issues.push(`Missing archive chunk(s): ${missingChunkIds.join(', ')}.`);
      }
      if (reorderedChunkIds.length > 0) {
        issues.push(`Reordered or out-of-sequence chunk(s): ${Array.from(new Set(reorderedChunkIds)).join(', ')}.`);
      }
      if (corruptedChunkIds.length > 0) {
        issues.push(`Corrupted chunk payload(s): ${Array.from(new Set(corruptedChunkIds)).join(', ')}.`);
      }

      if (
        typeof manifestSummary.archiveTotalRuns === 'number' &&
        expectedRunOffset !== manifestSummary.archiveTotalRuns
      ) {
        issues.push(
          `Reconstructed runs count (${expectedRunOffset}) does not match archiveTotalRuns (${manifestSummary.archiveTotalRuns}).`
        );
      }
      if (
        typeof manifestSummary.archiveTotalFingerprints === 'number' &&
        expectedFpOffset !== manifestSummary.archiveTotalFingerprints
      ) {
        issues.push(
          `Reconstructed fingerprint count (${expectedFpOffset}) does not match archiveTotalFingerprints (${manifestSummary.archiveTotalFingerprints}).`
        );
      }

      if (issues.length === 0 && typeof effectiveDigest === 'string') {
        const expectedArchiveSha = buildArchiveSha256ForSummary(
          manifestSummary,
          chunkManifest,
          restoredRuns.length,
          restoredFingerprints.length
        );
        if (expectedArchiveSha !== effectiveDigest) {
          issues.push(
            `Archive SHA-256 manifest digest mismatch (expected ${effectiveDigest}, computed ${expectedArchiveSha}).`
          );
        }
      }
    }

    let restoredCheckpoint = manifestSummary.checkpoint
      ? {
          ...manifestSummary.checkpoint,
          testedFingerprints: restoredFingerprints,
        }
      : undefined;

    if (issues.length === 0 && restoredCheckpoint) {
      const cpCheck = validateAndMigrateCheckpoint(restoredCheckpoint);
      if (!cpCheck.valid || !cpCheck.checkpoint) {
        issues.push(cpCheck.reason || 'Reassembled checkpoint failed integrity validation.');
      } else {
        restoredCheckpoint = cpCheck.checkpoint;
      }
    }

    const dedupedDupes = Array.from(new Set([...duplicateChunkIds, ...duplicateIndexChunkIds]));
    const dedupedCorrupt = Array.from(new Set(corruptedChunkIds));
    const dedupedReordered = Array.from(new Set(reorderedChunkIds));

    if (issues.length > 0) {
      const error = issues.join(' ');
      if (strict) {
        throw new OptimisationArchiveIntegrityError(error);
      }
      return {
        summary: {
          ...manifestSummary,
          runs: [],
          ...(restoredCheckpoint
            ? { checkpoint: { ...restoredCheckpoint, testedFingerprints: [] } }
            : {}),
          archiveComplete: false,
          archiveVerified: false,
          archiveVerificationStatus: 'corrupt',
          archiveVerificationError: error,
          archiveChunkCount: byId.size,
        },
        complete: false,
        verified: false,
        verificationStatus: 'corrupt',
        error,
        missingChunkIds,
        duplicateChunkIds: dedupedDupes,
        corruptedChunkIds: dedupedCorrupt,
        reorderedChunkIds: dedupedReordered,
      };
    }

    return {
      summary: {
        ...manifestSummary,
        runs: restoredRuns,
        ...(restoredCheckpoint ? { checkpoint: restoredCheckpoint } : {}),
        ...(expectedGenerationId ? { archiveGenerationId: expectedGenerationId } : {}),
        archiveComplete: true,
        archiveVerified: true,
        archiveVerificationStatus: 'verified',
        archiveChunkCount: chunkManifest!.length,
      },
      complete: true,
      verified: true,
      verificationStatus: 'verified',
      missingChunkIds: [],
      duplicateChunkIds: [],
      corruptedChunkIds: [],
      reorderedChunkIds: [],
    };
  }

  // Legacy unverified archive compatibility path (NEVER falsely marked verified)
  const missingChunkIds = expectedChunkIds.filter((id) => !byId.has(id));
  const sortedChunks = Array.from(byId.values()).sort(
    (a, b) => a.chunkIndex - b.chunkIndex || a.chunkId.localeCompare(b.chunkId)
  );

  const reorderedChunkIds: string[] = [];
  for (let i = 0; i < sortedChunks.length; i++) {
    if (sortedChunks[i].chunkIndex !== i) {
      reorderedChunkIds.push(sortedChunks[i].chunkId);
    }
  }
  if (expectedChunkIds.length > 0 && sortedChunks.length === expectedChunkIds.length) {
    for (let i = 0; i < expectedChunkIds.length; i++) {
      if (sortedChunks[i].chunkId !== expectedChunkIds[i]) {
        reorderedChunkIds.push(sortedChunks[i].chunkId);
      }
    }
  }

  const restoredRuns: OptimisationRun[] = [];
  const restoredFingerprints: string[] = [];
  for (const ch of sortedChunks) {
    if (ch.chunkType === 'runs' && Array.isArray(ch.runs)) {
      restoredRuns.push(...ch.runs);
    } else if (ch.chunkType === 'fingerprints' && Array.isArray(ch.fingerprints)) {
      restoredFingerprints.push(...ch.fingerprints);
    }
  }

  const dedupedDupes = Array.from(new Set([...duplicateChunkIds, ...duplicateIndexChunkIds]));
  const dedupedReordered = Array.from(new Set(reorderedChunkIds));
  const hasDefect =
    missingChunkIds.length > 0 || dedupedDupes.length > 0 || dedupedReordered.length > 0;

  if (hasDefect) {
    const msg = [
      missingChunkIds.length > 0 ? `Missing legacy chunk(s): ${missingChunkIds.join(', ')}.` : '',
      dedupedDupes.length > 0 ? `Duplicate legacy chunk(s): ${dedupedDupes.join(', ')}.` : '',
      dedupedReordered.length > 0 ? `Reordered legacy chunk(s): ${dedupedReordered.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' ');
    if (strict) {
      throw new OptimisationArchiveIntegrityError(msg);
    }
    return {
      summary: {
        ...manifestSummary,
        runs: [],
        archiveComplete: false,
        archiveVerified: false,
        archiveVerificationStatus: 'corrupt',
        archiveVerificationError: msg,
        archiveChunkCount: sortedChunks.length,
      },
      complete: false,
      verified: false,
      verificationStatus: 'corrupt',
      error: msg,
      missingChunkIds,
      duplicateChunkIds: dedupedDupes,
      corruptedChunkIds: [],
      reorderedChunkIds: dedupedReordered,
    };
  }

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
      archiveComplete: true,
      archiveVerified: false,
      archiveVerificationStatus: 'unverified_legacy',
      archiveChunkCount: sortedChunks.length,
    },
    complete: true,
    verified: false,
    verificationStatus: 'unverified_legacy',
    missingChunkIds: [],
    duplicateChunkIds: [],
    corruptedChunkIds: [],
    reorderedChunkIds: [],
  };
}

