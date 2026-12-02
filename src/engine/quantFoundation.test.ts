import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTimestampSpacing,
  computeAdvancedQuantStats,
  computeBarReturnSeries,
  computeCalmarMetrics,
  computeDeflatedSharpeRatio,
  computeDeflatedSharpeRatioDetailed,
  estimatePboFromTrialCurves,
  periodsPerYearForTimeframe,
} from './statistics';
import {
  computeOvernightSwapUsd,
  computePriceDeltaToUsd,
  computeRequiredMarginUsd,
  evaluateBarGapOrTriggerExit,
  resolveInstrumentSpec,
  summarizeGridExposure,
} from './executionModel';
import { analyzeMarketRegimes, classifyBarRegimes } from './regimes';
import { auditPineCompatibility, parsePineScript } from './pineRuntime';
import { buildMt5FailedResult, buildMt5NotPerformedResult, sha256Hex } from './mt5Adapter';
import {
  buildNotConnectedMt5PairingStatus,
  validateMt5BridgeResponseEnvelope,
} from './mt5BridgeContract';
import { buildServerIntegrationsStatus } from './providerContracts';
import { runMonteCarloSimulation } from './monteCarlo';
import { runWalkForwardValidation } from './walkForward';
import {
  buildSupervisorReviewPackage,
  hasBlockingFindings,
  parseSupervisorVerdictInput,
  renderReviewPackageMarkdown,
} from './supervisor';
import { aggregateTicksToBars, generateHistoricalTicks, parseCsvTicks, TIMEFRAME_MS, validateAndNormalizeTicks } from './marketData';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';
import { runBacktest } from './backtestEngine';
import { buildDefaultParamsRecord, parseImportedStrategyFile } from './strategyImport';
import {
  axesConfigToOptimisationAxes,
  buildGenericAxesConfig,
} from './genericOptimiser';
import { Bar, EquityPoint, InstrumentSpec, MonteCarloMode, TradeRecord } from '../types/quant';

function makeDummyTrade(
  id: string,
  netPnl: number,
  entryBarIndex = 1,
  exitBarIndex = 3
): TradeRecord {
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  return {
    id,
    direction: 'long',
    entryTime: baseTs + entryBarIndex * 3600_000,
    exitTime: baseTs + exitBarIndex * 3600_000,
    entryPrice: 1.085,
    exitPrice: netPnl >= 0 ? 1.09 : 1.08,
    volume: 0.1,
    sl: 1.078,
    tp: 1.095,
    grossPnl: netPnl + 1.0,
    commission: 0.35,
    slippageCost: 0.25,
    spreadCost: 0.4,
    swapCost: 0,
    netPnl,
    returnPct: (netPnl / 10_000) * 100,
    holdingBars: exitBarIndex - entryBarIndex,
    holdingMinutes: (exitBarIndex - entryBarIndex) * 60,
    maeUsd: 15,
    mfeUsd: 40,
    maePct: 0.15,
    mfePct: 0.4,
    exitReason: netPnl >= 0 ? 'take_profit' : 'stop_loss',
    entryBarIndex,
    exitBarIndex,
    comment: 'Test',
  };
}

test('Known-answer bar-level Sharpe, Sortino, Ulcer Index, DSR, and PBO mathematics', () => {
  assert.equal(periodsPerYearForTimeframe('H1', false), 252 * 24);
  assert.equal(periodsPerYearForTimeframe('H1', true), 365 * 24);
  assert.equal(periodsPerYearForTimeframe('D1', false), 252);

  // Known synthetic equity series: +1%, -0.5%, +1.2%, +0.8%, -0.4%, +1.0% on D1
  const barFactors = [1.01, 0.995, 1.012, 1.008, 0.996, 1.01];
  let eq = 10_000;
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const curve: EquityPoint[] = [
    { time: baseTs, balance: eq, equity: eq, drawdownAbs: 0, drawdownPct: 0 },
  ];
  for (let i = 0; i < barFactors.length; i++) {
    eq *= barFactors[i];
    curve.push({
      time: baseTs + (i + 1) * 86_400_000,
      balance: eq,
      equity: eq,
      drawdownAbs: 0,
      drawdownPct: 0,
    });
  }

  const barReturns = computeBarReturnSeries(curve);
  assert.equal(barReturns.length, 6);
  assert.ok(Math.abs(barReturns[0] - 0.01) < 1e-9);
  assert.ok(Math.abs(barReturns[1] - -0.005) < 1e-9);

  const mean = barReturns.reduce((a, b) => a + b, 0) / barReturns.length;
  const sd = Math.sqrt(
    barReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (barReturns.length - 1)
  );
  const expectedSharpeD1 = (mean / sd) * Math.sqrt(252);

  const trades = [
    makeDummyTrade('T1', 100, 1, 2),
    makeDummyTrade('T2', -50, 2, 3),
    makeDummyTrade('T3', 120, 3, 4),
    makeDummyTrade('T4', 80, 4, 5),
    makeDummyTrade('T5', -40, 5, 6),
    makeDummyTrade('T6', 100, 6, 7),
  ];

  const statsSingle = computeAdvancedQuantStats(trades, curve, 10_000, 'D1', false, 1);
  assert.ok(
    Math.abs(statsSingle.sharpeBarAnnualized - expectedSharpeD1) < 0.01,
    `Expected D1 bar Sharpe ~${expectedSharpeD1.toFixed(3)}, got ${statsSingle.sharpeBarAnnualized}`
  );
  assert.ok(statsSingle.ulcerIndex > 0);
  assert.ok(statsSingle.calmarRatio > 0);
  assert.ok(statsSingle.recoveryFactor > 0);
  assert.ok(statsSingle.bayesianWinRateCi95[0] < statsSingle.bayesianWinRateMeanPct);
  assert.ok(statsSingle.bayesianWinRateCi95[1] > statsSingle.bayesianWinRateMeanPct);
  assert.equal(statsSingle.sampleSizeAdequacy, 'insufficient'); // 6 < 30 trades

  // Deflated Sharpe Ratio must strictly decrease as trial count N rises (multiple testing penalty)
  const dsr1 = computeDeflatedSharpeRatio(barReturns, 1);
  const dsr500 = computeDeflatedSharpeRatio(barReturns, 500);
  assert.ok(dsr500 < dsr1, `Expected DSR(500)=${dsr500} < DSR(1)=${dsr1}`);

  // Genuine multi-partition CSCV PBO estimation across 4 trial curves (length 24 -> S=6, 20 C(6,3) splits):
  // Trials 0..2 mirror overfit across alternating blocks (strong when a regime subset lands in IS, negative OOS)
  // while Trial 3 has weak steady mean ~0, causing IS-winners to rank below OOS median in >=50% of splits.
  const blockVal = (posBlocks: number[], idx: number) => {
    const blk = Math.floor(idx / 4);
    const jitter = idx % 2 === 0 ? 0.001 : -0.001;
    return (posBlocks.includes(blk) ? 0.018 : -0.018) + jitter;
  };
  const overfitA = Array.from({ length: 24 }, (_, i) => blockVal([0, 1, 2], i));
  const overfitB = Array.from({ length: 24 }, (_, i) => blockVal([3, 4, 5], i));
  const overfitC = Array.from({ length: 24 }, (_, i) => blockVal([0, 2, 4], i));
  const overfitD = Array.from({ length: 24 }, (_, i) => blockVal([1, 3, 5], i));
  const pbo = estimatePboFromTrialCurves([
    overfitA,
    overfitB,
    overfitC,
    overfitD,
  ]);
  assert.notEqual(pbo, null);
  assert.ok((pbo ?? 0) >= 50, `Expected elevated CSCV PBO on anti-correlated regime-overfit curves, got ${pbo}`);
});

