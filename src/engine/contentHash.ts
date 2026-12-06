/**
 * Pure TypeScript FIPS 180-4 SHA-256 implementation for deterministic,
 * synchronous content fingerprinting across both Browser and Node.js runtimes.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256HexSync(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  // Pad to multiple of 64 bytes: 1 byte (0x80) + k zero bytes + 8-byte big-endian length
  const totalLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(utf8);
  padded[utf8.length] = 0x80;

  const dv = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  dv.setUint32(totalLen - 8, highBits, false);
  dv.setUint32(totalLen - 4, lowBits, false);

  const h = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += h[i].toString(16).padStart(8, '0');
  }
  return hex;
}

export interface HashableTick {
  symbol: string;
  timestampUtc: number;
  bid: number;
  ask: number;
  volume: number;
  last?: number;
  flags?: string;
  quoteProvenance?: string;
}

export function computeTicksSha256(ticks: HashableTick[]): string {
  const parts: string[] = [`v1|n=${ticks.length}`];
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    parts.push(
      `${t.symbol}|${t.timestampUtc}|${t.bid}|${t.ask}|${t.last ?? ''}|${t.volume}|${t.flags ?? ''}|${t.quoteProvenance ?? ''}`
    );
  }
  return sha256HexSync(parts.join('\n'));
}

export interface HashableCloudChunk {
  chunkId: string;
  quoteProvenance?: string;
  flags?: string;
  t: number[];
  b: number[];
  a: number[];
  v: number[];
  l?: number[];
}

export function computeCloudChunksSha256(params: {
  symbol: string;
  quoteProvenance?: string;
  chunks: HashableCloudChunk[];
}): string {
  const { symbol, quoteProvenance, chunks } = params;
  const parts: string[] = [
    `v1|sym=${symbol}|qp=${quoteProvenance ?? ''}|chunks=${chunks.length}`,
  ];
  for (const ch of chunks) {
    const hasL = Array.isArray(ch.l);
    parts.push(
      `ch=${ch.chunkId}|qp=${ch.quoteProvenance ?? ''}|f=${ch.flags ?? ''}|c=${ch.t.length}|hasL=${hasL ? 1 : 0}`
    );
    for (let i = 0; i < ch.t.length; i++) {
      parts.push(
        `${ch.t[i]}|${ch.b[i]}|${ch.a[i]}|${ch.v[i]}|${hasL ? ch.l![i] : ''}`
      );
    }
  }
  return sha256HexSync(parts.join('\n'));
}

/**
 * Deterministic canonical JSON serialization:
 * - Recursively sorts plain-object keys lexicographically.
 * - Omits `undefined` object properties and normalizes `undefined`/non-finite array slots to `null`.
 * - Normalizes `-0` to `0` so equivalent structures always yield identical bytes.
 */
export function canonicalJsonStringify(value: unknown, seen = new Set<object>()): string {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) return 'null';
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'bigint') return JSON.stringify(String(value));
  if (t === 'string') return JSON.stringify(value);
  if (t === 'function' || t === 'symbol') return 'null';

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error('Cannot canonicalize circular array structure.');
    }
    seen.add(value);
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalJsonStringify(item, seen)
    );
    seen.delete(value);
    return `[${items.join(',')}]`;
  }

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? JSON.stringify(value.toISOString()) : 'null';
  }

  const obj = value as Record<string, unknown>;
  if (seen.has(obj)) {
    throw new Error('Cannot canonicalize circular object structure.');
  }
  seen.add(obj);
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(val, seen)}`);
  }
  seen.delete(obj);
  return `{${entries.join(',')}}`;
}

export interface OptimisationArchiveDigestChunkEntry {
  chunkId: string;
  chunkIndex: number;
  chunkType: 'runs' | 'fingerprints';
  startOffset: number;
  endOffset: number;
  count: number;
  contentSha256: string;
}

export function computeOptimisationChunkSha256(params: {
  chunkId: string;
  chunkIndex: number;
  chunkType: 'runs' | 'fingerprints';
  count: number;
  runs?: unknown[];
  fingerprints?: string[];
}): string {
  const payload = canonicalJsonStringify({
    schema: 'mevo_opt_chunk_v2',
    chunkId: params.chunkId,
    chunkIndex: params.chunkIndex,
    chunkType: params.chunkType,
    count: params.count,
    data: params.chunkType === 'runs' ? params.runs || [] : params.fingerprints || [],
  });
  return sha256HexSync(payload);
}

export interface OptimisationArchiveSha256Input {
  archiveVersion: number;
  testRunId?: string;
  strategyId?: string;
  strategyName?: string;
  symbol?: string;
  timeframe?: string;
  dateFrom?: string;
  dateTo?: string;
  algorithm: string;
  criterion: string;
  searchMode?: string;
  loopStatus?: string;
  totalPlanned: number;
  totalExecuted: number;
  totalConfigurationSpaceBig?: string;
  remainingCombinations?: number;
  cursorIndexBig?: string;
  checkpointIntegrityHash?: string;
  totalRuns: number;
  totalFingerprints: number;
  chunkManifest: OptimisationArchiveDigestChunkEntry[];
}

export function computeOptimisationArchiveSha256(
  input: OptimisationArchiveSha256Input
): string {
  const canonical = canonicalJsonStringify({
    schema: 'mevo_opt_archive_manifest_v2',
    archiveVersion: input.archiveVersion,
    metadata: {
      testRunId: input.testRunId || '',
      strategyId: input.strategyId || '',
      strategyName: input.strategyName || '',
      symbol: input.symbol || '',
      timeframe: input.timeframe || '',
      dateFrom: input.dateFrom || '',
      dateTo: input.dateTo || '',
      algorithm: input.algorithm,
      criterion: input.criterion,
      searchMode: input.searchMode || '',
      loopStatus: input.loopStatus || '',
      totalPlanned: input.totalPlanned,
      totalExecuted: input.totalExecuted,
      totalConfigurationSpaceBig: input.totalConfigurationSpaceBig || '',
      remainingCombinations: input.remainingCombinations ?? 0,
      cursorIndexBig: input.cursorIndexBig || '0',
      checkpointIntegrityHash: input.checkpointIntegrityHash || '',
      totalRuns: input.totalRuns,
      totalFingerprints: input.totalFingerprints,
    },
    chunkCount: input.chunkManifest.length,
    chunkOrder: input.chunkManifest.map((c) => c.chunkId),
    chunks: input.chunkManifest.map((c) => ({
      chunkId: c.chunkId,
      chunkIndex: c.chunkIndex,
      chunkType: c.chunkType,
      startOffset: c.startOffset,
      endOffset: c.endOffset,
      count: c.count,
      contentSha256: c.contentSha256,
    })),
  });
  return `sha256_${sha256HexSync(canonical)}`;
}

