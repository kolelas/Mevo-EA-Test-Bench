export type EngineType = 'pine' | 'mt5';

export type SimulationMode = 'quick_ohlc' | 'precision_tick';

export type ModellingMode =
  | 'real_ticks'
  | 'every_tick'
  | 'ohlc_1m'
  | 'open_prices';

export type OptimizationAlgorithm =
  | 'gemini_ai'
  | 'monte_carlo'
  | 'genetic'
  | 'slow_complete'
  | 'disabled';

export type MonteCarloMode =
  | 'bootstrap'
  | 'block_bootstrap'
  | 'stationary_bootstrap'
  | 'permutation'
  | 'execution_stress'
  | 'parameter_uncertainty'
  | 'regime_stress';

export type OptimizationCriterion =
  | 'profit_to_drawdown_max'
  | 'complex_max'
  | 'balance_max'
  | 'profit_factor_max'
  | 'expected_payoff_max'
  | 'drawdown_min'
  | 'recovery_factor_max'
  | 'sharpe_max';

export type Timeframe = 'M1' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D1';

export type TickQualityStatus = 'valid' | 'duplicate_skipped' | 'bad_quote' | 'gap_detected';

export type DatasetProvenanceType = 'synthetic' | 'downloaded' | 'uploaded';

export type TickQuoteProvenance =
  | 'authentic_bid_ask'
  | 'executed_trade_estimated_spread'
  | 'ohlc_derived_estimated'
  | 'synthetic_simulator';

export interface MissingPeriodGap {
  fromUtc: number;
  toUtc: number;
  durationMinutes: number;
}

export interface DataRejectionReasons {
  malformedRow: number;
  invalidTimestamp: number;
  invalidQuote: number;
  crossedSpread: number;
  duplicate: number;
}

export interface DataQualitySummary {
  datasetSource: string;
  quoteProvenance?: TickQuoteProvenance;
  recordsReceived: number;
  recordsAccepted: number;
  recordsRejected: number;
  recordsNormalized: number;
  headerSkipped: boolean;
  rejectionReasons: DataRejectionReasons;
  validationWarnings: string[];
  fingerprint: string;
  validatedAtUtc: string;
}

export interface AnalyticsMetricValidity {
  profitFactorDefined: boolean;
  sharpeDefined: boolean;
  sortinoDefined: boolean;
  calmarDefined: boolean;
  recoveryFactorDefined: boolean;
  undefinedReasons: string[];
}

export interface InstrumentSpec {
  contractSize: number;
  tickSize: number;
  tickValue: number;
  pipSize: number;
  marginLeverage: number;
  stopOutLevelPct: number;
  swapLongPerLot: number;
  swapShortPerLot: number;
  accountCurrency: string;
  baseCurrency?: string;
  quoteCurrency?: string;
  tripleSwapDay?: number | null; // 0=Sun..6=Sat UTC; null disables triple rollover (e.g. 24/7 crypto)
  rolloverHourUtc?: number; // UTC rollover hour (default 22)
  swapType?: 'usd_per_lot' | 'points' | 'percentage';
  conversionRateToAccountUsd?: number; // Optional explicit quote->USD conversion factor for crosses
}

export interface TickRecord {
  timestampUtc: number; // Unix ms UTC
  symbol: string;
  bid: number;
  ask: number;
  last?: number;
  volume: number;
  flags: string; // e.g. 'BID_ASK', 'TRADE', 'SYNC'
  quoteProvenance?: TickQuoteProvenance;
  source: string; // Single provenance label
  qualityStatus: TickQualityStatus;
}

export interface Bar {
  time: number; // Unix ms UTC (bar open)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  tickCount: number;
  avgSpread: number;
  closeBid: number;
  closeAsk: number;
}

export type StrategyParamValue = number | boolean | string;

export interface StrategyParam {
  key: string;
  label: string;
  type: 'int' | 'float' | 'bool' | 'string';
  defaultValue: StrategyParamValue;
  value: StrategyParamValue;
  min?: number;
  max?: number;
  step?: number;
}

