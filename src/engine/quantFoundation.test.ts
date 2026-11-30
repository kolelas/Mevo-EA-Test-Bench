import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAdvancedQuantStats,
  computeBarReturnSeries,
  computeDeflatedSharpeRatio,
  estimatePboFromTrialCurves,
  periodsPerYearForTimeframe,
} from './statistics';
import {
  computeOvernightSwapUsd,
  computeRequiredMarginUsd,
  evaluateBarGapOrTriggerExit,
  summarizeGridExposure,
} from './executionModel';
import { analyzeMarketRegimes, classifyBarRegimes } from './regimes';
import { auditPineCompatibility, parsePineScript } from './pineRuntime';
import { buildMt5NotPerformedResult, sha256Hex } from './mt5Adapter';
import { runMonteCarloSimulation } from './monteCarlo';
import { runWalkForwardValidation } from './walkForward';
import {
  buildSupervisorReviewPackage,
  hasBlockingFindings,
  parseSupervisorVerdictInput,
  renderReviewPackageMarkdown,
} from './supervisor';
import { generateHistoricalTicks, parseCsvTicks } from './marketData';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './presets';
import { runBacktest } from './backtestEngine';
import { buildDefaultParamsRecord, parseImportedStrategyFile } from './strategyImport';
import {
  axesConfigToOptimisationAxes,
  buildGenericAxesConfig,
} from './genericOptimiser';
import { EquityPoint, MonteCarloMode, TradeRecord } from '../types/quant';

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

  // PBO estimation across 4 trial return curves (length 20 each, non-zero std dev):
  // Create a deliberate overfit curve where first half strongly outperforms and second half collapses
  const overfitCurve = [
    0.024, 0.018, 0.026, 0.015, 0.022, 0.019, 0.025, 0.017, 0.021, 0.023,
    -0.025, -0.018, -0.03, -0.021, -0.024, -0.019, -0.027, -0.022, -0.026, -0.02,
  ];
  const steadyCurveA = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.006 : 0.004));
  const steadyCurveB = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.005 : 0.003));
  const steadyCurveC = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.004 : 0.002));
  const pbo = estimatePboFromTrialCurves([
    overfitCurve,
    steadyCurveA,
    steadyCurveB,
    steadyCurveC,
  ]);
  assert.notEqual(pbo, null);
  assert.ok((pbo ?? 0) >= 50, `Expected elevated PBO on overfit curve, got ${pbo}`);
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
strategy("Unsupported SuperTrend MTF", overlay=true)
fastLen = input.int(10, "Fast")
[st, dir] = ta.supertrend(3.0, 10)
htfClose = request.security(syminfo.tickerid, "240", close)
if dir < 0 and htfClose > close
    strategy.entry("Long", strategy.long)
`;
  const audit = auditPineCompatibility(unsupportedPine);
  assert.equal(audit.supported, false);
  assert.ok(audit.unsupportedConstructs.some((c) => c.feature.includes('ta.supertrend')));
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
  assert.ok(res.nonExecutionReason?.includes('ta.supertrend'));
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
      ruinThresholdPct: 10,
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