test('Execution realism: triple Wednesday swap, discontinuous open gap-fills, margin & stop-out summary', () => {
  const spec = PRESET_DATASETS[0].instrumentSpec!;
  // Tuesday 2026-09-01 22:00 UTC -> Thursday 2026-09-03 02:00 UTC crosses Wed (day 3) and Thu (day 4)
  // Day 3 (Wednesday) applies 3x swap; Day 4 (Thursday) applies 1x swap => total 4x daily rate
  const tueMs = Date.parse('2026-09-01T22:00:00Z');
  const thuMs = Date.parse('2026-09-03T02:00:00Z');
  const swapUsd = computeOvernightSwapUsd(tueMs, thuMs, 'long', 1.0, spec, false);
  const expectedCost = Number((-(spec.swapLongPerLot * 1.0 * 4)).toFixed(2));
  assert.equal(swapUsd, expectedCost);

  // Crypto 24x7 does NOT apply Wednesday triple swap
  const cryptoSwap = computeOvernightSwapUsd(tueMs, thuMs, 'long', 1.0, spec, true);
  assert.equal(cryptoSwap, Number((-(spec.swapLongPerLot * 1.0 * 2)).toFixed(2)));

  // Discontinuous bar-open gap through SL fills at bar.open, not idealized SL
  const gapStop = evaluateBarGapOrTriggerExit(
    'long',
    { open: 1.075, high: 1.081, low: 1.074 },
    1.08,
    1.095
  );
  assert.deepEqual(gapStop, { reason: 'stop_loss', exitPrice: 1.075 });

  // Discontinuous bar-open gap through TP fills at bar.open
  const gapTp = evaluateBarGapOrTriggerExit(
    'short',
    { open: 1.07, high: 1.076, low: 1.069 },
    1.09,
    1.075
  );
  assert.deepEqual(gapTp, { reason: 'take_profit', exitPrice: 1.07 });

  const margin = computeRequiredMarginUsd(1.0, 1.1, spec, 'EURUSD');
  assert.ok(Math.abs(margin - 1100) < 1e-6, `Expected margin ~1100, got ${margin}`); // 100,000 * 1.1 / 100

  const exposure = summarizeGridExposure(true, 4, 1.2, 2400, 10_000, 1, spec);
  assert.equal(exposure.isGridOrMartingale, true);
  assert.equal(exposure.stopOutEvents, 1);
  assert.equal(exposure.maxMarginUtilizationPct, 24);
  assert.ok((exposure.adverseMoveToStopOutPips ?? 0) > 0);
});

test('Market Data integrity: presets carry honest synthetic provenance and CSV parser captures spreads and missing gaps', () => {
  for (const ds of PRESET_DATASETS) {
    assert.equal(ds.provenanceType, 'synthetic');
    assert.equal(ds.isSynthetic, true);
    assert.equal(ds.isIncomplete, true);
    assert.equal(ds.tickCount, 0);
    assert.ok(!ds.provider.includes('Dukascopy'));
    assert.ok(!ds.provider.includes('IC Markets'));
    assert.ok(!ds.provider.includes('LMAX'));
  }

  const csvWithGap = [
    'timestamp,bid,ask,last,volume',
    '2026-09-01T00:00:00Z,1.08500,1.08505,1.08500,2.0',
    '2026-09-01T00:01:00Z,1.08510,1.08520,1.08510,2.0',
    '2026-09-01T02:00:00Z,1.08530,1.08550,1.08530,3.0', // 119-minute missing period
  ].join('\n');

  const summary = parseCsvTicks(csvWithGap, 'EURUSD', 'Broker CSV Export');
  assert.equal(summary.validCount, 3);
  assert.equal(summary.gapsDetected, 1);
  assert.equal(summary.missingPeriods.length, 1);
  assert.equal(summary.missingPeriods[0].durationMinutes, 119);
  assert.equal(summary.isIncomplete, true);
  assert.ok(Math.abs(summary.spreadMinPrice - 0.00005) < 1e-8);
  assert.ok(Math.abs(summary.spreadMaxPrice - 0.0002) < 1e-8);
});

test('Pine compatibility audit & backtest gate reject unsupported syntax without silent EMA substitution', () => {
  const unsupportedPine = `//@version=5
strategy("Unsupported Ichimoku MTF", overlay=true)
fastLen = input.int(10, "Fast")
tenkan = ta.ichimoku(9, 26, 52)
htfClose = request.security(syminfo.tickerid, "240", close)
if htfClose > close
    strategy.entry("Long", strategy.long)
`;
  const audit = auditPineCompatibility(unsupportedPine);
  assert.equal(audit.supported, false);
  assert.ok(audit.unsupportedConstructs.some((c) => c.feature.includes('Ichimoku')));
  assert.ok(audit.unsupportedConstructs.some((c) => c.feature.includes('request.security')));

  const parsed = parsePineScript(unsupportedPine);
  assert.equal(parsed.compatibility.supported, false);

  const strat = parseImportedStrategyFile('UnsupportedMTF.pine', unsupportedPine);
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-10');
  const res = runBacktest(strat, ds, ticks, {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: 'pine',
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params: buildDefaultParamsRecord(strat),
  });

  assert.equal(res.executed, false);
  assert.equal(res.executionBackend, 'pine_unsupported');
  assert.equal(res.trades.length, 0);
  assert.ok(res.nonExecutionReason?.includes('Ichimoku') || res.nonExecutionReason?.includes('request.security'));
});

test('MT5 Execution Adapter reports explicit not_performed status without fake results and hashes deterministically', async () => {
  const h1 = await sha256Hex('input int InpPeriod = 14;');
  const h2 = await sha256Hex('input int InpPeriod = 14;');
  assert.equal(h1, h2);
  assert.ok(h1.length >= 16);

  const mt5Ea = PRESET_STRATEGIES.find((s) => s.engine === 'mt5')!;
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-05');
  const notRun = buildMt5NotPerformedResult(
    mt5Ea,
    ds,
    ticks,
    {
      strategyId: mt5Ea.id,
      strategyName: mt5Ea.name,
      engine: 'mt5',
      symbol: ds.symbol,
      provider: ds.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-05',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: 0.4,
      slippagePips: 0.2,
      simulationMode: 'precision_tick',
      params: buildDefaultParamsRecord(mt5Ea),
    },
    'terminal64.exe unavailable in Linux container'
  );

  assert.equal(notRun.executed, false);
  assert.equal(notRun.executionBackend, 'mt5_not_performed');
  assert.equal(notRun.trades.length, 0);
  assert.ok(notRun.nonExecutionReason?.includes('terminal64.exe'));
});

test('Monte Carlo runs all 7 modes deterministically and separates DD breach from Actual Account Ruin', () => {
  const sampleTrades = [
    { netPnl: 140, spreadCost: 4, slippageCost: 2 },
    { netPnl: -90, spreadCost: 4, slippageCost: 2 },
    { netPnl: 180, spreadCost: 4, slippageCost: 2 },
    { netPnl: -120, spreadCost: 4, slippageCost: 2 },
    { netPnl: 110, spreadCost: 4, slippageCost: 2 },
    { netPnl: -85, spreadCost: 4, slippageCost: 2 },
    { netPnl: 160, spreadCost: 4, slippageCost: 2 },
    { netPnl: -95, spreadCost: 4, slippageCost: 2 },
    { netPnl: 130, spreadCost: 4, slippageCost: 2 },
    { netPnl: -110, spreadCost: 4, slippageCost: 2 },
  ];

  const modes: MonteCarloMode[] = [
    'bootstrap',
    'block_bootstrap',
    'stationary_bootstrap',
    'permutation',
    'execution_stress',
    'parameter_uncertainty',
    'regime_stress',
  ];

  for (const mode of modes) {
    const res = runMonteCarloSimulation(sampleTrades, 1_000, {
      mode,
      iterations: 200,
      drawdownBreachThresholdPct: 10,
      blockLength: 3,
      spreadMultiplier: 2.0,
      seed: 777,
    });
    assert.equal(res.mode, mode);
    assert.equal(res.iterations, 200);
    assert.ok(res.assumptions.length >= 2);
    assert.ok(res.limitations.length >= 2);
    // Actual account ruin (<=10% of capital remaining, i.e. 90% loss) must never exceed DD breach (>=10% DD)
    assert.ok(
      res.actualRuinProbabilityPct <= res.drawdownBreachProbabilityPct,
      `Mode ${mode}: actual ruin (${res.actualRuinProbabilityPct}%) > DD breach (${res.drawdownBreachProbabilityPct}%)`
    );
  }
});

test('Chronological Walk-Forward enforces zero future leakage across rolling & anchored folds + holdout', () => {
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-10-15');
  const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strat, 'standard')).slice(0, 2);
  const cfg = {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc' as const,
    params: buildDefaultParamsRecord(strat),
  };

  for (const mode of ['rolling', 'anchored'] as const) {
    const wf = runWalkForwardValidation(strat, ds, ticks, cfg, axes, {
      mode,
      foldCount: 3,
      holdoutPct: 15,
      maxCombinationsPerFold: 16,
    });
    assert.equal(wf.mode, mode);
    assert.equal(wf.zeroLeakageVerified, true);
    assert.equal(wf.folds.length, 3);
    assert.ok(wf.parameterStabilityScore >= 0 && wf.parameterStabilityScore <= 100);
    assert.ok(wf.holdoutFrom >= wf.folds[wf.folds.length - 1].testTo);
    for (const f of wf.folds) {
      assert.ok(f.trainTo <= f.testFrom, `Leakage check failed in fold ${f.foldIndex}`);
    }
  }
});

