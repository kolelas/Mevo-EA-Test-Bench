import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { computeCloudChunksSha256, computeTicksSha256, sha256HexSync } from './contentHash';
import { computeTicksFingerprint, parseCsvTicks, validateAndNormalizeTicks } from './marketData';
import { chunkTicksColumnar } from './tickArchive';
import type { TickRecord } from '../types/quant';

function makeSeries(internalMidOffset = 0, volumeOverride = 1.5, lastOverride?: number): TickRecord[] {
  const baseTs = Date.UTC(2026, 4, 1, 10, 0, 0);
  const rows: { offsetSec: number; bid: number; ask: number; vol: number }[] = [
    { offsetSec: 0, bid: 1.1, ask: 1.1002, vol: 1.0 },
    { offsetSec: 60, bid: 1.101 + internalMidOffset, ask: 1.1012 + internalMidOffset, vol: volumeOverride },
    { offsetSec: 120, bid: 1.102, ask: 1.1022, vol: 1.5 },
    { offsetSec: 180, bid: 1.1015, ask: 1.1017, vol: 1.2 },
    { offsetSec: 240, bid: 1.103, ask: 1.1032, vol: 2.0 },
  ];
  return rows.map((r, idx) => ({
    timestampUtc: baseTs + r.offsetSec * 1000,
    symbol: 'EURUSD',
    bid: Number(r.bid.toFixed(5)),
    ask: Number(r.ask.toFixed(5)),
    ...(typeof lastOverride === 'number' && idx === 2 ? { last: lastOverride } : {}),
    volume: r.vol,
    flags: 'BID_ASK',
    quoteProvenance: 'authentic_bid_ask',
    source: 'Test Feed',
    qualityStatus: 'valid',
  }));
}

test('sha256HexSync matches standard NIST / Node crypto FIPS 180-4 SHA-256 vectors', () => {
  assert.equal(
    sha256HexSync('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
  const multiBlockInput = 'EURUSD|1777629600000|1.10000|1.10020|2.5|'.repeat(12) + 'µ-UTF8-β';
  const expected = crypto.createHash('sha256').update(multiBlockInput, 'utf8').digest('hex');
  assert.equal(sha256HexSync(multiBlockInput), expected);
});

test('Content fingerprints distinguish datasets with identical symbol, tick count, and endpoints when internal prices differ', () => {
  const baseline = makeSeries(0);
  const modifiedInternalPrice = makeSeries(0.0025);
  const modifiedInternalVolume = makeSeries(0, 9.5);
  const modifiedInternalLast = makeSeries(0, 1.5, 1.1021);

  // Confirm identical symbol, tick count, first/last timestamps, and first/last quotes
  assert.equal(baseline.length, modifiedInternalPrice.length);
  assert.equal(baseline[0].symbol, modifiedInternalPrice[0].symbol);
  assert.equal(baseline[0].timestampUtc, modifiedInternalPrice[0].timestampUtc);
  assert.equal(baseline[0].bid, modifiedInternalPrice[0].bid);
  assert.equal(
    baseline[baseline.length - 1].timestampUtc,
    modifiedInternalPrice[modifiedInternalPrice.length - 1].timestampUtc
  );
  assert.equal(
    baseline[baseline.length - 1].ask,
    modifiedInternalPrice[modifiedInternalPrice.length - 1].ask
  );

  const fpBase = computeTicksFingerprint(baseline);
  const fpPrice = computeTicksFingerprint(modifiedInternalPrice);
  const fpVol = computeTicksFingerprint(modifiedInternalVolume);
  const fpLast = computeTicksFingerprint(modifiedInternalLast);

  assert.match(fpBase, /^[0-9a-f]{64}$/);
  assert.notEqual(fpBase, fpPrice);
  assert.notEqual(fpBase, fpVol);
  assert.notEqual(fpBase, fpLast);
  assert.notEqual(fpPrice, fpVol);

  // Cloud chunk SHA-256 fingerprint also distinguishes internal price changes
  const chunksBase = chunkTicksColumnar({
    symbol: 'EURUSD',
    source: 'Test Feed',
    ticks: baseline,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
  }).chunks;
  const chunksDiffPrice = chunkTicksColumnar({
    symbol: 'EURUSD',
    source: 'Test Feed',
    ticks: modifiedInternalPrice,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
  }).chunks;
  const chunksWithLast = chunkTicksColumnar({
    symbol: 'EURUSD',
    source: 'Test Feed',
    ticks: modifiedInternalLast,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
    includeLastPrices: true,
  }).chunks;

  const cloudFpBase = computeCloudChunksSha256({
    symbol: 'EURUSD',
    quoteProvenance: 'authentic_bid_ask',
    chunks: chunksBase,
  });
  const cloudFpDiffPrice = computeCloudChunksSha256({
    symbol: 'EURUSD',
    quoteProvenance: 'authentic_bid_ask',
    chunks: chunksDiffPrice,
  });
  const cloudFpWithLast = computeCloudChunksSha256({
    symbol: 'EURUSD',
    quoteProvenance: 'authentic_bid_ask',
    chunks: chunksWithLast,
  });

  assert.match(cloudFpBase, /^[0-9a-f]{64}$/);
  assert.notEqual(cloudFpBase, cloudFpDiffPrice);
  assert.notEqual(cloudFpBase, cloudFpWithLast);
});

test('Identical normalized dataset content produces identical SHA-256 fingerprints regardless of input row order', () => {
  const orderedCsv = [
    '2026-09-01T00:00:00Z,1.08500,1.08520,1.08510,2.5',
    '2026-09-01T00:01:00Z,1.08530,1.08550,1.08540,3.0',
    '2026-09-01T00:02:00Z,1.08510,1.08530,1.08520,1.5',
  ].join('\n');

  const shuffledCsv = [
    '2026-09-01T00:02:00Z,1.08510,1.08530,1.08520,1.5',
    '2026-09-01T00:00:00Z,1.08500,1.08520,1.08510,2.5',
    '2026-09-01T00:01:00Z,1.08530,1.08550,1.08540,3.0',
  ].join('\n');

  const resOrdered = parseCsvTicks(orderedCsv, 'EURUSD', 'Feed A');
  const resShuffled = parseCsvTicks(shuffledCsv, 'EURUSD', 'Feed B');
  assert.equal(resOrdered.fingerprint, resShuffled.fingerprint);
  assert.equal(computeTicksSha256(resOrdered.ticks), resOrdered.fingerprint);

  const revalidated = validateAndNormalizeTicks(resOrdered.ticks.slice().reverse());
  assert.equal(revalidated.fingerprint, resOrdered.fingerprint);

  const chunksA = chunkTicksColumnar({
    symbol: 'EURUSD',
    source: 'Feed A',
    ticks: resOrdered.ticks,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
    includeLastPrices: true,
  }).chunks;
  const chunksB = chunkTicksColumnar({
    symbol: 'EURUSD',
    source: 'Feed B',
    ticks: resShuffled.ticks,
    published: false,
    partitionBy: 'day',
    quoteProvenance: 'authentic_bid_ask',
    includeLastPrices: true,
  }).chunks;

  assert.equal(
    computeCloudChunksSha256({ symbol: 'EURUSD', quoteProvenance: 'authentic_bid_ask', chunks: chunksA }),
    computeCloudChunksSha256({ symbol: 'EURUSD', quoteProvenance: 'authentic_bid_ask', chunks: chunksB })
  );
});
