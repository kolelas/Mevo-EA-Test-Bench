import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  BacktestResult,
  EquityPoint,
  PropEvaluationProfile,
  TradeRecord,
} from '../types/quant';
import {
  DEFAULT_PROP_EVALUATION_PROFILES,
  buildPropEvaluationBatchReport,
  computePropEvaluationSummary,
  createUnconfiguredAffiliateResolver,
  evaluateBacktestAgainstProfile,
  evaluateBacktestAgainstProfilesAsync,
  getTradingDayKey,
  matchesEvaluationResultIdentity,
  sanitizeSafeExternalHttpUrl,
  sortAndFilterPropEvaluationResults,
  validateBacktestForPropEvaluation,
  validateProfileRequestInput,
  validatePropEvaluationProfile,
} from './propFirmEvaluator';
import {
  buildPropEvaluationStorageKey,
  clearPropEvaluationStore,
  loadPropEvaluationStore,
  mergeEvaluationReportHistory,
  savePropEvaluationStore,
} from '../utils/propEvaluationStore';
import {
  getLocalAdminNotesMap,
  listLocalAuditLogs,
  listLocalEvaluationProfiles,
  listLocalEvaluationProfileVersions,
  listLocalProfileRequests,
  saveLocalEvaluationProfile,
  submitLocalProfileRequest,
  transitionLocalProfileStatus,
  updateLocalProfileRequestStatus,
  type GovernanceActor,
} from '../utils/propGovernanceStore';
import type { StorageLike } from '../utils/testingLoopCheckpointStore';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeProfile(overrides: Partial<PropEvaluationProfile> = {}): PropEvaluationProfile {
  return {
    id: 'test_profile',
    name: 'Test Fictional Profile',
    isFictional: true,
    initialBalance: 100_000,
    maxCalendarDays: null,
    maxTradingDays: null,
    dailyLossLimitPct: 5,
    dailyLossBasis: 'balance',
    maxOverallLossPct: 10,
    overallLossBasis: 'initial_balance',
    profitObjectivePct: 8,
    minTradingDays: 3,
    minTrades: 2,
    maxSingleDayProfitSharePct: null,
    recoveryRequiredAfterWarningPct: null,
    resetTimezone: 'UTC',
    resetHourLocal: 0,
    ...overrides,
  };
}

function makeTrade(
  id: string,
  entryIso: string,
  exitIso: string,
  netPnl: number
): TradeRecord {
  const entryTime = Date.parse(entryIso);
  const exitTime = Date.parse(exitIso);
  return {
    id,
    direction: 'long',
    entryTime,
    exitTime,
    entryPrice: 1.1,
    exitPrice: netPnl >= 0 ? 1.11 : 1.09,
    volume: 1,
    sl: null,
    tp: null,
    grossPnl: netPnl,
    commission: 0,
    slippageCost: 0,
    spreadCost: 0,
    swapCost: 0,
    netPnl,
    returnPct: (netPnl / 100_000) * 100,
    holdingBars: 1,
    holdingMinutes: Math.max(1, Math.round((exitTime - entryTime) / 60_000)),
    exitReason: 'signal',
    entryBarIndex: 0,
    exitBarIndex: 1,
    comment: id,
  };
}

function makeBacktestResult(
  points: Array<{ iso: string; balance: number; equity: number }>,
  trades: TradeRecord[],
  overrides: Partial<BacktestResult> = {}
): BacktestResult {
  const equityCurve: EquityPoint[] = points.map((p) => ({
    time: Date.parse(p.iso),
    balance: p.balance,
    equity: p.equity,
    drawdownAbs: 0,
    drawdownPct: 0,
  }));

  return {
    id: 'BT-PROP-TEST',
    createdAt: '2026-09-10T00:00:00.000Z',
    config: {
      strategyId: 'strat_prop_1',
      strategyName: 'Prop Test Strategy',
      engine: 'mt5',
      symbol: 'EURUSD',
      provider: 'Synthetic Test Feed',
      timeframe: 'H1',
      dateFrom: '2026-09-01',
      dateTo: '2026-09-10',
      initialCapital: 100_000,
      lotSize: 1,
      commissionPerLot: 0,
      spreadPips: 0.4,
      slippagePips: 0,
      simulationMode: 'precision_tick',
      params: { fast: 10, slow: 30 },
    },
    engineVersion: 'test-engine',
    executionBackend: 'ts_research_approximation',
    executed: true,
    provenanceType: 'synthetic',
    isSyntheticData: true,
    dataQuality: {
      provider: 'Synthetic Test Feed',
      totalTicksProcessed: 5000,
      validTicksPct: 100,
      gapsDetected: 0,
      duplicatesRemoved: 0,
      isIncomplete: false,
      summary: {
        datasetSource: 'Synthetic Test Feed',
        recordsReceived: 5000,
        recordsAccepted: 5000,
        recordsRejected: 0,
        recordsNormalized: 0,
        headerSkipped: false,
        rejectionReasons: {
          malformedRow: 0,
          invalidTimestamp: 0,
          invalidQuote: 0,
          crossedSpread: 0,
          duplicate: 0,
        },
        validationWarnings: [],
        fingerprint: 'fp_prop_test_123',
        validatedAtUtc: '2026-09-10T00:00:00.000Z',
      },
    },
    bars: [],
    trades,
    equityCurve,
    indicators: [],
    analytics: {
      netProfit: (points[points.length - 1]?.balance ?? 100_000) - 100_000,
      netProfitPct: (((points[points.length - 1]?.balance ?? 100_000) - 100_000) / 100_000) * 100,
      grossProfit: 0,
      grossLoss: 0,
      maxDrawdown: 0,
      maxDrawdownPct: 0,
      maxDrawdownDurationBars: 0,
      winRate: 50,
      profitFactor: 1.5,
      totalTrades: trades.length,
      winningTrades: trades.filter((t) => t.netPnl > 0).length,
      losingTrades: trades.filter((t) => t.netPnl < 0).length,
      avgTradesPerDay: 1,
      avgWin: 1000,
      avgLoss: 500,
      expectancy: 500,
      sharpeRatio: 1.2,
      sortinoRatio: 1.5,
      maxConsecutiveWins: 2,
      maxConsecutiveLosses: 1,
      avgHoldingMinutes: 60,
      longPerformance: { trades: trades.length, winRate: 50, netProfit: 0, profitFactor: 1, avgTrade: 0 },
      shortPerformance: { trades: 0, winRate: 0, netProfit: 0, profitFactor: 0, avgTrade: 0 },
      totalCommission: 0,
      totalSlippage: 0,
      totalSpreadCost: 0,
      totalSwapCost: 0,
      monthlyReturns: [],
      walkForward: {
        inSampleTrades: 0,
        inSampleNetProfit: 0,
        inSampleSharpe: 0,
        outOfSampleTrades: 0,
        outOfSampleNetProfit: 0,
        outOfSampleSharpe: 0,
        lookAheadWarning: false,
        repaintingRisk: 'low',
        notes: [],
      },
    },
    executionTimeMs: 5,
    logs: [],
    ...overrides,
  };
}