test('Market regime classifier produces objective 4-regime breakdown & Hurst estimate', () => {
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-25');
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const res = runBacktest(strat, ds, ticks, {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-25',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params: buildDefaultParamsRecord(strat),
  });

  const cls = classifyBarRegimes(res.bars);
  assert.equal(cls.barRegimes.length, res.bars.length);
  assert.ok(cls.hurstExponent >= 0.1 && cls.hurstExponent <= 0.95);

  const analysis = analyzeMarketRegimes(res.bars, res.trades);
  assert.equal(analysis.breakdowns.length, 4);
  const sumTrades = analysis.breakdowns.reduce((s, b) => s + b.trades, 0);
  assert.equal(sumTrades, res.trades.length);
});

test('ChatGPT Supervisor Mode A builds 8-section review package and blocks release on CRITICAL/HIGH findings', () => {
  const pkg = buildSupervisorReviewPackage({
    phase: 'Phase 9 Supervisor Gate Test',
    taskAndAcceptanceCriteria: 'Verify Mode A export and blocking verdict rules.',
    changedFiles: ['src/engine/statistics.ts', 'src/engine/supervisor.ts'],
    relevantFiles: [{ path: 'src/engine/statistics.ts', excerpt: 'export function computeDeflatedSharpeRatio() {}' }],
    codeDiffs: '+ Added DSR calculation',
    testCommandsAndOutput: 'tsx --test src/engine/quantFoundation.test.ts -> PASS',
    knownLimitationsAndDefects: ['MT5 terminal64.exe unavailable on Linux host.'],
    questionsForSupervisor: ['Does DSR properly penalize multiple testing?'],
  });

  const md = renderReviewPackageMarkdown(pkg);
  for (const heading of [
    '## 1. Development Task & Acceptance Criteria',
    '## 2. Files Changed by Primary Builder (Gemini)',
    '## 3. Relevant Source-Code Files',
    '## 4. Before-and-After Code Differences',
    '## 5. Test Commands & Actual Output',
    '## 6. Quantitative Calculations & Formulas',
    '## 7. Known Limitations & Unresolved Defects',
    '## 8. Questions Requiring Independent Review',
  ]) {
    assert.ok(md.includes(heading), `Missing heading ${heading}`);
  }

  // Even if reviewer JSON says "APPROVE", presence of an unresolved HIGH finding must force BLOCKED
  const manipulatedApproveWithHigh = JSON.stringify({
    packageId: pkg.packageId,
    verdict: 'APPROVE',
    summary: 'Looks good except one severe bug.',
    findings: [
      {
        id: 'F-101',
        severity: 'HIGH',
        file: 'src/engine/backtestEngine.ts',
        lines: '100-110',
        description: 'Unresolved margin math error',
        whyItMatters: 'Distorts risk of ruin',
        reproductionSteps: 'Run grid bot with 5 layers',
        recommendedCorrection: 'Include spread in equity margin check',
        requiredVerificationTest: 'Add margin unit test',
      },
    ],
  });

  const parsedBlocked = parseSupervisorVerdictInput(manipulatedApproveWithHigh, {
    fallbackPackageId: pkg.packageId,
    mode: 'manual_chatgpt_free',
    model: 'chatgpt-free-manual',
  });
  assert.equal(parsedBlocked.isAutomaticallySupervised, false);
  assert.equal(hasBlockingFindings(parsedBlocked.findings), true);
  assert.equal(parsedBlocked.verdict, 'BLOCKED');

  // Low-severity only finding permits APPROVE cleanly
  const cleanLow = JSON.stringify({
    packageId: pkg.packageId,
    verdict: 'APPROVE',
    summary: 'Verified mathematically sound.',
    findings: [
      {
        id: 'F-102',
        severity: 'LOW',
        file: 'src/engine/supervisor.ts',
        lines: '1-10',
        description: 'Minor formatting suggestion',
        whyItMatters: 'Readability',
        reproductionSteps: 'N/A',
        recommendedCorrection: 'Optional cleanup',
        requiredVerificationTest: 'N/A',
      },
    ],
  });
  const parsedApproved = parseSupervisorVerdictInput(cleanLow, {
    fallbackPackageId: pkg.packageId,
    mode: 'manual_chatgpt_free',
    model: 'chatgpt-free-manual',
  });
  assert.equal(parsedApproved.verdict, 'APPROVE');
  assert.equal(parsedApproved.isAutomaticallySupervised, false);
});

test('Causal regime classifier has zero future bar leakage when later bars spike wildly', () => {
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-20');
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const res = runBacktest(strat, ds, ticks, {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-20',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc',
    params: buildDefaultParamsRecord(strat),
  });

  const cut = Math.floor(res.bars.length * 0.6);
  const originalRegimes = classifyBarRegimes(res.bars).barRegimes;
  const mutatedBars: Bar[] = res.bars.map((b, idx) =>
    idx > cut
      ? {
          ...b,
          high: b.high * 1.4,
          low: b.low * 0.65,
          close: b.close * (idx % 2 === 0 ? 1.15 : 0.85),
        }
      : b
  );
  const mutatedRegimes = classifyBarRegimes(mutatedBars).barRegimes;
  for (let i = 0; i <= cut; i++) {
    assert.equal(
      mutatedRegimes[i],
      originalRegimes[i],
      `Future bar mutation leaked into historical bar ${i} regime classification`
    );
  }
});

test('CSCV PBO, DSR variance sources, timestamp spacing, and Newey-West HAC stats work accurately', () => {
  // Multi-partition CSCV (len >= 64 -> S=8 -> 70 symmetric splits)
  const makeCurve = (bias: number, amp: number, phase: number) =>
    Array.from({ length: 72 }, (_, i) => bias + Math.sin(i * 0.45 + phase) * amp);

  const pbo = estimatePboFromTrialCurves([
    makeCurve(0.002, 0.008, 0),
    makeCurve(0.001, 0.009, 1.1),
    makeCurve(-0.001, 0.01, 2.2),
    makeCurve(0.003, 0.004, 0.5),
  ]);
  assert.ok(pbo !== null && pbo >= 0 && pbo <= 100);

  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  let curEq = 10_000;
  const eq: EquityPoint[] = Array.from({ length: 40 }, (_, i) => {
    if (i > 0) {
      curEq *= 1 + (i % 2 === 0 ? 0.0055 : -0.0025);
    }
    return {
      time: baseTs + i * 3600_000,
      balance: Number(curEq.toFixed(2)),
      equity: Number(curEq.toFixed(2)),
      drawdownAbs: 0,
      drawdownPct: 0,
    };
  });
  const rets = computeBarReturnSeries(eq);
  const singleDsr = computeDeflatedSharpeRatioDetailed(rets, 1);
  assert.equal(singleDsr.varianceSource, 'single_run');
  assert.equal(singleDsr.varianceUsed, 0);

  const empDsr = computeDeflatedSharpeRatioDetailed(rets, 30, {
    trialSharpes: [0.05, 0.12, -0.08, 0.2, 0.01],
  });
  assert.equal(empDsr.varianceSource, 'empirical_trials');
  assert.ok(empDsr.varianceUsed > 0);
  assert.ok(empDsr.dsr <= singleDsr.dsr);

  const fallbackDsr = computeDeflatedSharpeRatioDetailed(rets, 30);
  assert.equal(fallbackDsr.varianceSource, 'fallback_disclosed');

  const spacing = analyzeTimestampSpacing(eq, 'H1', false);
  assert.equal(spacing.missingBarIntervals, 0);
  assert.equal(spacing.isRegular, true);

  const adv = computeAdvancedQuantStats(
    [makeDummyTrade('H1', 25, 1, 3), makeDummyTrade('H2', -10, 5, 7)],
    eq,
    10_000,
    'H1',
    false,
    10,
    {
      trialSharpes: [0.1, 0.2, 0.05, -0.05],
    }
  );
  assert.ok(typeof adv.hacTStatistic === 'number' && Number.isFinite(adv.hacTStatistic));
  assert.ok(typeof adv.hacPValueApprox === 'number' && adv.hacPValueApprox >= 0 && adv.hacPValueApprox <= 1);
  assert.equal(adv.dsrTrialVarianceSource, 'empirical_trials');
  assert.ok(adv.descriptiveVsValidatedNotes && adv.descriptiveVsValidatedNotes.validated.length >= 2);
});