export interface StrategyDiagnostic {
  line: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

export interface PineUnsupportedFeature {
  line: number;
  feature: string;
  reason: string;
}

export interface PineCompatibilityReport {
  supported: boolean;
  detectedConstructs: string[];
  unsupportedConstructs: PineUnsupportedFeature[];
}

export interface StrategyDefinition {
  id: string;
  name: string;
  engine: EngineType;
  version: string;
  description: string;
  code: string;
  params: StrategyParam[];
  compiledValid: boolean;
  diagnostics: StrategyDiagnostic[];
  usesDll?: boolean;
  pineCompatibility?: PineCompatibilityReport;
}

export interface TradeRecord {
  id: string;
  direction: 'long' | 'short';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  volume: number; // Lots or units
  sl: number | null;
  tp: number | null;
  grossPnl: number;
  commission: number;
  slippageCost: number;
  spreadCost: number;
  swapCost?: number;
  netPnl: number;
  returnPct: number;
  holdingBars: number;
  holdingMinutes: number;
  maeUsd?: number;
  mfeUsd?: number;
  maePct?: number;
  mfePct?: number;
  exitReason: 'signal' | 'stop_loss' | 'take_profit' | 'stop_out' | 'end_of_test';
  entryBarIndex: number;
  exitBarIndex: number;
  comment: string;
}

export interface EquityPoint {
  time: number;
  balance: number;
  equity: number;
  drawdownPct: number;
  drawdownAbs: number;
}

export interface IndicatorSeries {
  id: string;
  label: string;
  pane: 'overlay' | 'oscillator';
  color: string;
  values: (number | null)[];
}

export type ExecutionBackendMode =
  | 'pine_deterministic'
  | 'pine_unsupported'
  | 'mt5_terminal'
  | 'mt5_not_performed'
  | 'mt5_failed'
  | 'ts_research_approximation';

export interface BacktestConfig {
  strategyId: string;
  strategyName: string;
  engine: EngineType;
  symbol: string;
  provider: string;
  timeframe: Timeframe;
  dateFrom: string; // YYYY-MM-DD
  dateTo: string; // YYYY-MM-DD
  initialCapital: number;
  lotSize: number;
  commissionPerLot: number;
  spreadPips: number;
  slippagePips: number;
  simulationMode: SimulationMode;
  modellingMode?: ModellingMode;
  allowApproximateMt5Research?: boolean; // Must be explicitly opted-in; never silent
  params: Record<string, StrategyParamValue>;
}

export interface DirectionBreakdown {
  trades: number;
  winRate: number;
  netProfit: number;
  profitFactor: number;
  avgTrade: number;
}

export interface MonthlyReturn {
  month: string; // YYYY-MM
  trades: number;
  netProfit: number;
  returnPct: number;
}

export interface WalkForwardFoldResult {
  foldIndex: number;
  trainFrom: string;
  trainTo: string;
  testFrom: string;
  testTo: string;
  trainStartTs: number;
  trainEndTs: number;
  testStartTs: number;
  testEndTs: number;
  warmupBarsUsed?: number;
  trainBars: number;
  testBars: number;
  selectedParams: Record<string, StrategyParamValue>;
  trainNetProfit: number;
  trainSharpe: number;
  testTrades: number;
  testNetProfit: number;
  testSharpe: number;
  testMaxDrawdownPct: number;
}

export interface WalkForwardReport {
  status: 'OK' | 'INSUFFICIENT_DATA';
  mode: 'anchored' | 'rolling';
  folds: WalkForwardFoldResult[];
  holdoutFrom: string;
  holdoutTo: string;
  holdoutStartTs: number;
  holdoutEndTs: number;
  holdoutTrades: number;
  holdoutNetProfit: number;
  holdoutSharpe: number;
  combinedOosTrades: number;
  combinedOosNetProfit: number;
  combinedOosSharpe: number;
  combinedOosMaxDrawdownPct: number;
  parameterStabilityScore: number;
  zeroLeakageVerified: boolean;
  methodologyNote: string;
}

export interface WalkForwardSummary {
  inSampleTrades: number;
  inSampleNetProfit: number;
  inSampleSharpe: number;
  outOfSampleTrades: number;
  outOfSampleNetProfit: number;
  outOfSampleSharpe: number;
  lookAheadWarning: boolean;
  repaintingRisk: 'low' | 'moderate' | 'high';
  notes: string[];
}

export type MarketRegimeLabel =
  | 'trending_low_vol'
  | 'trending_high_vol'
  | 'ranging_low_vol'
  | 'ranging_high_vol';

export interface RegimeBreakdownRow {
  regime: MarketRegimeLabel;
  label: string;
  barCount: number;
  barSharePct: number;
  trades: number;
  winRate: number;
  netProfit: number;
  profitFactor: number;
}

export interface MarketRegimeAnalysis {
  dominantRegime: MarketRegimeLabel;
  hurstExponent: number;
  avgAdx: number;
  avgAtrPct: number;
  volatilityClusteringScore: number;
  breakdowns: RegimeBreakdownRow[];
  disclaimer: string;
}

export interface GridExposureMetrics {
  isGridOrMartingale: boolean;
  maxBasketLayers: number;
  maxOpenLots: number;
  maxMarginUsedUsd: number;
  maxMarginUtilizationPct: number;
  stopOutEvents: number;
  adverseMoveToStopOutPips: number | null;
  safetyWarning: string;
}

export interface TimestampSpacingReport {
  expectedStepMs: number;
  medianStepMs: number;
  irregularIntervals: number;
  missingBarIntervals: number;
  totalGapsMinutes: number;
  coefficientOfVariation: number;
  effectivePeriodsPerYear: number;
  isRegular: boolean;
  note: string;
}

export interface AdvancedQuantStats {
  barReturnMeanPct: number;
  barReturnMedianPct: number;
  barReturnStdDevPct: number;
  barReturnVariance: number;
  skewness: number;
  excessKurtosis: number;
  ci95MeanLowerPct: number;
  ci95MeanUpperPct: number;
  tStatistic: number;
  pValueApprox: number;
  hacTStatistic?: number;
  hacPValueApprox?: number;
  hacCi95LowerPct?: number;
  hacCi95UpperPct?: number;
  sharpeBarAnnualized: number;
  sortinoBarAnnualized: number;
  calmarRatio: number;
  recoveryFactor: number;
  ulcerIndex: number;
  returnConsistencyR2: number;
  tradeAutocorrelationLag1: number;
  outlierRemovedNetProfit: number;
  outlierRemovedProfitFactor: number;
  avgMaeUsd: number;
  avgMfeUsd: number;
  maxMaeUsd: number;
  maxMfeUsd: number;
  bayesianWinRateMeanPct: number;
  bayesianWinRateCi95: [number, number];
  deflatedSharpeRatio: number;
  dsrTrialVarianceUsed?: number;
  dsrTrialVarianceSource?: 'empirical_trials' | 'single_run' | 'fallback_disclosed';
  pboEstimatePct: number | null;
  timestampSpacing?: TimestampSpacingReport;
  sampleSizeAdequacy: 'insufficient' | 'marginal' | 'adequate';
  methodologyNotes: string[];
  descriptiveVsValidatedNotes?: {
    descriptive: string[];
    validated: string[];
  };
}

export interface BacktestAnalytics {
  netProfit: number;
  netProfitPct: number;
  grossProfit: number;
  grossLoss: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  maxDrawdownDurationBars: number;
  winRate: number;
  profitFactor: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  avgTradesPerDay: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  sharpeRatio: number;
  sortinoRatio: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  avgHoldingMinutes: number;
  longPerformance: DirectionBreakdown;
  shortPerformance: DirectionBreakdown;
  totalCommission: number;
  totalSlippage: number;
  totalSpreadCost: number;
  totalSwapCost: number;
  monthlyReturns: MonthlyReturn[];
  walkForward: WalkForwardSummary;
  advancedStats?: AdvancedQuantStats;
  regimeAnalysis?: MarketRegimeAnalysis;
  gridExposure?: GridExposureMetrics;
  metricValidity?: AnalyticsMetricValidity;
}

export interface BacktestLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface BacktestResult {
  id: string;
  createdAt: string;
  config: BacktestConfig;
  engineVersion: string;
  executionBackend: ExecutionBackendMode;
  executed: boolean;
  nonExecutionReason?: string;
  provenanceType: DatasetProvenanceType;
  isSyntheticData: boolean;
  dataQuality: {
    provider: string;
    totalTicksProcessed: number;
    validTicksPct: number;
    gapsDetected: number;
    duplicatesRemoved: number;
    isIncomplete: boolean;
    summary?: DataQualitySummary;
  };
  bars: Bar[];
  trades: TradeRecord[];
  equityCurve: EquityPoint[];
  indicators: IndicatorSeries[];
  analytics: BacktestAnalytics;
  executionTimeMs: number;
  logs: BacktestLogEntry[];
}

export type DatasetStorageScope =
  | 'cloud_persisted'
  | 'browser_cached'
  | 'session_only'
  | 'shared_archive'
  | 'synthetic_preset';

export interface DatasetInfo {
  symbol: string;
  name: string;
  assetClass: 'Forex' | 'Commodities' | 'Crypto' | 'Indices';
  provenanceType: DatasetProvenanceType;
  quoteProvenance?: TickQuoteProvenance;
  storageScope?: DatasetStorageScope;
  cloudChunkCount?: number;
  cloudSyncedAt?: string;
  cloudFingerprint?: string;
  isSynthetic: boolean;
  isIncomplete: boolean;
  provider: string;
  licenseNote: string;
  tickCount: number;
  dateFrom: string;
  dateTo: string;
  qualityScore: number;
  gapsDetected: number;
  duplicatesRemoved: number;
  missingPeriods?: MissingPeriodGap[];
  dataQualityReport?: DataQualitySummary;
  avgSpreadPips: number;
  spreadMinPips?: number;
  spreadMaxPips?: number;
  pipSize: number;
  contractSize: number;
  basePrice: number;
  volatility: number;
  instrumentSpec: InstrumentSpec;
  isLiveSynced?: boolean;
}

export interface OptimisationAxis {
  key: string;
  values: StrategyParamValue[];
}

export interface GenericAxisConfig {
  key: string;
  label: string;
  type: 'int' | 'float' | 'bool' | 'string';
  enabled: boolean;
  defaultValue: StrategyParamValue;
  start: number;
  end: number;
  step: number;
  includeFalse: boolean;
  includeTrue: boolean;
}

export const MEVO_APP_VERSION = '2.11.0';
export const CHECKPOINT_SCHEMA_VERSION = 2;

export type TestingLoopSearchMode = 'exhaustive' | 'heuristic';

export type TestingLoopStatus =
  | 'idle'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'resuming'
  | 'time_expired'
  | 'completed'
  | 'exhausted'
  | 'cancelled'
  | 'failed';

export interface BestRunsByCriteria {
  bestProfitFactor: OptimisationRun | null;
  bestBalance: OptimisationRun | null;
  lowestDrawdown: OptimisationRun | null;
  bestNetProfit: OptimisationRun | null;
}

export interface TestingLoopCheckpoint {
  checkpointVersion?: number;
  integrityHash?: string;
  searchMode?: TestingLoopSearchMode;
  testRunId: string;
  strategyId: string;
  symbol: string;
  timeframe: Timeframe;
  algorithm: OptimizationAlgorithm;
  criterion: OptimizationCriterion;
  configSpaceHash: string;
  totalConfigurationSpace: number;
  totalConfigurationSpaceBig?: string;
  remainingCombinations: number;
  testedFingerprints: string[];
  cursorIndex: number;
  cursorIndexBig?: string;
  fallbackCursorBig?: string;
  priorityCursor?: number;
  drawAttemptCursor?: number;
  exhaustivelyTraversed?: boolean;
  generation?: number;
  populationGenomes?: number[][];
  rngState?: number;
  timeBudgetMs?: number;
  elapsedActiveMs?: number;
  status: TestingLoopStatus;
  terminationReason?: string;
  pausedAtUtc?: string;
  updatedAtUtc: string;
}

export interface OptimisationRun {
  id: string;
  passNumber: number;
  generation?: number;
  params: Record<string, StrategyParamValue>;
  netProfit: number;
  netProfitPct: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  profitToDrawdownRatio: number;
  profitFactor: number;
  winRate: number;
  sharpeRatio: number;
  deflatedSharpeRatio?: number;
  neighborhoodStability?: number;
  recoveryFactor: number;
  expectedPayoff: number;
  complexScore: number;
  criterionScore: number;
  totalTrades: number;
  winningTrades: number;
  bestTradePnl: number;
  isOverfitWarning?: boolean;
  // Full run traceability
  configId?: string;
  configFingerprint?: string;
  datasetId?: string;
  datasetVersion?: string;
  testRunId?: string;
  executedAtUtc?: string;
  status?: 'completed' | 'skipped' | 'failed';
  appVersion?: string;
}

export interface OptimisationSearchOptions {
  axes: OptimisationAxis[];
  algorithm?: OptimizationAlgorithm;
  criterion?: OptimizationCriterion;
  stopOnProfitable: boolean;
  minNetProfit: number;
  minWinningTrades: number;
  maxCombinations?: number;
  timeBudgetMs?: number;
  nowMs?: () => number;
  priorityCombinations?: Record<string, StrategyParamValue>[];
  seed?: number;
  testRunId?: string;
  resumeCheckpoint?: TestingLoopCheckpoint | null;
  priorRuns?: OptimisationRun[];
  shouldPause?: () => boolean;
  shouldCancel?: () => boolean;
  configSpaceHash?: string;
  totalConfigurationSpace?: number;
  totalConfigurationSpaceBig?: string;
}

export interface OptimisationSearchSummary {
  runs: OptimisationRun[];
  top10ByProfitToDrawdown: OptimisationRun[];
  bestByCriteria?: BestRunsByCriteria;
  algorithm: OptimizationAlgorithm;
  searchMode?: TestingLoopSearchMode;
  criterion: OptimizationCriterion;
  totalPlanned: number;
  totalExecuted: number;
  generationsCompleted?: number;
  profitableCount: number;
  stoppedEarly: boolean;
  foundProfitable: boolean;
  pboEstimatePct?: number | null;
  elapsedMs: number;
  timeBudgetMs?: number;
  elapsedActiveMs?: number;
  spaceExhausted?: boolean;
  // Traceability metadata linking optimisation results to exact inputs & dataset provenance
  testRunId?: string;
  loopStatus?: TestingLoopStatus;
  terminationReason?: string;
  totalConfigurationSpace?: number;
  totalConfigurationSpaceBig?: string;
  remainingCombinations?: number;
  appVersion?: string;
  datasetId?: string;
  datasetVersion?: string;
  checkpoint?: TestingLoopCheckpoint;
  archiveVersion?: number;
  archiveChunkCount?: number;
  archiveTotalRuns?: number;
  archiveTotalFingerprints?: number;
  archiveChunkManifest?: OptimisationArchiveChunkBoundary[];
  archiveComplete?: boolean;
  archiveFingerprint?: string;
  archiveVerified?: boolean;
  archiveVerificationStatus?: OptimisationArchiveVerificationStatus;
  archiveVerificationError?: string;
  archiveGenerationId?: string;
  strategyId?: string;
  strategyName?: string;
  symbol?: string;
  timeframe?: Timeframe;
  dateFrom?: string;
  dateTo?: string;
  initialCapital?: number;
  modellingMode?: ModellingMode;
  provider?: string;
  provenanceType?: DatasetProvenanceType;
  quoteProvenance?: TickQuoteProvenance;
  isSyntheticData?: boolean;
  datasetFingerprint?: string;
  createdAt?: string;
}

export type OptimisationArchiveVerificationStatus =
  | 'verified'
  | 'unverified_legacy'
  | 'incomplete'
  | 'corrupt';

export type OptimisationGenerationStatus = 'staging' | 'published' | 'obsolete';

export interface OptimisationArchiveChunkBoundary {
  chunkId: string;
  chunkIndex: number;
  chunkType: 'runs' | 'fingerprints';
  startOffset: number;
  endOffset: number;
  count: number;
  contentSha256: string;
}

export interface UserOptimisationArchiveManifest {
  ownerId: string;
  strategyId: string;
  evaluatedCount: number;
  summaryPayload: OptimisationSearchSummary;
  chunkCount?: number;
  chunkIds?: string[];
  archiveComplete?: boolean;
  archiveFingerprint?: string;
  activeGenerationId?: string;
  writeSequence?: number;
}

export interface UserOptimisationGenerationManifest {
  ownerId: string;
  strategyId: string;
  generationId: string;
  status: OptimisationGenerationStatus;
  evaluatedCount: number;
  summaryPayload: OptimisationSearchSummary;
  chunkCount: number;
  chunkIds: string[];
  archiveComplete: boolean;
  archiveFingerprint: string;
}

export interface UserOptimisationChunkRecord {
  ownerId?: string;
  strategyId?: string;
  generationId?: string;
  chunkId: string;
  chunkIndex: number;
  chunkType: 'runs' | 'fingerprints';
  startOffset?: number;
  endOffset?: number;
  count: number;
  contentSha256?: string;
  runs?: OptimisationRun[];
  fingerprints?: string[];
}

export interface GeminiAxisDirective {
  key: string;
  enabled: boolean;
  start?: number;
  end?: number;
  step?: number;
  includeFalse?: boolean;
  includeTrue?: boolean;
}

export interface GeminiCombinationPlan {
  model: string;
  hypothesisStatus: 'research_hypothesis_untested' | 'deterministically_tested';
  strategyDiagnosis: string;
  rationale: string;
  axisDirectives: GeminiAxisDirective[];
  priorityCombinations: {
    label: string;
    params: Record<string, StrategyParamValue>;
  }[];
  generatedAt: string;
}

export interface MonteCarloSimulationOptions {
  iterations: number;
  mode: MonteCarloMode;
  drawdownBreachThresholdPct?: number;
  stressNoisePct?: number;
  skipProbabilityPct?: number;
  blockLength?: number;
  spreadMultiplier?: number;
  slippageShockPips?: number;
  tradeRegimes?: MarketRegimeLabel[];
  neighboringRunProfits?: number[];
  seed?: number;
}

export interface MonteCarloPercentilePoint {
  step: number;
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  baseline: number;
}

export interface MonteCarloHistogramBin {
  label: string;
  min: number;
  max: number;
  count: number;
  pct: number;
}

export interface MonteCarloResult {
  mode: MonteCarloMode;
  iterations: number;
  tradeCount: number;
  initialCapital: number;
  drawdownBreachThresholdPct: number;
  baselineNetProfit: number;
  baselineMaxDrawdownPct: number;
  meanNetProfit: number;
  medianNetProfit: number;
  p5NetProfit: number;
  p95NetProfit: number;
  minNetProfit: number;
  maxNetProfit: number;
  medianMaxDrawdownPct: number;
  p95MaxDrawdownPct: number;
  p99MaxDrawdownPct: number;
  worstMaxDrawdownPct: number;
  profitProbabilityPct: number;
  lossProbabilityPct: number;
  drawdownBreachProbabilityPct: number;
  actualRuinProbabilityPct: number;
  medianReturnToDdRatio: number;
  percentileBands: MonteCarloPercentilePoint[];
  sampledPaths: number[][];
  profitHistogram: MonteCarloHistogramBin[];
  drawdownHistogram: MonteCarloHistogramBin[];
  assumptions: string[];
  limitations: string[];
  elapsedMs: number;
}

export interface Mt5TerminalStatus {
  available: boolean;
  platform: string;
  terminalPath: string | null;
  metaEditorPath: string | null;
  terminalVersion: string | null;
  reason: string;
}

export type Mt5CompileStatus = 'not_run' | 'compiled' | 'failed';
export type Mt5ExecutionStatus = 'not_performed' | 'executed' | 'failed';

export interface Mt5ReportValidation {
  valid: boolean;
  dealsParsed: number;
  pairedTrades: number;
  unmatchedOpenDeals: number;
  unmatchedCloseDeals: number;
  reconciledNetProfit: number;
  reportedNetProfit: number | null;
  netProfitDelta: number | null;
  errors: string[];
  warnings: string[];
}

export interface Mt5ExecutionResponse {
  status: Mt5ExecutionStatus;
  reason: string;
  terminalVersion: string | null;
  brokerServer: string | null;
  eaSha256: string;
  setSha256: string;
  verifiedParity: boolean;
  compilation?: {
    status: Mt5CompileStatus;
    ex5Path: string | null;
    ex5Exists: boolean;
    mq5Sha256: string;
    ex5Sha256: string | null;
    logExcerpt: string;
    errors: number;
    warnings: number;
  };
  execution?: {
    status: Mt5ExecutionStatus;
    exitCode: number | null;
    reportGenerated: boolean;
  };
  reportValidation?: Mt5ReportValidation;
  trades: TradeRecord[];
  summary: Record<string, string>;
}

export type SupervisorVerdictCode =
  | 'APPROVE'
  | 'REQUEST_CHANGES'
  | 'BLOCKED'
  | 'INSUFFICIENT_EVIDENCE';

export type SupervisorSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export interface SupervisorFinding {
  id: string;
  severity: SupervisorSeverity;
  file: string;
  lines: string;
  description: string;
  whyItMatters: string;
  reproductionSteps: string;
  recommendedCorrection: string;
  requiredVerificationTest: string;
  resolved?: boolean;
  importedResolvedClaimed?: boolean;
}

export interface SupervisorVerdict {
  packageId: string;
  mode: 'manual_chatgpt_free' | 'openai_api';
  isAutomaticallySupervised: boolean;
  model: string;
  verdict: SupervisorVerdictCode;
  summary: string;
  findings: SupervisorFinding[];
  reviewedAt: string;
  commitSha?: string;
  reviewPackageHash?: string;
  hashMatched?: boolean;
  bindingStatus?: 'MATCHED' | 'MISMATCH' | 'UNBOUND';
  tokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  estimatedCostUsd?: number;
}

export interface SupervisorReviewPackage {
  packageId: string;
  createdAt: string;
  phase: string;
  gitCommitSha: string;
  diffAvailable: boolean;
  reviewPackageHash: string;
  taskAndAcceptanceCriteria: string;
  changedFiles: string[];
  relevantFiles: { path: string; excerpt: string }[];
  codeDiffs: string;
  testCommandsAndOutput: string;
  quantitativeFormulas: string[];
  knownLimitationsAndDefects: string[];
  questionsForSupervisor: string[];
}

export type AppSection =
  | 'dashboard'
  | 'strategy-lab'
  | 'workspace'
  | 'market-data'
  | 'optimisation'
  | 'analytics'
  | 'admin-archive'
  | 'admin-evaluation'
  | 'supervisor'
  | 'roadmap';

export type ArchiveSourceId = 'dukascopy' | 'binance_vision' | 'csv_bulk' | 'mt5_export';

export interface AuthUserProfile {
  uid: string;
  email: string;
  displayName: string;
  role: 'admin' | 'user';
}

export interface MarketArchiveChunkIndexEntry {
  chunkId: string;
  fromUtc: number;
  toUtc: number;
  count: number;
}

export interface MarketArchiveSummary {
  symbol: string;
  provider: string;
  archiveSource: ArchiveSourceId;
  provenanceType: DatasetProvenanceType;
  quoteProvenance?: TickQuoteProvenance;
  assetClass: 'Forex' | 'Commodities' | 'Crypto' | 'Indices';
  description: string;
  published: boolean;
  avgSpreadPips: number;
  pipSize: number;
  contractSize: number;
  fromUtc: number;
  toUtc: number;
  totalTicks: number;
  chunkCount: number;
  chunkIndex: MarketArchiveChunkIndexEntry[];
  instrumentSpec: InstrumentSpec;
  dataQuality?: DataQualitySummary;
}

export interface MarketArchiveChunkRecord {
  symbol: string;
  chunkId: string;
  published: boolean;
  source: string;
  quoteProvenance?: TickQuoteProvenance;
  flags?: string;
  fromUtc: number;
  toUtc: number;
  count: number;
  t: number[];
  b: number[];
  a: number[];
  v: number[];
  l?: number[];
}

export interface UserProjectConfigRecord {
  ownerId: string;
  projectId: string;
  activeStrategyId: string;
  config: BacktestConfig;
}

export interface ArchiveChunkValidationResult {
  valid: boolean;
  estimatedBytes: number;
  errors: string[];
}

export interface UserDatasetCloudManifest {
  ownerId: string;
  symbol: string;
  dataset: DatasetInfo;
  chunkCount: number;
  totalTicks: number;
  fromUtc: number;
  toUtc: number;
  chunkIndex: MarketArchiveChunkIndexEntry[];
  fingerprint: string;
  uploadComplete: boolean;
  committedChunks: number;
  plannedChunks: number;
}

export interface UserDatasetChunkRecord {
  ownerId: string;
  symbol: string;
  chunkId: string;
  source: string;
  quoteProvenance?: TickQuoteProvenance;
  flags?: string;
  fromUtc: number;
  toUtc: number;
  count: number;
  t: number[];
  b: number[];
  a: number[];
  v: number[];
  l?: number[];
}

export type PropEvaluationDailyLossBasis = 'balance' | 'equity' | 'max_balance_equity';

export type PropEvaluationOverallLossBasis = 'initial_balance' | 'trailing_high_water';

export type PropEvaluationOverallBreachBasis = 'equity' | 'balance' | 'min_balance_equity';

export type PropEvaluationProfileStatus = 'draft' | 'active' | 'inactive' | 'archived';

export type PropEvaluationProfileCategory =
  | 'two_step'
  | 'one_step'
  | 'sprint'
  | 'consistency'
  | 'swing'
  | 'custom_fictional';

export type PropEvaluationStatus = 'passed' | 'failed' | 'compliant_ended' | 'incomplete';

export type PropEvaluationFailureCategory =
  | 'none'
  | 'daily_drawdown'
  | 'overall_drawdown'
  | 'duration_limit'
  | 'consistency_unmet'
  | 'min_days_unmet'
  | 'incomplete_data'
  | 'invalid_profile';

export interface PropEvaluationRuleToggles {
  dailyLossEnabled?: boolean;
  overallLossEnabled?: boolean;
  profitObjectiveEnabled?: boolean;
  minTradingDaysEnabled?: boolean;
  minTradesEnabled?: boolean;
  consistencyEnabled?: boolean;
  recoveryEnabled?: boolean;
  durationLimitEnabled?: boolean;
}

export interface PropEvaluationRuleDescriptions {
  daily?: string;
  overall?: string;
  profit?: string;
  consistency?: string;
  recovery?: string;
  duration?: string;
}

export interface PropEvaluationStagedObjectives {
  phase1Pct: number;
  phase2Pct?: number | null;
}

export interface PropEvaluationProfile {
  id: string;
  name: string;
  description?: string;
  affiliateUrl?: string;
  category?: PropEvaluationProfileCategory;
  status?: PropEvaluationProfileStatus;
  version?: number;
  versionId?: string;
  createdAtUtc?: string;
  updatedAtUtc?: string;
  effectiveDateUtc?: string | null;
  publishedAtUtc?: string | null;
  createdByAdminId?: string;
  updatedByAdminId?: string;
  sourceRequestId?: string | null;
  pendingSupersessionVersionIds?: string[];
  usageCount?: number;
  isFictional: true;
  initialBalance: number;
  accountCurrency?: string;
  startingEquity?: number;
  startingBalance?: number;
  scalingFactor?: number;
  accountMetadata?: string;
  maxCalendarDays: number | null;
  maxTradingDays: number | null;
  dailyLossLimitPct: number;
  dailyLossBasis: PropEvaluationDailyLossBasis;
  dailyResetBoundaryMode?: 'calendar_day' | 'session_cutoff';
  maxOverallLossPct: number;
  overallLossBasis: PropEvaluationOverallLossBasis;
  overallBreachBasis?: PropEvaluationOverallBreachBasis;
  overallTrailingLockAtInitial?: boolean;
  profitObjectivePct: number;
  stagedObjectives?: PropEvaluationStagedObjectives | null;
  completionConditionMode?: 'all_required_rules' | 'profit_and_min_days_only';
  minTradingDays: number;
  minTrades: number;
  maxSingleDayProfitSharePct: number | null;
  consistencyMethod?: 'positive_day_share' | 'net_profit_share';
  recoveryRequiredAfterWarningPct: number | null;
  warningThresholdPct?: number | null;
  tradingDayDefinition?: 'entry_or_exit_trade' | 'closed_trade_day';
  rulePriority?: 'loss_before_profit' | 'strict_chronological';
  ruleToggles?: PropEvaluationRuleToggles;
  ruleDescriptions?: PropEvaluationRuleDescriptions;
  resetTimezone: string;
  resetHourLocal: number;
  sourceTag?: 'preset' | 'admin' | 'custom';
}

export interface PropEvaluationCatalogMeta {
  initialized: boolean;
  updatedAtUtc: string;
  updatedByAdminId: string;
}

export interface PropEvaluationProfileVersion {
  versionId: string;
  profileId: string;
  version: number;
  publicationStatus: 'draft' | 'published' | 'superseded' | 'archived';
  publishedAtUtc: string | null;
  createdAtUtc: string;
  publishedByAdminId: string;
  changeSummary?: string;
  snapshot: PropEvaluationProfile;
}

export type PropEvaluationRequestStatus =
  | 'submitted'
  | 'under_review'
  | 'approved'
  | 'rejected'
  | 'more_info_required';

export interface PropEvaluationProfileRequest {
  id: string;
  ownerId: string;
  requesterDisplayName: string;
  requesterEmail: string;
  requestedName: string;
  reason: string;
  websiteReference: string;
  additionalInfo: string;
  submittedAtUtc: string;
  updatedAtUtc: string;
  status: PropEvaluationRequestStatus;
  statusMessageToUser?: string;
  linkedProfileId?: string | null;
  linkedVersionId?: string | null;
  completedAtUtc?: string | null;
}

export interface PropEvaluationAdminNoteRecord {
  id: string;
  targetType: 'profile' | 'request';
  targetId: string;
  adminNotes: string;
  updatedAtUtc: string;
  updatedByAdminId: string;
}

export type PropEvaluationAuditAction =
  | 'profile_created'
  | 'profile_updated_draft'
  | 'profile_duplicated'
  | 'profile_version_replaced'
  | 'profile_activated'
  | 'profile_deactivated'
  | 'profile_archived'
  | 'request_reviewed'
  | 'request_more_info'
  | 'request_approved'
  | 'request_rejected'
  | 'request_completed';

export interface PropEvaluationAuditLogEntry {
  id: string;
  adminUid: string;
  action: PropEvaluationAuditAction;
  profileId: string;
  profileName?: string;
  previousVersion: number | null;
  newVersion: number | null;
  changedParameters: string[];
  timestampUtc: string;
  publicationStatus: string;
  requestId?: string | null;
  note?: string;
  operationFingerprint?: string;
  operationMode?: string;
}

export type PropEvaluationEventType =
  | 'evaluation_started'
  | 'daily_reset'
  | 'trade_closed'
  | 'warning_recovery_triggered'
  | 'profit_objective_reached'
  | 'daily_drawdown_breach'
  | 'overall_drawdown_breach'
  | 'duration_limit_exceeded'
  | 'evaluation_passed'
  | 'evaluation_compliant_ended'
  | 'evaluation_incomplete';

export interface PropEvaluationEvent {
  id: string;
  timestampUtc: number;
  timestampIso: string;
  tradingDayKey: string;
  type: PropEvaluationEventType;
  severity: 'info' | 'warn' | 'pass' | 'fail';
  message: string;
  balance: number;
  equity: number;
  dailyDrawdownPct: number;
  overallDrawdownPct: number;
}

export interface PropEvaluationTimelinePoint {
  time: number;
  tradingDayKey: string;
  scaledBalance: number;
  scaledEquity: number;
  profitObjectiveTarget: number;
  dailyFloorBalance: number;
  overallFloorBalance: number;
  dailyDrawdownPct: number;
  overallDrawdownPct: number;
  underwaterPct: number;
  highWaterMark: number;
  profitProgressPct: number;
}

export interface PropEvaluationDailySnapshot {
  tradingDayKey: string;
  dayNumber: number;
  startBalance: number;
  startEquity: number;
  dailyFloor: number;
  endBalance: number;
  endEquity: number;
  dayPnl: number;
  tradesCount: number;
  maxDailyDrawdownPct: number;
  maxOverallDrawdownPct: number;
  breached: boolean;
}

export interface PropEvaluationRunResult {
  profileId: string;
  profileName: string;
  profileVersion?: number;
  profileVersionId?: string;
  profileSnapshot: PropEvaluationProfile;
  status: PropEvaluationStatus;
  failureReason: string | null;
  failureCategory: PropEvaluationFailureCategory;
  breachTimestampUtc: number | null;
  breachTimestampIso: string | null;
  passedTimestampUtc: number | null;
  passedTimestampIso: string | null;
  startTimestampUtc: number | null;
  endTimestampUtc: number | null;
  compliantDurationMs: number;
  compliantCalendarDays: number;
  activeTradingDays: number;
  tradesEvaluated: number;
  finalBalance: number;
  finalEquity: number;
  netReturnPct: number;
  profitObjectiveTargetAmount: number;
  profitObjectiveProgressPct: number;
  profitObjectiveReached: boolean;
  maxDailyDrawdownPct: number;
  maxOverallDrawdownPct: number;
  consistencyMaxDaySharePct: number | null;
  consistencyCompliant: boolean;
  minTradingDaysMet: boolean;
  minTradesMet: boolean;
  recoveryRuleTriggered: boolean;
  recoveryRuleMet: boolean;
  ruleCompliancePct: number;
  simulationHash: string;
  timeline: PropEvaluationTimelinePoint[];
  dailySnapshots: PropEvaluationDailySnapshot[];
  events: PropEvaluationEvent[];
  validationErrors: string[];
}

export interface PropEvaluationSummaryStats {
  totalProfilesTested: number;
  simulatedPasses: number;
  simulatedFailures: number;
  compliantEndedCount: number;
  incompleteEvaluations: number;
  simulatedPassRatePct: number;
  averageDurationDays: number;
  longestCompliantDurationDays: number;
  averageMaxDrawdownPct: number;
  mostCommonFailureReason: string;
}

export interface PropEvaluationBatchReport {
  id: string;
  ownerId?: string;
  engineVersion: string;
  evaluatedAtUtc: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  timeframe: Timeframe;
  dateFrom: string;
  dateTo: string;
  sourceBacktestResultId?: string | null;
  sourceRunId: string | null;
  sourcePassNumber: number | null;
  sourceConfigFingerprint: string;
  profileVersionSetKey?: string;
  datasetProvider: string;
  datasetProvenanceType: DatasetProvenanceType;
  isSyntheticData: boolean;
  datasetFingerprint: string;
  simulationDisclaimer: string;
  interrupted: boolean;
  batchHash: string;
  summary: PropEvaluationSummaryStats;
  results: PropEvaluationRunResult[];
}

export interface VerifiedAffiliatePartnerRecord {
  id: string;
  displayLabel: string;
  verificationStatus: 'unconfigured' | 'verified';
  disclosureText: string;
  destinationUrl?: string;
}

export interface AffiliateLinkResolverContract {
  readonly listVerifiedPartners: () => VerifiedAffiliatePartnerRecord[];
  readonly resolvePartnerUrl: (partnerId: string) => string | null;
}