test('1. Successful evaluation meets profit objective, min trading days, and consistency without breaches', () => {
  const trades = [
    makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-01T15:00:00Z', 3000),
    makeTrade('T2', '2026-09-02T09:00:00Z', '2026-09-02T15:00:00Z', 3000),
    makeTrade('T3', '2026-09-03T09:00:00Z', '2026-09-03T15:00:00Z', 2500),
  ];
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T16:00:00Z', balance: 103_000, equity: 103_000 },
      { iso: '2026-09-02T16:00:00Z', balance: 106_000, equity: 106_000 },
      { iso: '2026-09-03T16:00:00Z', balance: 108_500, equity: 108_500 },
    ],
    trades
  );

  const profile = makeProfile({
    profitObjectivePct: 8,
    minTradingDays: 3,
    minTrades: 3,
    maxSingleDayProfitSharePct: 45,
  });

  const res = evaluateBacktestAgainstProfile(bt, profile);
  assert.equal(res.status, 'passed');
  assert.equal(res.profitObjectiveReached, true);
  assert.equal(res.minTradingDaysMet, true);
  assert.equal(res.consistencyCompliant, true);
  assert.equal(res.passedTimestampIso, '2026-09-03T16:00:00.000Z');
  assert.equal(res.activeTradingDays, 3);
  assert.equal(res.failureCategory, 'none');
});

test('2. Daily drawdown breach triggers failure and captures exact breach timestamp', () => {
  const trades = [makeTrade('T1', '2026-09-01T10:00:00Z', '2026-09-01T14:00:00Z', -5200)];
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T14:00:00Z', balance: 94_800, equity: 94_800 },
      { iso: '2026-09-02T14:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    trades
  );

  const res = evaluateBacktestAgainstProfile(bt, makeProfile({ dailyLossLimitPct: 5 }));
  assert.equal(res.status, 'failed');
  assert.equal(res.failureCategory, 'daily_drawdown');
  assert.equal(res.breachTimestampIso, '2026-09-01T14:00:00.000Z');
  assert.ok(res.maxDailyDrawdownPct >= 5);
});

test('3. Overall drawdown breach triggers on static initial balance vs trailing high-water mark', () => {
  // Equity rises to $106k, then drops to $99k: 1% below initial balance (passes static 6%), 6.6% below HWM (fails trailing 6%)
  const trades = [
    makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-01T16:00:00Z', 6000),
    makeTrade('T2', '2026-09-02T09:00:00Z', '2026-09-02T16:00:00Z', -3500),
    makeTrade('T3', '2026-09-03T09:00:00Z', '2026-09-03T16:00:00Z', -3500),
  ];
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T17:00:00Z', balance: 106_000, equity: 106_000 },
      { iso: '2026-09-02T17:00:00Z', balance: 102_500, equity: 102_500 },
      { iso: '2026-09-03T17:00:00Z', balance: 99_000, equity: 99_000 },
    ],
    trades
  );

  const staticRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({ dailyLossLimitPct: 4, maxOverallLossPct: 6, overallLossBasis: 'initial_balance' })
  );
  assert.equal(staticRes.status, 'compliant_ended');

  const trailingRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({
      id: 'trailing',
      dailyLossLimitPct: 4,
      maxOverallLossPct: 6,
      overallLossBasis: 'trailing_high_water',
    })
  );
  assert.equal(trailingRes.status, 'failed');
  assert.equal(trailingRes.failureCategory, 'overall_drawdown');
  assert.equal(trailingRes.breachTimestampIso, '2026-09-03T17:00:00.000Z');
});