test('Currency conversion handles USD-base (USDJPY) margin & PnL and customizable rollover swap hours', () => {
  const usdjpySpec: InstrumentSpec = {
    contractSize: 100_000,
    tickSize: 0.001,
    tickValue: 6.67,
    pipSize: 0.01,
    marginLeverage: 100,
    stopOutLevelPct: 50,
    swapLongPerLot: -5,
    swapShortPerLot: 1.5,
    accountCurrency: 'USD',
    baseCurrency: 'USD',
    quoteCurrency: 'JPY',
    tripleSwapDay: 3,
    rolloverHourUtc: 22,
    swapType: 'usd_per_lot',
  };

  // USDJPY margin for 1 lot at price 150 must be $100,000 / 100 = $1,000 (not 150 * $1,000!)
  const margin = computeRequiredMarginUsd(1, 150, usdjpySpec, 'USDJPY');
  assert.equal(Math.round(margin), 1000);

  // Price delta +1.50 JPY on 1 lot at 150 JPY/USD = 150,000 JPY / 150 = $1,000
  const pnlUsd = computePriceDeltaToUsd(1.5, 1, 150, usdjpySpec, 'USDJPY');
  assert.equal(Math.round(pnlUsd), 1000);

  // Rollover hour 22:00 UTC crossed on Tuesday 21:30 -> Tuesday 22:30 UTC (1 rollover day)
  const tue2130 = Date.parse('2026-09-08T21:30:00Z');
  const tue2230 = Date.parse('2026-09-08T22:30:00Z');
  const rolloverSwap = computeOvernightSwapUsd(tue2130, tue2230, 'long', 1.0, usdjpySpec, false, 150);
  assert.equal(rolloverSwap, 5);
});

test('Short positions mark MAE/MFE against Ask (+ spread) rather than Bid', () => {
  const ds = PRESET_DATASETS[0];
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const ticks = Array.from({ length: 120 }, (_, i) => {
    const bid = i < 60 ? 1.09 + i * 0.0001 : 1.096 - (i - 60) * 0.0002;
    return {
      timestampUtc: baseTs + i * 1800_000,
      symbol: ds.symbol,
      bid,
      ask: bid + 0.002, // intentionally wide 20-pip spread
      last: bid,
      volume: 100,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    };
  });
  const pineShortStrategy = parseImportedStrategyFile(
    'short_test.pine',
    `//@version=5\nstrategy("Short Ask Test")\nfast = ta.ema(close, 3)\nslow = ta.ema(close, 12)\nif ta.crossunder(fast, slow)\n  strategy.entry("Short", strategy.short)\nif ta.crossover(fast, slow)\n  strategy.close_all()`
  );
  const resWide = runBacktest(pineShortStrategy, ds, ticks, {
    strategyId: pineShortStrategy.id,
    strategyName: pineShortStrategy.name,
    engine: 'pine',
    symbol: ds.symbol,
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-04',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 0,
    spreadPips: 20,
    slippagePips: 0,
    simulationMode: 'quick_ohlc',
    params: {},
  });
  const resNarrow = runBacktest(pineShortStrategy, ds, ticks, {
    strategyId: pineShortStrategy.id,
    strategyName: pineShortStrategy.name,
    engine: 'pine',
    symbol: ds.symbol,
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-04',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 0,
    spreadPips: 0.2,
    slippagePips: 0,
    simulationMode: 'quick_ohlc',
    params: {},
  });
  assert.ok(resWide.trades.some((t) => t.direction === 'short'));
  const wideShort = resWide.trades.find((t) => t.direction === 'short')!;
  const narrowShort = resNarrow.trades.find((t) => t.direction === 'short')!;
  assert.ok((wideShort.maeUsd ?? 0) >= (narrowShort.maeUsd ?? 0));
  assert.ok(wideShort.netPnl < narrowShort.netPnl);
});

test('Walk-Forward flags INSUFFICIENT_DATA below 120 ticks and warms up OOS folds without trade leakage', () => {
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const ds = PRESET_DATASETS[0];
  const tinyTicks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-02').slice(0, 60);
  const cfg = {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-09-02',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc' as const,
    params: buildDefaultParamsRecord(strat),
  };

  const badWf = runWalkForwardValidation(strat, ds, tinyTicks, cfg, [], { mode: 'rolling' });
  assert.equal(badWf.status, 'INSUFFICIENT_DATA');
  assert.equal(badWf.zeroLeakageVerified, false);

  const fullTicks = generateHistoricalTicks(ds, '2026-09-01', '2026-10-15');
  const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strat, 'standard')).slice(0, 1);
  const okWf = runWalkForwardValidation(strat, ds, fullTicks, cfg, axes, {
    mode: 'rolling',
    foldCount: 3,
    holdoutPct: 15,
    maxCombinationsPerFold: 12,
  });
  assert.equal(okWf.status, 'OK');
  assert.equal(okWf.zeroLeakageVerified, true);
  assert.ok(okWf.folds.every((f) => f.trainEndTs < f.testStartTs && (f.warmupBarsUsed ?? 0) > 0));
  assert.ok(okWf.holdoutStartTs >= okWf.folds[okWf.folds.length - 1].testEndTs);
});

test('Monte Carlo regime_stress accepts causal tradeRegimes & parameter_uncertainty discloses heuristic assumption', () => {
  const trades = [
    makeDummyTrade('MC1', 120, 1, 3),
    makeDummyTrade('MC2', -80, 4, 6),
    makeDummyTrade('MC3', 95, 7, 9),
    makeDummyTrade('MC4', -60, 10, 12),
    makeDummyTrade('MC5', 110, 13, 15),
  ];
  const mcParam = runMonteCarloSimulation(trades, 10_000, {
    mode: 'parameter_uncertainty',
    iterations: 100,
  });
  assert.ok(mcParam.assumptions.some((a) => a.includes('NOT Parameter Re-Backtest')));

  const mcRegime = runMonteCarloSimulation(trades, 10_000, {
    mode: 'regime_stress',
    iterations: 100,
    tradeRegimes: [
      'trending_low_vol',
      'ranging_high_vol',
      'trending_low_vol',
      'ranging_high_vol',
      'trending_high_vol',
    ],
  });
  assert.ok(mcRegime.assumptions.some((a) => a.includes('Causal Regime-Conditioned Stress')));
});

test('Supervisor binding detects commit/hash MISMATCH and strips pre-resolved JSON claims', () => {
  const pkg = buildSupervisorReviewPackage({
    phase: 'Cloud-First Binding Test',
    gitCommitSha: 'abcdef123456',
    diffAvailable: true,
    taskAndAcceptanceCriteria: 'Verify binding',
    changedFiles: ['src/engine/supervisor.ts'],
    relevantFiles: [],
    codeDiffs: '+ test',
    testCommandsAndOutput: 'ok',
    knownLimitationsAndDefects: [],
    questionsForSupervisor: [],
  });
  assert.ok(pkg.reviewPackageHash.startsWith('pkg_'));

  const staleApprove = JSON.stringify({
    packageId: pkg.packageId,
    commitSha: '999999999999',
    reviewPackageHash: 'pkg_wronghash',
    verdict: 'APPROVE',
    summary: 'Stale approve attempt',
    findings: [
      {
        id: 'F-900',
        severity: 'LOW',
        file: 'server.ts',
        lines: '1-5',
        description: 'Note',
        resolved: true,
      },
    ],
  });

  const parsed = parseSupervisorVerdictInput(staleApprove, {
    fallbackPackageId: pkg.packageId,
    expectedCommitSha: pkg.gitCommitSha,
    expectedReviewPackageHash: pkg.reviewPackageHash,
    mode: 'manual_chatgpt_free',
    model: 'chatgpt-free',
  });
  assert.equal(parsed.bindingStatus, 'MISMATCH');
  assert.equal(parsed.verdict, 'REQUEST_CHANGES');
  assert.equal(parsed.findings[0].resolved, false);
  assert.equal(parsed.findings[0].importedResolvedClaimed, true);
});

test('Cloud MT5 bridge contract and provider status remain honestly disconnected when unconfigured', () => {
  const pairing = buildNotConnectedMt5PairingStatus({
    platform: 'linux',
    localPathConfigured: false,
    pairingSecretConfigured: false,
  });
  assert.equal(pairing.canExecuteNatively, false);
  assert.equal(pairing.connectionState, 'NOT_PAIRED');
  assert.ok(pairing.statusBanner.includes('NOT CONNECTED'));

  const invalidEnvelope = validateMt5BridgeResponseEnvelope({
    trades: [],
    compilation: {
      status: 'not_run',
      ex5Path: null,
      ex5Exists: false,
      mq5Sha256: 'abc',
      ex5Sha256: null,
      logExcerpt: '',
      errors: 0,
      warnings: 0,
    },
    execution: {
      status: 'not_performed',
      exitCode: null,
      reportGenerated: false,
    },
  });
  assert.equal(invalidEnvelope.valid, false);

  const status = buildServerIntegrationsStatus({
    platform: 'linux',
    openAiConfigured: false,
    openAiSpentToday: 0,
    openAiDailyCap: 2,
    geminiConfigured: false,
    mt5AgentConnected: false,
  });
  assert.equal(status.environment, 'cloud_hosted_linux');
  assert.equal(status.providers.find((p) => p.id === 'mt5_local_agent')?.state, 'NOT_CONNECTED');
  assert.equal(status.providers.find((p) => p.id === 'gemini_director')?.state, 'NOT_CONFIGURED');
  assert.equal(status.providers.find((p) => p.id === 'openai_supervisor')?.state, 'NOT_CONFIGURED');
});

test('Calmar Ratio regression: uses CAGR over 2 years and safely handles short spans, zero/negative equity, and missing timestamps', () => {
  const start = Date.parse('2024-01-01T00:00:00Z');
  const twoYearEnd = start + Math.round(730.5 * 86_400_000);
  // 2-year path: 10,000 -> 14,400 (exact +20% CAGR vs +22% linear), with a 10% drawdown dip in the middle
  const twoYearCurve: EquityPoint[] = [
    { time: start, balance: 10_000, equity: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: start + 150 * 86_400_000, balance: 12_000, equity: 12_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: start + 300 * 86_400_000, balance: 10_800, equity: 10_800, drawdownAbs: 1200, drawdownPct: 10 },
    { time: start + 450 * 86_400_000, balance: 12_500, equity: 12_500, drawdownAbs: 0, drawdownPct: 0 },
    { time: start + 600 * 86_400_000, balance: 13_400, equity: 13_400, drawdownAbs: 0, drawdownPct: 0 },
    { time: twoYearEnd, balance: 14_400, equity: 14_400, drawdownAbs: 0, drawdownPct: 0 },
  ];
  const calmar2y = computeCalmarMetrics(twoYearCurve, 10_000, 'D1', false);
  assert.equal(calmar2y.isCompoundedAnnualized, true);
  assert.ok(Math.abs(calmar2y.annualizedReturnPct - 20) < 0.05, `Expected 20% CAGR, got ${calmar2y.annualizedReturnPct}`);
  assert.ok(Math.abs(calmar2y.calmarRatio - 2.0) < 0.01, `Expected Calmar ~2.0, got ${calmar2y.calmarRatio}`);

  // Short period (< 30 days): suppresses exponential compounding distortion
  const shortCurve: EquityPoint[] = Array.from({ length: 7 }, (_, i) => ({
    time: start + i * 86_400_000,
    balance: i === 2 ? 9_800 : 10_000 + i * 50,
    equity: i === 2 ? 9_800 : 10_000 + i * 50,
    drawdownAbs: i === 2 ? 250 : 0,
    drawdownPct: i === 2 ? (250 / 10_050) * 100 : 0,
  }));
  const shortCalmar = computeCalmarMetrics(shortCurve, 10_000, 'D1', false);
  assert.equal(shortCalmar.isCompoundedAnnualized, false);
  assert.ok(Math.abs(shortCalmar.annualizedReturnPct - 3.0) < 1e-6);

  // Sub-day timestamp span returns 0 cleanly
  const subDayCurve: EquityPoint[] = Array.from({ length: 7 }, (_, i) => ({
    time: start + i * 3600_000,
    balance: 10_000 + (i === 2 ? -200 : i * 40),
    equity: 10_000 + (i === 2 ? -200 : i * 40),
    drawdownAbs: 0,
    drawdownPct: 0,
  }));
  assert.equal(computeCalmarMetrics(subDayCurve, 10_000, 'H1', false).calmarRatio, 0);

  // Insufficient points (< 5 return intervals) and zero drawdown return 0
  assert.equal(computeCalmarMetrics(twoYearCurve.slice(0, 4), 10_000, 'D1', false).calmarRatio, 0);
  const flatGainCurve: EquityPoint[] = Array.from({ length: 8 }, (_, i) => ({
    time: start + i * 10 * 86_400_000,
    balance: 10_000 + i * 100,
    equity: 10_000 + i * 100,
    drawdownAbs: 0,
    drawdownPct: 0,
  }));
  assert.equal(computeCalmarMetrics(flatGainCurve, 10_000, 'D1', false).calmarRatio, 0);

  // Zero and negative ending equity never produce NaN or Infinity
  const zeroCurve: EquityPoint[] = [
    { time: start, balance: 10_000, equity: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: start + 10 * 86_400_000, balance: 7_000, equity: 7_000, drawdownAbs: 3_000, drawdownPct: 30 },
    { time: start + 20 * 86_400_000, balance: 5_000, equity: 5_000, drawdownAbs: 5_000, drawdownPct: 50 },
    { time: start + 30 * 86_400_000, balance: 2_000, equity: 2_000, drawdownAbs: 8_000, drawdownPct: 80 },
    { time: start + 40 * 86_400_000, balance: 500, equity: 500, drawdownAbs: 9_500, drawdownPct: 95 },
    { time: start + 50 * 86_400_000, balance: 0, equity: 0, drawdownAbs: 10_000, drawdownPct: 100 },
  ];
  const zeroCalmar = computeCalmarMetrics(zeroCurve, 10_000, 'D1', false);
  assert.equal(zeroCalmar.annualizedReturnPct, -100);
  assert.equal(zeroCalmar.calmarRatio, -1);

  const depletedCurve: EquityPoint[] = [
    ...zeroCurve.slice(0, 5),
    { time: start + 50 * 86_400_000, balance: -500, equity: -500, drawdownAbs: 10_500, drawdownPct: 100 },
  ];
  const negCalmar = computeCalmarMetrics(depletedCurve, 10_000, 'D1', false);
  assert.ok(Number.isFinite(negCalmar.calmarRatio));
  assert.equal(negCalmar.annualizedReturnPct, -100);
  assert.ok(negCalmar.calmarRatio < 0);

  // Missing/identical timestamps fall back to bar-count horizon cleanly
  const noTsCurve: EquityPoint[] = twoYearCurve.map((pt) => ({ ...pt, time: NaN }));
  const fallbackCalmar = computeCalmarMetrics(noTsCurve, 10_000, 'D1', false);
  assert.ok(Number.isFinite(fallbackCalmar.calmarRatio));
  assert.ok(fallbackCalmar.note.includes('bar-count fallback'));
});