test('4. Compliant-until-dataset-ended is strictly distinguished from passed even with zero breaches or missed consistency/min days', () => {
  // Case A: Safe gain below target (+3% vs +8% target)
  const btSmallGain = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-05T00:00:00Z', balance: 103_000, equity: 103_000 },
    ],
    [makeTrade('T1', '2026-09-01T10:00:00Z', '2026-09-02T10:00:00Z', 3000)]
  );
  const resA = evaluateBacktestAgainstProfile(btSmallGain, makeProfile({ profitObjectivePct: 8 }));
  assert.equal(resA.status, 'compliant_ended');
  assert.equal(resA.profitObjectiveReached, false);

  // Case B: Target reached in 1 day when minTradingDays = 4 & consistency = 40%
  const btOneDay = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T18:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    [makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-01T17:00:00Z', 9000)]
  );
  const resB = evaluateBacktestAgainstProfile(
    btOneDay,
    makeProfile({ minTradingDays: 4, maxSingleDayProfitSharePct: 40 })
  );
  assert.equal(resB.status, 'compliant_ended');
  assert.notEqual(resB.status, 'passed');
  assert.equal(resB.failureCategory, 'consistency_unmet');
});

test('5. Incomplete dataset handling never passes and marks status incomplete', () => {
  const emptyCurveBt = makeBacktestResult([], []);
  const resEmpty = evaluateBacktestAgainstProfile(emptyCurveBt, makeProfile());
  assert.equal(resEmpty.status, 'incomplete');
  assert.equal(resEmpty.failureCategory, 'incomplete_data');

  const unexecutedBt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T00:00:00Z', balance: 112_000, equity: 112_000 },
    ],
    [],
    { executed: false, nonExecutionReason: 'Pine unsupported' }
  );
  const resUnexecuted = evaluateBacktestAgainstProfile(unexecutedBt, makeProfile());
  assert.equal(resUnexecuted.status, 'incomplete');

  const partialRealBt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T00:00:00Z', balance: 112_000, equity: 112_000 },
    ],
    [],
    {
      isSyntheticData: false,
      provenanceType: 'uploaded',
      dataQuality: {
        provider: 'Uploaded CSV',
        totalTicksProcessed: 1200,
        validTicksPct: 80,
        gapsDetected: 3,
        duplicatesRemoved: 0,
        isIncomplete: true,
      },
    }
  );
  assert.equal(validateBacktestForPropEvaluation(partialRealBt).valid, false);
  const resPartial = evaluateBacktestAgainstProfile(partialRealBt, makeProfile());
  assert.equal(resPartial.status, 'incomplete');
});

test('6. Missing profile configuration cleanly produces incomplete invalid_profile state', () => {
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T00:00:00Z', balance: 105_000, equity: 105_000 },
    ],
    []
  );
  const resNull = evaluateBacktestAgainstProfile(bt, null);
  assert.equal(resNull.status, 'incomplete');
  assert.equal(resNull.failureCategory, 'invalid_profile');
  assert.ok(resNull.validationErrors.length > 0);
});

test('7. Invalid profile configuration fails validation explicitly without fallback substitution', () => {
  const badProfile = makeProfile({
    initialBalance: -500,
    dailyLossLimitPct: 12,
    maxOverallLossPct: 8,
    profitObjectivePct: -5,
    resetTimezone: 'Invalid/Zone_XYZ',
  });
  const check = validatePropEvaluationProfile(badProfile);
  assert.equal(check.valid, false);
  assert.ok(check.errors.length >= 4);

  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T00:00:00Z', balance: 110_000, equity: 110_000 },
    ],
    []
  );
  const res = evaluateBacktestAgainstProfile(bt, badProfile);
  assert.equal(res.status, 'incomplete');
  assert.equal(res.failureCategory, 'invalid_profile');
});

test('8. Chronological processing prevents post-breach recovery from ever passing', () => {
  // Day 1 drops -11% (overall breach), Day 2 rockets to +25%
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T12:00:00Z', balance: 100_000, equity: 89_000 },
      { iso: '2026-09-02T12:00:00Z', balance: 125_000, equity: 125_000 },
    ],
    [
      makeTrade('T1', '2026-09-01T08:00:00Z', '2026-09-02T12:00:00Z', 25_000),
    ]
  );

  // Non-monotonic timestamps must also be rejected as invalid chronological order
  const reversedBt = makeBacktestResult(
    [
      { iso: '2026-09-02T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T00:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    []
  );
  assert.equal(evaluateBacktestAgainstProfile(reversedBt, makeProfile()).status, 'incomplete');

  const res = evaluateBacktestAgainstProfile(bt, makeProfile({ minTradingDays: 1, minTrades: 1 }));
  assert.equal(res.status, 'failed');
  assert.equal(res.breachTimestampIso, '2026-09-01T12:00:00.000Z');
  assert.equal(res.passedTimestampUtc, null);
});

test('9. Timezone and daily reset handling resets daily drawdown reference at configured local hour', () => {
  // June 2026: America/New_York is EDT (UTC-4). Local 17:00 = 21:00 UTC.
  const beforeResetUtc = Date.parse('2026-06-01T20:30:00Z'); // 16:30 EDT -> belongs to May 31
  const afterResetUtc = Date.parse('2026-06-01T21:15:00Z'); // 17:15 EDT -> rolled to June 01
  assert.equal(getTradingDayKey(beforeResetUtc, 'America/New_York', 17), '2026-05-31');
  assert.equal(getTradingDayKey(afterResetUtc, 'America/New_York', 17), '2026-06-01');

  // Verify rollover unlocks fresh daily room under NY 17:00 reset while UTC 00:00 groups them in same UTC day
  const bt = makeBacktestResult(
    [
      { iso: '2026-06-01T14:00:00Z', balance: 100_000, equity: 100_000 }, // May 31 NY, June 1 UTC
      { iso: '2026-06-01T18:00:00Z', balance: 97_000, equity: 97_000 }, // -3%
      { iso: '2026-06-01T21:30:00Z', balance: 97_000, equity: 97_000 }, // New NY day (floor resets from $97k)
      { iso: '2026-06-01T22:30:00Z', balance: 94_000, equity: 94_000 }, // -3.09% of $97k NY day, but -6% same UTC day!
    ],
    []
  );

  const utcRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({
      id: 'utc_reset',
      dailyLossLimitPct: 5,
      maxOverallLossPct: 10,
      resetTimezone: 'UTC',
      resetHourLocal: 0,
    })
  );
  assert.equal(utcRes.status, 'failed');
  assert.equal(utcRes.failureCategory, 'daily_drawdown');

  const nyRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({
      id: 'ny_reset',
      dailyLossLimitPct: 5,
      maxOverallLossPct: 10,
      resetTimezone: 'America/New_York',
      resetHourLocal: 17,
    })
  );
  assert.equal(nyRes.status, 'compliant_ended');
  assert.ok(nyRes.dailySnapshots.length >= 2);
});

test('10. Balance-based vs Equity-based daily drawdown calculations diverge accurately on floating profits', () => {
  // Day 1 closes with realized balance $100,000, floating equity $104,000!
  // Day 2 starts with dayStartBalance=$100,000, dayStartEquity=$104,000.
  // Intraday drop to equity $98,000 is -2% from $100k balance (safe under 5% balance limit),
  // but -5.77% from $104k start-of-day equity (breaches 5% equity limit)!
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T12:00:00Z', balance: 100_000, equity: 104_000 },
      { iso: '2026-09-02T08:00:00Z', balance: 100_000, equity: 98_000 },
    ],
    []
  );

  const balanceRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({ id: 'bal_basis', dailyLossLimitPct: 5, dailyLossBasis: 'balance' })
  );
  assert.equal(balanceRes.status, 'compliant_ended');

  const equityRes = evaluateBacktestAgainstProfile(
    bt,
    makeProfile({ id: 'eq_basis', dailyLossLimitPct: 5, dailyLossBasis: 'equity' })
  );
  assert.equal(equityRes.status, 'failed');
  assert.equal(equityRes.failureCategory, 'daily_drawdown');
});

test('11. Multi-profile comparison computes summary KPIs, sorts, and filters accurately', () => {
  const trades = [
    makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-01T15:00:00Z', 3500),
    makeTrade('T2', '2026-09-02T09:00:00Z', '2026-09-02T15:00:00Z', -3600),
    makeTrade('T3', '2026-09-03T09:00:00Z', '2026-09-03T15:00:00Z', 4500),
    makeTrade('T4', '2026-09-04T09:00:00Z', '2026-09-04T15:00:00Z', 4000),
  ];
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-01T16:00:00Z', balance: 103_500, equity: 103_500 },
      { iso: '2026-09-02T16:00:00Z', balance: 99_900, equity: 99_900 },
      { iso: '2026-09-03T16:00:00Z', balance: 104_400, equity: 104_400 },
      { iso: '2026-09-04T16:00:00Z', balance: 108_400, equity: 108_400 },
    ],
    trades
  );

  const report = buildPropEvaluationBatchReport(bt, DEFAULT_PROP_EVALUATION_PROFILES, {
    evaluatedAtUtc: '2026-09-10T00:00:00.000Z',
  });
  assert.equal(report.results.length, 5);
  assert.equal(report.summary.totalProfilesTested, 5);
  assert.ok(report.summary.simulatedPasses >= 1);
  assert.ok(report.summary.simulatedFailures >= 1);

  const failedOnly = sortAndFilterPropEvaluationResults(report.results, {
    statusFilter: 'failed',
    sortBy: 'maxDrawdown',
    sortDirection: 'asc',
  });
  assert.ok(failedOnly.every((r) => r.status === 'failed'));

  const sortedByDuration = sortAndFilterPropEvaluationResults(report.results, {
    sortBy: 'duration',
    sortDirection: 'desc',
  });
  for (let i = 1; i < sortedByDuration.length; i++) {
    assert.ok(sortedByDuration[i - 1].compliantDurationMs >= sortedByDuration[i].compliantDurationMs);
  }
});

test('12. Large dataset handling evaluates 20,000 points cleanly without truncation or crash', async () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const points: EquityPoint[] = [];
  for (let i = 0; i < 20_000; i++) {
    const eq = 100_000 + i * 0.45 + Math.sin(i * 0.05) * 200;
    points.push({
      time: start + i * 60_000,
      balance: eq,
      equity: eq,
      drawdownAbs: 0,
      drawdownPct: 0,
    });
  }
  const trades = [
    makeTrade('L1', '2026-01-02T10:00:00Z', '2026-01-02T12:00:00Z', 2500),
    makeTrade('L2', '2026-01-05T10:00:00Z', '2026-01-05T12:00:00Z', 3000),
    makeTrade('L3', '2026-01-10T10:00:00Z', '2026-01-10T12:00:00Z', 3500),
  ];
  const bt = makeBacktestResult([], trades);
  bt.equityCurve = points;

  const report = await evaluateBacktestAgainstProfilesAsync(
    bt,
    DEFAULT_PROP_EVALUATION_PROFILES.slice(0, 3)
  );
  assert.equal(report.interrupted, false);
  assert.equal(report.results.length, 3);
  assert.ok(report.results[0].timeline.length > 500);
});