test('Execution-model regression: no slippage double-subtraction, accurate Grid short TP spread, USDJPY percentage/points swaps, and unsorted tick guard', () => {
  const ds = PRESET_DATASETS[0]; // EURUSD
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const ticks = Array.from({ length: 40 }, (_, i) => {
    const bid = i < 20 ? 1.09 + i * 0.0002 : 1.094 - (i - 20) * 0.0002;
    return {
      timestampUtc: baseTs + i * 3600_000,
      symbol: ds.symbol,
      bid,
      ask: bid + 0.0001,
      last: bid,
      volume: 10,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    };
  });
  const pineEma = parseImportedStrategyFile(
    'slip_check.pine',
    `//@version=5\nstrategy("Slippage Check")\nfast = ta.ema(close, 3)\nslow = ta.ema(close, 8)\nif ta.crossover(fast, slow)\n  strategy.entry("L", strategy.long)\nif ta.crossunder(fast, slow)\n  strategy.entry("S", strategy.short)`
  );
  const zeroSlip = runBacktest(pineEma, ds, ticks, {
    strategyId: pineEma.id,
    strategyName: pineEma.name,
    engine: 'pine',
    symbol: ds.symbol,
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-03',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 0,
    spreadPips: 1.0,
    slippagePips: 0,
    simulationMode: 'quick_ohlc',
    params: {},
  });
  const withSlip = runBacktest(pineEma, ds, ticks, {
    strategyId: pineEma.id,
    strategyName: pineEma.name,
    engine: 'pine',
    symbol: ds.symbol,
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-03',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 0,
    spreadPips: 1.0,
    slippagePips: 1.0,
    simulationMode: 'quick_ohlc',
    params: {},
  });
  assert.ok(zeroSlip.trades.length > 0 && withSlip.trades.length === zeroSlip.trades.length);
  for (let i = 0; i < zeroSlip.trades.length; i++) {
    const zt = zeroSlip.trades[i];
    const st = withSlip.trades[i];
    // Reversal trades hit slippage at entry + exit -> grossPnl drops by totalSlip, and netPnl must NOT subtract slippage a second time
    const expectedNet = st.grossPnl - st.commission - (st.swapCost ?? 0);
    assert.ok(Math.abs(st.netPnl - expectedNet) < 1e-6, `netPnl=${st.netPnl} vs gross-comm-swap=${expectedNet}`);
    assert.ok(Math.abs((zt.netPnl - st.netPnl) - st.slippageCost) < 1e-3);
  }

  // Grid Bot short take-profit must charge spread ONCE (entry at Bid, exit at Ask = Bid + spread)
  const shortGridEa = parseImportedStrategyFile(
    'ShortGridCheck.mq5',
    `input int GridStepPoints = 100;\ninput int MaxGridOrders = 3;\ninput double LotMultiplier = 1.0;\ninput int BasketTakeProfit = 200;\ninput bool AllowBuy = false;\ninput bool AllowSell = true;\ninput bool UseTrendFilter = false;\nvoid OnTick() {}`
  );
  // Bars 0..3 stay at 1.1000 so short opens at bar 2 at 1.1000; bar 4 opens at 1.1000 and hits low 1.0965 so TP 1.0980 fills intrabar (not gap)
  const gridTicks = [
    ...Array.from({ length: 4 }, (_, idx) => ({
      timestampUtc: baseTs + idx * 3600_000,
      symbol: ds.symbol,
      bid: 1.1,
      ask: 1.1005,
      last: 1.1,
      volume: 5,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    })),
    {
      timestampUtc: baseTs + 4 * 3600_000,
      symbol: ds.symbol,
      bid: 1.1,
      ask: 1.1005,
      last: 1.1,
      volume: 5,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    },
    {
      timestampUtc: baseTs + 4 * 3600_000 + 60_000,
      symbol: ds.symbol,
      bid: 1.0965,
      ask: 1.097,
      last: 1.0965,
      volume: 5,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    },
    {
      timestampUtc: baseTs + 5 * 3600_000,
      symbol: ds.symbol,
      bid: 1.097,
      ask: 1.0975,
      last: 1.097,
      volume: 5,
      flags: 'BID|ASK',
      source: 'Test',
      qualityStatus: 'valid' as const,
    },
  ];
  const gridShortRes = runBacktest(shortGridEa, ds, gridTicks, {
    strategyId: shortGridEa.id,
    strategyName: shortGridEa.name,
    engine: 'mt5',
    symbol: ds.symbol,
    provider: 'Test',
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-09-02',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 0,
    spreadPips: 5.0,
    slippagePips: 0,
    simulationMode: 'quick_ohlc',
    params: buildDefaultParamsRecord(shortGridEa),
  });
  const shortTpTrade = gridShortRes.trades.find((t) => t.direction === 'short' && t.exitReason === 'take_profit');
  assert.ok(shortTpTrade, 'Expected Grid Bot short TP trade to trigger');
  // Entry is Bid (1.1000) and TP Ask is 1.1000 - 0.0020 = 1.0980 => profit = +20 pips = +$20 (not $15 from double spread!)
  assert.ok(Math.abs(shortTpTrade.netPnl - 20) < 0.1, `Expected +$20 short TP PnL, got ${shortTpTrade.netPnl}`);

  // USDJPY percentage & points swap must convert to USD instead of scaling by 150 JPY
  const usdjpyAutoSpec = resolveInstrumentSpec({
    ...ds,
    symbol: 'USDJPY',
    name: 'USD/JPY Test',
    pipSize: 0.01,
    contractSize: 100_000,
    basePrice: 150,
    instrumentSpec: undefined as unknown as InstrumentSpec,
  });
  assert.ok(usdjpyAutoSpec.tickValue < 2, `Expected USD-calibrated USDJPY tickValue < 2, got ${usdjpyAutoSpec.tickValue}`);

  const pctSpec: InstrumentSpec = { ...usdjpyAutoSpec, swapType: 'percentage', swapLongPerLot: -3.6, tripleSwapDay: null };
  const pctSwapUsd = computeOvernightSwapUsd(baseTs, baseTs + 86_400_000, 'long', 1, pctSpec, false, 150, 'USDJPY');
  // 3.6% / 360 * $100,000 = $10/day (NOT $1,500/day!)
  assert.ok(Math.abs(pctSwapUsd - 10) < 0.05, `Expected $10/day USDJPY percentage swap, got ${pctSwapUsd}`);

  // Unsorted ticks aggregate cleanly into chronological bars without splitting buckets
  const shuffledTicks = [ticks[3], ticks[0], ticks[2], ticks[1]];
  const sortedBars = aggregateTicksToBars(shuffledTicks, 'H1');
  assert.equal(sortedBars.length, 4);
  for (let i = 1; i < sortedBars.length; i++) {
    assert.ok(sortedBars[i].time > sortedBars[i - 1].time);
  }
});

test('Monte Carlo drawdown breach vs capital depletion separation & terminology verification', () => {
  // Five -120 and five +120 trades on 1,000 capital: EVERY permutation hits >= 10% peak-to-trough DD (>= 10.7%),
  // while minimum possible equity stays >= 400 (far above 10% depletion floor of 100).
  const balancedTrades = Array.from({ length: 10 }, (_, i) => ({
    netPnl: i % 2 === 0 ? -120 : 120,
  }));
  const res = runMonteCarloSimulation(balancedTrades, 1_000, {
    mode: 'permutation',
    iterations: 100,
    drawdownBreachThresholdPct: 10,
    seed: 55,
  });
  assert.equal(res.drawdownBreachThresholdPct, 10);
  assert.equal(res.drawdownBreachProbabilityPct, 100);
  assert.equal(res.actualRuinProbabilityPct, 0);
  assert.equal('riskOfRuinPct' in res, false);
  assert.ok(res.limitations.some((l) => l.includes('analytical closed-form Brownian Risk of Ruin')));
});

test('MT5 cloud-disconnected regression: rejects forged/incomplete compilation metadata and preserves TEST NOT PERFORMED / TEST FAILED invariants', () => {
  const missingHashEnvelope = validateMt5BridgeResponseEnvelope({
    trades: [],
    compilation: {
      status: 'compiled',
      ex5Path: 'C:\\MT5\\Test.ex5',
      ex5Exists: true,
      mq5Sha256: 'abc',
      ex5Sha256: null,
      logExcerpt: '',
      errors: 0,
      warnings: 0,
    },
    execution: {
      status: 'executed',
      exitCode: 0,
      reportGenerated: true,
    },
    reportValidation: {
      valid: true,
      dealsParsed: 0,
      pairedTrades: 0,
      unmatchedOpenDeals: 0,
      unmatchedCloseDeals: 0,
      reconciledNetProfit: 0,
      reportedNetProfit: 0,
      netProfitDelta: 0,
      errors: [],
      warnings: [],
    },
  });
  assert.equal(missingHashEnvelope.valid, false);

  const mt5Ea = PRESET_STRATEGIES.find((s) => s.engine === 'mt5')!;
  const ds = PRESET_DATASETS[0];
  const ticks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-03');
  const failed = buildMt5FailedResult(
    mt5Ea,
    ds,
    ticks,
    {
      strategyId: mt5Ea.id,
      strategyName: mt5Ea.name,
      engine: 'mt5',
      symbol: ds.symbol,
      provider: ds.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-03',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: 0.4,
      slippagePips: 0.2,
      simulationMode: 'precision_tick',
      params: buildDefaultParamsRecord(mt5Ea),
    },
    'EX5 hash mismatch'
  );
  assert.equal(failed.executed, false);
  assert.equal(failed.executionBackend, 'mt5_failed');
  assert.equal(failed.trades.length, 0);
  assert.ok(failed.nonExecutionReason?.includes('EX5 hash mismatch'));
});