test('13. Interrupted simulation handling halts cleanly via AbortSignal and retains completed partial results', async () => {
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-04T00:00:00Z', balance: 108_500, equity: 108_500 },
    ],
    [makeTrade('T1', '2026-09-01T10:00:00Z', '2026-09-02T10:00:00Z', 8500)]
  );
  const controller = new AbortController();
  const report = await evaluateBacktestAgainstProfilesAsync(bt, DEFAULT_PROP_EVALUATION_PROFILES, {
    signal: controller.signal,
    onProgress: (done) => {
      if (done === 2) controller.abort();
    },
  });

  assert.equal(report.interrupted, true);
  assert.equal(report.results.length, 2);
  assert.equal(report.summary.totalProfilesTested, 2);
});

test('14. Reopening previously saved evaluation results restores exact configs, provenance, and handles corrupt recovery', () => {
  const storage = createMemoryStorage();
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T00:00:00Z', balance: 104_000, equity: 104_000 },
      { iso: '2026-09-03T00:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    [
      makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-01T15:00:00Z', 4000),
      makeTrade('T2', '2026-09-02T09:00:00Z', '2026-09-02T15:00:00Z', 5000),
    ],
    { isSyntheticData: false, provenanceType: 'downloaded' }
  );

  const report = buildPropEvaluationBatchReport(bt, DEFAULT_PROP_EVALUATION_PROFILES.slice(0, 2), {
    sourceRunId: 'pass_77',
    sourcePassNumber: 77,
    evaluatedAtUtc: '2026-09-10T12:00:00.000Z',
  });

  const saveRes = savePropEvaluationStore(
    'user_1',
    'strat_prop_1',
    {
      selectedProfileIds: [DEFAULT_PROP_EVALUATION_PROFILES[0].id],
      savedReports: [report],
      activeReportId: report.id,
    },
    storage
  );
  assert.equal(saveRes.ok, true);

  const loaded = loadPropEvaluationStore('user_1', 'strat_prop_1', storage);
  assert.equal(loaded.status, 'loaded');
  assert.equal(loaded.state.savedReports.length, 1);
  assert.equal(loaded.state.savedReports[0].batchHash, report.batchHash);
  assert.equal(loaded.state.savedReports[0].datasetFingerprint, 'fp_prop_test_123');
  assert.equal(loaded.state.savedReports[0].isSyntheticData, false);
  assert.equal(loaded.state.savedReports[0].sourcePassNumber, 77);

  // Corrupt JSON detection
  storage.setItem(buildPropEvaluationStorageKey('user_1', 'strat_prop_1'), '{broken_json');
  const corruptLoaded = loadPropEvaluationStore('user_1', 'strat_prop_1', storage);
  assert.equal(corruptLoaded.status, 'corrupt');

  clearPropEvaluationStore('user_1', 'strat_prop_1', storage);
  assert.equal(loadPropEvaluationStore('user_1', 'strat_prop_1', storage).status, 'empty');
});

test('15. Deterministic reproducibility produces bit-identical hashes, events, and KPIs across runs + unconfigured affiliate guard', () => {
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T12:00:00Z', balance: 104_500, equity: 104_500 },
      { iso: '2026-09-03T12:00:00Z', balance: 108_500, equity: 108_500 },
    ],
    [
      makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-02T12:00:00Z', 4500),
      makeTrade('T2', '2026-09-03T09:00:00Z', '2026-09-03T12:00:00Z', 4000),
    ]
  );

  const reportA = buildPropEvaluationBatchReport(bt, DEFAULT_PROP_EVALUATION_PROFILES, {
    evaluatedAtUtc: '2026-09-10T00:00:00.000Z',
  });
  const reportB = buildPropEvaluationBatchReport(bt, DEFAULT_PROP_EVALUATION_PROFILES, {
    evaluatedAtUtc: '2026-09-10T00:00:00.000Z',
  });

  assert.equal(reportA.batchHash, reportB.batchHash);
  assert.deepEqual(reportA, reportB);

  const summaryA = computePropEvaluationSummary(reportA.results);
  assert.deepEqual(summaryA, reportB.summary);

  const resolver = createUnconfiguredAffiliateResolver();
  assert.deepEqual(resolver.listVerifiedPartners(), []);
  assert.equal(resolver.resolvePartnerUrl('any_firm'), null);
});

test('16. Admin governance RBAC blocks ordinary users from creating, updating, activating, or reading internal notes/audit logs', () => {
  const storage = createMemoryStorage();
  const userActor: GovernanceActor = {
    uid: 'user_std_1',
    email: 'trader@example.com',
    displayName: 'Standard Trader',
    isAdmin: false,
  };
  const adminActor: GovernanceActor = {
    uid: 'admin_1',
    email: 'blacquebeat@gmail.com',
    displayName: 'Quant Admin',
    isAdmin: true,
  };

  // Non-admin attempts MUST fail explicitly
  assert.throws(
    () =>
      saveLocalEvaluationProfile({
        actor: userActor,
        profile: makeProfile({ id: 'forbidden_profile', status: 'active' }),
        mode: 'create',
        storageOverride: storage,
      }),
    /PERMISSION_DENIED/
  );
  assert.throws(
    () =>
      transitionLocalProfileStatus({
        actor: userActor,
        profileId: DEFAULT_PROP_EVALUATION_PROFILES[0].id,
        nextStatus: 'inactive',
        storageOverride: storage,
      }),
    /PERMISSION_DENIED/
  );
  assert.throws(() => getLocalAdminNotesMap(userActor, storage), /PERMISSION_DENIED/);
  assert.throws(() => listLocalAuditLogs(userActor, storage), /PERMISSION_DENIED/);

  // Non-admin user view strictly hides draft/inactive profiles
  saveLocalEvaluationProfile({
    actor: adminActor,
    profile: makeProfile({ id: 'draft_only_sim', name: 'Draft Only Profile', status: 'draft' }),
    mode: 'create',
    adminNotes: 'TOP SECRET INTERNAL NOTE',
    storageOverride: storage,
  });

  const userProfiles = listLocalEvaluationProfiles(userActor, storage);
  const adminProfiles = listLocalEvaluationProfiles(adminActor, storage);
  assert.equal(userProfiles.some((p) => p.id === 'draft_only_sim'), false);
  assert.equal(adminProfiles.some((p) => p.id === 'draft_only_sim'), true);
});

test('17. User profile request validation, scoping, URL safety, and strict omission of internal adminNotes', () => {
  const storage = createMemoryStorage();
  const traderA: GovernanceActor = {
    uid: 'trader_a',
    email: 'a@example.com',
    displayName: 'Trader A',
    isAdmin: false,
  };
  const traderB: GovernanceActor = {
    uid: 'trader_b',
    email: 'b@example.com',
    displayName: 'Trader B',
    isAdmin: false,
  };
  const adminActor: GovernanceActor = {
    uid: 'admin_1',
    email: 'blacquebeat@gmail.com',
    displayName: 'Quant Admin',
    isAdmin: true,
  };

  assert.equal(
    validateProfileRequestInput({
      requestedName: 'Valid Name',
      reason: 'Need a trailing drawdown rule variant.',
      websiteReference: 'javascript:alert(1)',
    }).valid,
    false
  );
  assert.equal(
    validateProfileRequestInput({
      requestedName: 'Valid Name',
      reason: 'Need a trailing drawdown rule variant.',
      websiteReference: 'data:text/html,evil',
    }).valid,
    false
  );
  assert.equal(
    validateProfileRequestInput({
      requestedName: 'Valid Name',
      reason: 'Need a trailing drawdown rule variant.',
      websiteReference: 'https://example.com/rules',
    }).valid,
    true
  );

  const created = submitLocalProfileRequest({
    actor: traderA,
    requestedName: 'Custom 4% Daily / 8% Trailing Variant',
    reason: 'Benchmark intraday scalper under stricter daily equity cutoff.',
    websiteReference: 'https://example.com/specs',
    additionalInfo: 'NY 17:00 daily reset',
    storageOverride: storage,
  });
  assert.equal(created.status, 'submitted');
  assert.equal(created.ownerId, 'trader_a');
  assert.equal('adminNotes' in created, false);

  // Trader B cannot change status and cannot see Trader A's request
  assert.throws(
    () =>
      updateLocalProfileRequestStatus({
        actor: traderB,
        requestId: created.id,
        nextStatus: 'approved',
        storageOverride: storage,
      }),
    /PERMISSION_DENIED/
  );
  assert.equal(listLocalProfileRequests(traderB, storage).length, 0);

  // Admin writes an internal note + public message; Trader A gets statusMessageToUser ONLY, never adminNotes
  const updatedByAdmin = updateLocalProfileRequestStatus({
    actor: adminActor,
    requestId: created.id,
    nextStatus: 'under_review',
    statusMessageToUser: 'Reviewing requested drawdown parameters.',
    adminNotes: 'Internal pricing & compliance review note - confidential.',
    storageOverride: storage,
  });
  assert.equal('adminNotes' in updatedByAdmin, false);

  const traderAReqs = listLocalProfileRequests(traderA, storage);
  assert.equal(traderAReqs.length, 1);
  assert.equal(traderAReqs[0].status, 'under_review');
  assert.equal(traderAReqs[0].statusMessageToUser, 'Reviewing requested drawdown parameters.');
  assert.equal('adminNotes' in traderAReqs[0], false);

  const adminNotes = getLocalAdminNotesMap(adminActor, storage);
  assert.ok(adminNotes[`request_${created.id}`].adminNotes.includes('confidential'));
});