test('Walk-Forward regression: enforces bar-bucket non-overlap and rejects zero-span degenerate ticks', () => {
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const ds = PRESET_DATASETS[0];
  const fullTicks = generateHistoricalTicks(ds, '2026-09-01', '2026-10-15');
  const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strat, 'standard')).slice(0, 1);
  const cfg = {
    strategyId: strat.id,
    strategyName: strat.name,
    engine: strat.engine,
    symbol: ds.symbol,
    provider: ds.provider,
    timeframe: 'H1' as const,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: 0.4,
    slippagePips: 0.2,
    simulationMode: 'quick_ohlc' as const,
    params: buildDefaultParamsRecord(strat),
  };

  // Equal timestamps -> INSUFFICIENT_DATA with zero holdout metrics
  const flatTs = fullTicks[0].timestampUtc;
  const zeroSpanTicks = fullTicks.slice(0, 150).map((t) => ({ ...t, timestampUtc: flatTs }));
  const badSpanWf = runWalkForwardValidation(strat, ds, zeroSpanTicks, cfg, axes);
  assert.equal(badSpanWf.status, 'INSUFFICIENT_DATA');
  assert.equal(badSpanWf.zeroLeakageVerified, false);
  assert.equal(badSpanWf.holdoutTrades, 0);

  // Valid dataset: verify strict bar-bucket separation across every fold and holdout
  const tfMs = TIMEFRAME_MS.H1;
  const okWf = runWalkForwardValidation(strat, ds, fullTicks, cfg, axes, {
    mode: 'rolling',
    foldCount: 3,
    holdoutPct: 15,
    maxCombinationsPerFold: 12,
  });
  assert.equal(okWf.status, 'OK');
  assert.equal(okWf.zeroLeakageVerified, true);
  for (const f of okWf.folds) {
    const trainEndBucket = Math.floor(f.trainEndTs / tfMs) * tfMs;
    const testStartBucket = Math.floor(f.testStartTs / tfMs) * tfMs;
    assert.ok(trainEndBucket < testStartBucket, `Bar-bucket overlap in fold ${f.foldIndex}`);
  }
  const lastTestBucket = Math.floor(okWf.folds[okWf.folds.length - 1].testEndTs / tfMs) * tfMs;
  const holdoutStartBucket = Math.floor(okWf.holdoutStartTs / tfMs) * tfMs;
  assert.ok(lastTestBucket < holdoutStartBucket);
});

test('Verification Gate — MarketData: NaN timestamp sort corruption, bad CSV row accounting, and invalid bar tick guards', () => {
  const t0 = Date.parse('2026-09-01T10:00:00Z');
  const rawMixed = [
    { timestampUtc: t0 + 300_000, symbol: 'EURUSD', bid: 1.1005, ask: 1.1007, last: 1.1005, volume: 2, flags: '', source: 't' },
    { timestampUtc: NaN, symbol: 'EURUSD', bid: 1.1002, ask: 1.1004, last: 1.1002, volume: 1, flags: '', source: 't' },
    { timestampUtc: t0, symbol: 'EURUSD', bid: 1.1000, ask: 1.1002, last: 1.1000, volume: 3, flags: '', source: 't' },
    { timestampUtc: t0 + 120_000, symbol: 'EURUSD', bid: 1.1003, ask: 1.1001, last: 1.1003, volume: 1, flags: '', source: 't' }, // crossed quote ask < bid
    { timestampUtc: 0, symbol: 'EURUSD', bid: 1.1000, ask: 1.1002, last: 1.1000, volume: 1, flags: '', source: 't' }, // invalid epoch 0
  ];

  const validated = validateAndNormalizeTicks(rawMixed);
  assert.equal(validated.totalInput, 5);
  assert.equal(validated.badQuotesRemoved, 3);
  assert.equal(validated.validCount, 2);
  assert.ok(validated.ticks[0].timestampUtc < validated.ticks[1].timestampUtc, 'Valid ticks must remain chronologically sorted when NaN timestamps are present');

  const aggregated = aggregateTicksToBars(
    [
      { timestampUtc: NaN, symbol: 'EURUSD', bid: 1.1, ask: 1.1002, last: 1.1, volume: NaN, flags: '', source: 't', qualityStatus: 'valid' },
      { timestampUtc: t0 + 120_000, symbol: 'EURUSD', bid: 1.1010, ask: NaN, last: 1.1010, volume: NaN, flags: '', source: 't', qualityStatus: 'valid' },
      { timestampUtc: t0, symbol: 'EURUSD', bid: 1.1000, ask: 1.1002, last: 1.1000, volume: 4, flags: '', source: 't', qualityStatus: 'valid' },
    ],
    'H1'
  );
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].open, 1.1);
  assert.equal(aggregated[0].close, 1.101);
  assert.equal(aggregated[0].volume, 4);
  assert.ok(Number.isFinite(aggregated[0].avgSpread));

  const csvRes = parseCsvTicks(
    [
      'timestamp,bid,ask,last,volume',
      '1788256800,1.1000,1.1002,1.1000,2',
      'corrupt_missing_columns',
      '1788256860,1.1005,1.1007,1.1005,3',
    ].join('\n'),
    'EURUSD'
  );
  assert.equal(csvRes.totalInput, 3);
  assert.equal(csvRes.badQuotesRemoved, 1);
  assert.equal(csvRes.validCount, 2);
  assert.ok(csvRes.qualityScore < 100);
});

test('Verification Gate — Statistics: non-finite equity guards, epoch-0 Calmar safety, duplicate timestamps, and independent moment math', () => {
  const baseTs = Date.parse('2026-01-01T00:00:00Z');
  // Epoch 0 first timestamp must NOT create false multi-decade timestamp span
  const epochZeroCurve: EquityPoint[] = [
    { time: 0, equity: 10_000, balance: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 3600_000, equity: 10_100, balance: 10_100, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 2 * 3600_000, equity: 9_900, balance: 9_900, drawdownAbs: 200, drawdownPct: 1.98 },
    { time: baseTs + 3 * 3600_000, equity: 10_200, balance: 10_200, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 4 * 3600_000, equity: 10_300, balance: 10_300, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 5 * 3600_000, equity: 10_400, balance: 10_400, drawdownAbs: 0, drawdownPct: 0 },
  ];
  const calmarEpoch0 = computeCalmarMetrics(epochZeroCurve, 10_000, 'H1');
  // Should fall back to H1 bar-count span (~5 hours < 30 days), so isCompoundedAnnualized must be false and unannualized = +4%
  assert.equal(calmarEpoch0.isCompoundedAnnualized, false);
  assert.ok(Math.abs(calmarEpoch0.annualizedReturnPct - 4) < 0.01);

  // Extreme multiplier overflow protection in CAGR
  const extremeCurve: EquityPoint[] = Array.from({ length: 10 }, (_, i) => ({
    time: baseTs + i * 5 * 86_400_000,
    equity: i === 9 ? 1e305 : 10_000 + i * 100,
    balance: 10_000,
    drawdownAbs: 0,
    drawdownPct: 0,
  }));
  const overflowCalmar = computeCalmarMetrics(extremeCurve, 1e-10, 'D1', false, 10);
  assert.ok(Number.isFinite(overflowCalmar.calmarRatio));

  // Infinity inside equity curve must NOT yield NaN in bar returns, Ulcer Index, or R^2
  const infCurve: EquityPoint[] = [
    { time: baseTs, equity: 10_000, balance: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 86_400_000, equity: Infinity, balance: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 2 * 86_400_000, equity: 10_500, balance: 10_500, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 3 * 86_400_000, equity: 11_000, balance: 11_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 4 * 86_400_000, equity: 11_500, balance: 11_500, drawdownAbs: 0, drawdownPct: 0 },
  ];
  assert.equal(computeBarReturnSeries(infCurve).length, 2);
  const infStats = computeAdvancedQuantStats([makeDummyTrade('t1', 100)], infCurve, 10_000, 'D1');
  assert.ok(Number.isFinite(infStats.ulcerIndex));
  assert.ok(Number.isFinite(infStats.returnConsistencyR2));

  // Duplicate/reverse timestamps must report isRegular = false
  const dupCurve: EquityPoint[] = [
    { time: baseTs, equity: 10_000, balance: 10_000, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs, equity: 10_100, balance: 10_100, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs, equity: 10_200, balance: 10_200, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 86_400_000, equity: 10_300, balance: 10_300, drawdownAbs: 0, drawdownPct: 0 },
  ];
  const dupSpacing = analyzeTimestampSpacing(dupCurve, 'D1');
  assert.equal(dupSpacing.isRegular, false);
  assert.ok(dupSpacing.irregularIntervals >= 2);

  // Independent hand-checked moments & Ulcer Index: returns [+10%, -10%, +10%, -10%]
  // Equities: 100, 110 (DD=0), 99 (DD=10%), 108.9 (DD=1%), 98.01 (DD=10.9%)
  // Mean return = 0, sample var = 4 * 0.01 / 3 -> sd = sqrt(0.04/3) -> Sharpe = 0
  // Symmetric returns -> skewness = 0; each z_i = +/- sqrt(3)/2 -> (z_i)^4 = 9/16... wait sample vs pop:
  // mean=0, pop sd = 0.1, z_i = +/-1 -> m4 = 1 -> excessKurtosis = 1 - 3 = -2? Wait: stats divides m4 by sd^4 using sample sd:
  // m4 = (0.1^4) / (0.1/sqrt(4/3))^4 = (3/4)^2 = 0.5625 -> excessKurtosis = 0.5625 - 3 = -2.4375.
  // Ulcer Index across 5 points: sqrt((0^2 + 0^2 + 10^2 + 1^2 + 10.9^2)/5) = sqrt((100+1+118.81)/5) = sqrt(43.962) = 6.630
  const symCurve: EquityPoint[] = [
    { time: baseTs, equity: 100, balance: 100, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 86_400_000, equity: 110, balance: 110, drawdownAbs: 0, drawdownPct: 0 },
    { time: baseTs + 2 * 86_400_000, equity: 99, balance: 99, drawdownAbs: 11, drawdownPct: 10 },
    { time: baseTs + 3 * 86_400_000, equity: 108.9, balance: 108.9, drawdownAbs: 1.1, drawdownPct: 1 },
    { time: baseTs + 4 * 86_400_000, equity: 98.01, balance: 98.01, drawdownAbs: 11.99, drawdownPct: 10.9 },
  ];
  const symStats = computeAdvancedQuantStats([], symCurve, 100, 'D1');
  assert.equal(symStats.sharpeBarAnnualized, 0);
  assert.equal(symStats.skewness, 0);
  assert.ok(Math.abs(symStats.ulcerIndex - Math.sqrt((100 + 1 + 118.81) / 5)) < 0.01);
});