test('18. Request approval never auto-activates a profile, and version replacement preserves v1 snapshots & historical reports', () => {
  const storage = createMemoryStorage();
  const trader: GovernanceActor = {
    uid: 'trader_1',
    email: 'trader@example.com',
    displayName: 'Trader One',
    isAdmin: false,
  };
  const admin: GovernanceActor = {
    uid: 'admin_1',
    email: 'blacquebeat@gmail.com',
    displayName: 'Quant Admin',
    isAdmin: true,
  };

  const beforeProfilesCount = listLocalEvaluationProfiles(trader, storage).length;
  const req = submitLocalProfileRequest({
    actor: trader,
    requestedName: 'Requested 2-Step Balanced',
    reason: 'Evaluate swing system over 45 days.',
    storageOverride: storage,
  });

  // Approving request alone NEVER creates or activates an active profile
  updateLocalProfileRequestStatus({
    actor: admin,
    requestId: req.id,
    nextStatus: 'approved',
    statusMessageToUser: 'Approved for admin configuration.',
    storageOverride: storage,
  });
  assert.equal(listLocalEvaluationProfiles(trader, storage).length, beforeProfilesCount);

  // Admin saves request-backed profile as Draft -> still NOT active
  const draftProfile = makeProfile({
    id: 'sim_req_balanced',
    name: 'Sim Requested Balanced',
    status: 'draft',
    dailyLossLimitPct: 4,
    profitObjectivePct: 8,
  });
  saveLocalEvaluationProfile({
    actor: admin,
    profile: draftProfile,
    mode: 'create',
    requestId: req.id,
    storageOverride: storage,
  });
  assert.equal(
    listLocalEvaluationProfiles(trader, storage).some((p) => p.id === 'sim_req_balanced'),
    false
  );

  // Explicit activation publishes v1
  transitionLocalProfileStatus({
    actor: admin,
    profileId: 'sim_req_balanced',
    nextStatus: 'active',
    storageOverride: storage,
  });
  const activeV1 = listLocalEvaluationProfiles(trader, storage).find(
    (p) => p.id === 'sim_req_balanced'
  )!;
  assert.equal(activeV1.version, 1);

  // User runs evaluation against v1 and gets a historical report
  const bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T12:00:00Z', balance: 104_500, equity: 104_500 },
      { iso: '2026-09-03T12:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    [
      makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-02T12:00:00Z', 4500),
      makeTrade('T2', '2026-09-03T09:00:00Z', '2026-09-03T12:00:00Z', 4500),
    ]
  );
  const historicalReport = buildPropEvaluationBatchReport(bt, [activeV1], {
    ownerId: trader.uid,
    evaluatedAtUtc: '2026-09-10T00:00:00.000Z',
  });
  assert.equal(historicalReport.results[0].profileSnapshot.version, 1);
  assert.equal(historicalReport.results[0].profileSnapshot.dailyLossLimitPct, 4);

  // Admin replaces active configuration with v2 (stricter 2% daily drawdown)
  const replaced = saveLocalEvaluationProfile({
    actor: admin,
    profile: { ...activeV1, dailyLossLimitPct: 2 },
    mode: 'replace_version',
    changeSummary: 'Tighten daily loss limit to 2%',
    storageOverride: storage,
  });
  assert.equal(replaced.profile.version, 2);

  // Immutable v1 version snapshot & historical report v1 snapshot remain uncorrupted
  const versions = listLocalEvaluationProfileVersions('sim_req_balanced', admin, storage);
  const v1Rec = versions.find((v) => v.version === 1)!;
  const v2Rec = versions.find((v) => v.version === 2)!;
  assert.equal(v1Rec.publicationStatus, 'superseded');
  assert.equal(v1Rec.snapshot.dailyLossLimitPct, 4);
  assert.equal(v2Rec.publicationStatus, 'published');
  assert.equal(v2Rec.snapshot.dailyLossLimitPct, 2);
  assert.equal(historicalReport.results[0].profileSnapshot.version, 1);
  assert.equal(historicalReport.results[0].profileSnapshot.dailyLossLimitPct, 4);
});

test('19. Lossless evaluation history preserves >15 reports and >1000 timeline points without truncation, and QuotaExceededError is non-destructive', () => {
  const storage = createMemoryStorage();
  const points: EquityPoint[] = [];
  const start = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < 1200; i++) {
    const eq = 100_000 + i * 7;
    points.push({ time: start + i * 3600_000, balance: eq, equity: eq, drawdownAbs: 0, drawdownPct: 0 });
  }
  const bt = makeBacktestResult([], [
    makeTrade('T1', '2026-01-02T10:00:00Z', '2026-01-03T10:00:00Z', 4000),
  ]);
  bt.equityCurve = points;

  const manyReports = Array.from({ length: 20 }, (_, idx) =>
    buildPropEvaluationBatchReport(bt, [makeProfile({ id: `p_${idx}` })], {
      ownerId: 'user_lossless',
      sourceRunId: `pass_${idx + 1}`,
      sourcePassNumber: idx + 1,
      evaluatedAtUtc: `2026-09-${String(idx + 1).padStart(2, '0')}T12:00:00.000Z`,
    })
  );

  const saveOk = savePropEvaluationStore(
    'user_lossless',
    'strat_prop_1',
    {
      selectedProfileIds: ['p_0'],
      savedReports: manyReports,
      activeReportId: manyReports[0].id,
    },
    storage
  );
  assert.equal(saveOk.ok, true);

  const reloaded = loadPropEvaluationStore('user_lossless', 'strat_prop_1', storage);
  assert.equal(reloaded.status, 'loaded');
  assert.equal(reloaded.state.savedReports.length, 20);
  assert.equal(reloaded.state.savedReports[0].results[0].timeline.length, 1200);

  // Simulate QuotaExceededError on next write -> existing 20 reports remain untouched in storage
  const quotaStorage: StorageLike = {
    getItem: (k) => storage.getItem(k),
    removeItem: (k) => storage.removeItem(k),
    setItem: () => {
      const err = new Error('QuotaExceededError');
      (err as Error & { name: string }).name = 'QuotaExceededError';
      throw err;
    },
  };
  const extraReport = buildPropEvaluationBatchReport(bt, [makeProfile({ id: 'p_21' })], {
    ownerId: 'user_lossless',
    evaluatedAtUtc: '2026-09-29T12:00:00.000Z',
  });
  const saveFail = savePropEvaluationStore(
    'user_lossless',
    'strat_prop_1',
    {
      selectedProfileIds: ['p_0'],
      savedReports: [extraReport, ...manyReports],
      activeReportId: extraReport.id,
    },
    quotaStorage
  );
  assert.equal(saveFail.ok, false);
  assert.equal(saveFail.quotaExceeded, true);
  assert.equal(loadPropEvaluationStore('user_lossless', 'strat_prop_1', storage).state.savedReports.length, 20);

  // Merge helper deduplicates while preserving both local + cloud items
  const merged = mergeEvaluationReportHistory(manyReports, [extraReport]);
  assert.equal(merged.length, 21);
});

test('20. Strict evaluation identity matching prevents stale report bleed-through when switching Optimizer passes', () => {
  const pass1Bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T12:00:00Z', balance: 109_000, equity: 109_000 },
    ],
    [makeTrade('T1', '2026-09-01T09:00:00Z', '2026-09-02T12:00:00Z', 9000)],
    { id: 'BT-PASS-1' }
  );
  const pass2Bt = makeBacktestResult(
    [
      { iso: '2026-09-01T00:00:00Z', balance: 100_000, equity: 100_000 },
      { iso: '2026-09-02T12:00:00Z', balance: 96_000, equity: 96_000 },
    ],
    [makeTrade('T2', '2026-09-01T09:00:00Z', '2026-09-02T12:00:00Z', -4000)],
    {
      id: 'BT-PASS-2',
      config: {
        ...pass1Bt.config,
        params: { fast: 20, slow: 60 },
      },
    }
  );

  const reportPass1 = buildPropEvaluationBatchReport(pass1Bt, DEFAULT_PROP_EVALUATION_PROFILES.slice(0, 2), {
    ownerId: 'trader_1',
    sourceBacktestResultId: pass1Bt.id,
    sourcePassNumber: 1,
  });

  assert.equal(
    matchesEvaluationResultIdentity(reportPass1, pass1Bt, 'strat_prop_1', 'trader_1'),
    true
  );
  assert.equal(
    matchesEvaluationResultIdentity(reportPass1, pass2Bt, 'strat_prop_1', 'trader_1'),
    false
  );
  assert.equal(
    matchesEvaluationResultIdentity(reportPass1, pass1Bt, 'strat_prop_1', 'other_user'),
    false
  );
});

test('21. Affiliate URL validation blocks unsafe schemes, sanitizes links, and preserves historical version snapshots', () => {
  const storage = createMemoryStorage();
  const adminActor: GovernanceActor = {
    uid: 'admin_1',
    email: 'blacquebeat@gmail.com',
    displayName: 'Quant Admin',
    isAdmin: true,
  };

  assert.equal(sanitizeSafeExternalHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeExternalHttpUrl('data:text/html,<script>'), null);
  assert.equal(sanitizeSafeExternalHttpUrl('ftp://invalid.example.com'), null);
  assert.equal(
    sanitizeSafeExternalHttpUrl('  https://partner.example.com/?ref=mevo99  '),
    'https://partner.example.com/?ref=mevo99'
  );

  // Reject profile validation with unsafe affiliate URL scheme
  const invalidCheck = validatePropEvaluationProfile(
    makeProfile({ id: 'bad_aff_link', affiliateUrl: 'javascript:alert(1)' })
  );
  assert.equal(invalidCheck.valid, false);
  assert.ok(invalidCheck.errors.some((e) => /https:\/\/|http:\/\//i.test(e)));

  // Save v1 with initial affiliate URL
  const v1 = saveLocalEvaluationProfile({
    actor: adminActor,
    profile: makeProfile({
      id: 'aff_profile_1',
      name: 'Partner Alpha Challenge',
      status: 'active',
      affiliateUrl: 'https://partner.example.com/?ref=alpha_v1',
    }),
    mode: 'create',
    storageOverride: storage,
  });
  assert.equal(v1.profile.affiliateUrl, 'https://partner.example.com/?ref=alpha_v1');

  // Replace v1 -> v2 with updated affiliate URL and verify v1 snapshot retains original link
  const v2 = saveLocalEvaluationProfile({
    actor: adminActor,
    profile: {
      ...v1.profile,
      affiliateUrl: 'https://partner.example.com/?ref=alpha_v2',
    },
    mode: 'replace_version',
    changeSummary: 'Update affiliate campaign link',
    storageOverride: storage,
  });
  assert.equal(v2.profile.version, 2);
  assert.equal(v2.profile.affiliateUrl, 'https://partner.example.com/?ref=alpha_v2');

  const versions = listLocalEvaluationProfileVersions('aff_profile_1', adminActor, storage);
  assert.equal(versions.length, 2);
  const ver1 = versions.find((v) => v.version === 1);
  const ver2 = versions.find((v) => v.version === 2);
  assert.equal(ver1?.snapshot.affiliateUrl, 'https://partner.example.com/?ref=alpha_v1');
  assert.equal(ver2?.snapshot.affiliateUrl, 'https://partner.example.com/?ref=alpha_v2');
});