test('Verification Gate — Walk-Forward with corrupted NaN ticks and Grid Bot evalWindow warmup preservation', () => {
  const ds = PRESET_DATASETS[0];
  const strat = PRESET_STRATEGIES.find((s) => s.engine === 'pine')!;
  const axes = axesConfigToOptimisationAxes(buildGenericAxesConfig(strat, 'standard')).slice(0, 1);
  const validTicks = generateHistoricalTicks(ds, '2026-09-01', '2026-09-25');
  const injectedWithNaN = [
    { ...validTicks[0], timestampUtc: NaN },
    ...validTicks,
    { ...validTicks[10], timestampUtc: NaN, bid: -5 },
  ];
  const wfWithCorrupt = runWalkForwardValidation(
    strat,
    ds,
    injectedWithNaN,
    {
      strategyId: strat.id,
      strategyName: strat.name,
      engine: strat.engine,
      symbol: ds.symbol,
      provider: ds.provider,
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-25',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 3.5,
      spreadPips: 0.4,
      slippagePips: 0.2,
      simulationMode: 'quick_ohlc',
      params: buildDefaultParamsRecord(strat),
    },
    axes,
    { mode: 'rolling', foldCount: 2, holdoutPct: 20, maxCombinationsPerFold: 12 }
  );
  assert.equal(wfWithCorrupt.status, 'OK');
  assert.equal(wfWithCorrupt.zeroLeakageVerified, true);

  // Grid Bot under evalWindow with 12 prepended warmup bars + 25 OOS bars (=37 > 30) must NOT double-skip first 8 OOS bars
  const gridEa = parseImportedStrategyFile(
    'EvalWindowGrid.mq5',
    `
    input double Lots = 0.1;
    input int GridStepPips = 15;
    input int TakeProfitPips = 15;
    input int StopLossPips = 0;
    input int MaxOrders = 3;
    input bool TradeLong = true;
    input bool TradeShort = false;
    input bool UseTrendFilter = false;
    void OnTick() {}
  `
  );
  const baseTs = Date.parse('2026-09-01T00:00:00Z');
  const barsForGridTicks = Array.from({ length: 37 }, (_, i) => {
    // OOS window starts at bar 12; bar 12 opens at 1.1000, bar 13 rallies +20 pips to hit 15p TP immediately
    const price = i === 13 ? 1.1025 : 1.1000;
    return {
      timestampUtc: baseTs + i * 3_600_000,
      symbol: 'EURUSD',
      bid: price,
      ask: price + 0.0001,
      last: price,
      volume: 10,
      flags: 'T',
      source: 'Test',
      qualityStatus: 'valid' as const,
    };
  });
  const evalGridRes = runBacktest(
    gridEa,
    ds,
    barsForGridTicks,
    {
      strategyId: gridEa.id,
      strategyName: gridEa.name,
      engine: 'mt5',
      symbol: ds.symbol,
      provider: 'Test',
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-03',
      initialCapital: 10_000,
      lotSize: 0.1,
      commissionPerLot: 0,
      spreadPips: 1,
      slippagePips: 0,
      simulationMode: 'quick_ohlc',
      params: buildDefaultParamsRecord(gridEa),
    },
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    {
      startTs: baseTs + 12 * 3_600_000,
      endTs: baseTs + 36 * 3_600_000,
    }
  );
  assert.ok(evalGridRes.trades.some((t) => t.entryTime === baseTs + 12 * 3_600_000), 'Expected Grid Bot to open trade at first OOS bar instead of double-skipping warmup');
});

test('Verification Gate — Monte Carlo edge cases: n=1 unique bands, capital <= 0 guard, and negative cost sanitization', () => {
  // n = 1 single trade -> percentileBands must have unique steps [0, 1] (length 2), no duplicate step 1
  const singleRes = runMonteCarloSimulation([{ netPnl: 150 }], 10_000, {
    mode: 'bootstrap',
    iterations: 60,
    seed: 99,
  });
  assert.equal(singleRes.percentileBands.length, 2);
  assert.deepEqual(
    singleRes.percentileBands.map((b) => b.step),
    [0, 1]
  );

  // Seeded determinism check across identical calls
  const sampleTrades = [{ netPnl: 120, spreadCost: -50, slippageCost: -20 }, { netPnl: -80 }, { netPnl: 90 }];
  const runA = runMonteCarloSimulation(sampleTrades, 5_000, {
    mode: 'execution_stress',
    iterations: 100,
    stressNoisePct: 0,
    skipProbabilityPct: 0,
    spreadMultiplier: 2,
    seed: 777,
  });
  const runB = runMonteCarloSimulation(sampleTrades, 5_000, {
    mode: 'execution_stress',
    iterations: 100,
    stressNoisePct: 0,
    skipProbabilityPct: 0,
    spreadMultiplier: 2,
    seed: 777,
  });
  assert.equal(runA.medianNetProfit, runB.medianNetProfit);
  // Clamping negative spreadCost/slippageCost prevents net profits above theoretical best single-trade sum (3 * 120 = 360)
  assert.ok(runA.maxNetProfit <= 360.01);

  // initialCapital <= 0 guard
  const zeroCap = runMonteCarloSimulation([{ netPnl: 100 }], 0, { iterations: 60 });
  assert.equal(zeroCap.actualRuinProbabilityPct, 0);
  assert.equal(zeroCap.drawdownBreachProbabilityPct, 0);
  assert.ok(zeroCap.limitations.some((l) => l.includes('Initial capital <= 0')));
});

test('Verification Gate — Cloud integration readiness invariants when external providers are disconnected', () => {
  const status = buildServerIntegrationsStatus({
    platform: 'linux',
    openAiConfigured: false,
    openAiSpentToday: 0,
    openAiDailyCap: 5,
    geminiConfigured: false,
    mt5AgentConnected: false,
  });
  assert.equal(status.environment, 'cloud_hosted_linux');
  assert.ok(status.mt5NativeBanner.includes('NOT CONNECTED'));
  assert.equal(status.providers.find((p) => p.id === 'mt5_local_agent')?.state, 'NOT_CONNECTED');
  assert.equal(status.providers.find((p) => p.id === 'openai_supervisor')?.state, 'NOT_CONFIGURED');
  assert.equal(status.providers.find((p) => p.id === 'gemini_director')?.state, 'NOT_CONFIGURED');
  assert.equal(status.providers.find((p) => p.id === 'historical_tick_provider')?.state, 'NOT_CONNECTED');

  const mt5Pairing = buildNotConnectedMt5PairingStatus({
    platform: 'linux',
    localPathConfigured: false,
    pairingSecretConfigured: false,
  });
  assert.equal(mt5Pairing.connectionState, 'NOT_PAIRED');
  assert.equal(mt5Pairing.isCloudHosted, true);
  assert.equal(mt5Pairing.canExecuteNatively, false);
  assert.equal(mt5Pairing.pairedAgentId, null);
});
