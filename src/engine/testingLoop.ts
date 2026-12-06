import {
  BacktestConfig,
  CHECKPOINT_SCHEMA_VERSION,
  DatasetInfo,
  GenericAxisConfig,
  MEVO_APP_VERSION,
  OptimizationAlgorithm,
  OptimisationAxis,
  OptimisationRun,
  StrategyDefinition,
  StrategyParamValue,
  TestingLoopCheckpoint,
  TestingLoopSearchMode,
  TestingLoopStatus,
} from '../types/quant';
import {
  axesConfigToOptimisationAxes,
  estimateTotalCombinationSpace,
} from './genericOptimiser';
import { computeConfigFingerprint } from './workspaceHelpers';

export { CHECKPOINT_SCHEMA_VERSION };
export const TESTING_LOOP_SAFETY_CAP = 50_000;

export function resolveAlgorithmSearchMode(algorithm: OptimizationAlgorithm): TestingLoopSearchMode {
  if (algorithm === 'genetic' || algorithm === 'monte_carlo' || algorithm === 'gemini_ai') {
    return 'heuristic';
  }
  return 'exhaustive';
}

export function computeBigIntCombinationSpace(axes: OptimisationAxis[]): bigint {
  if (!Array.isArray(axes) || axes.length === 0) return 1n;
  let total = 1n;
  for (const ax of axes) {
    total *= BigInt(Math.max(1, ax.values.length));
  }
  return total;
}

export function clampBigIntToNumber(val: bigint): number {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  return val > maxSafe ? Number.MAX_SAFE_INTEGER : Number(val);
}

/**
 * Decodes an exact mixed-radix candidate at `indexBig` in O(axes.length) memory,
 * supporting arbitrarily large configuration spaces well beyond 50,000 without
 * materializing an in-memory combos array.
 */
export function decodeMixedRadixCandidate(
  indexBig: bigint,
  axes: OptimisationAxis[],
  baseParams: Record<string, StrategyParamValue>
): Record<string, StrategyParamValue> {
  const candidate: Record<string, StrategyParamValue> = { ...baseParams };
  if (axes.length === 0) return candidate;
  let rem = indexBig >= 0n ? indexBig : 0n;
  for (let d = axes.length - 1; d >= 0; d--) {
    const len = BigInt(Math.max(1, axes[d].values.length));
    const idx = Number(rem % len);
    rem /= len;
    candidate[axes[d].key] = axes[d].values[idx];
  }
  return candidate;
}

function fnv1a32(input: string, seed = 2166136261): string {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).padStart(7, '0');
}

export function computeCheckpointIntegrityHash(
  checkpoint: Omit<TestingLoopCheckpoint, 'integrityHash'>
): string {
  const canonical = JSON.stringify({
    checkpointVersion: checkpoint.checkpointVersion ?? CHECKPOINT_SCHEMA_VERSION,
    searchMode: checkpoint.searchMode ?? resolveAlgorithmSearchMode(checkpoint.algorithm),
    testRunId: checkpoint.testRunId,
    strategyId: checkpoint.strategyId,
    symbol: checkpoint.symbol,
    timeframe: checkpoint.timeframe,
    algorithm: checkpoint.algorithm,
    criterion: checkpoint.criterion,
    configSpaceHash: checkpoint.configSpaceHash,
    totalConfigurationSpace: checkpoint.totalConfigurationSpace,
    totalConfigurationSpaceBig:
      checkpoint.totalConfigurationSpaceBig ?? String(checkpoint.totalConfigurationSpace),
    remainingCombinations: checkpoint.remainingCombinations,
    testedFingerprints: checkpoint.testedFingerprints,
    cursorIndex: checkpoint.cursorIndex,
    cursorIndexBig: checkpoint.cursorIndexBig ?? String(checkpoint.cursorIndex),
    priorityCursor: checkpoint.priorityCursor ?? 0,
    drawAttemptCursor: checkpoint.drawAttemptCursor ?? 0,
    exhaustivelyTraversed: Boolean(checkpoint.exhaustivelyTraversed),
    generation: checkpoint.generation ?? null,
    populationGenomes: checkpoint.populationGenomes ?? null,
    rngState: checkpoint.rngState ?? null,
    status: checkpoint.status,
  });
  return `ck2_${fnv1a32(canonical, 2166136261)}${fnv1a32(canonical, 33554467)}`;
}

export function finalizeCheckpoint(
  draft: Omit<TestingLoopCheckpoint, 'checkpointVersion' | 'integrityHash'>
): TestingLoopCheckpoint {
  const withVersion: Omit<TestingLoopCheckpoint, 'integrityHash'> = {
    ...draft,
    checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
    searchMode: draft.searchMode ?? resolveAlgorithmSearchMode(draft.algorithm),
    totalConfigurationSpaceBig:
      draft.totalConfigurationSpaceBig ?? String(draft.totalConfigurationSpace),
    cursorIndexBig: draft.cursorIndexBig ?? String(draft.cursorIndex),
  };
  return {
    ...withVersion,
    integrityHash: computeCheckpointIntegrityHash(withVersion),
  };
}

export interface CheckpointValidationResult {
  valid: boolean;
  status: 'valid' | 'migrated' | 'corrupt' | 'incompatible_version';
  migratedFromVersion?: number;
  checkpoint?: TestingLoopCheckpoint;
  reason?: string;
}

export function validateAndMigrateCheckpoint(
  raw: unknown
): CheckpointValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      status: 'corrupt',
      reason: 'Checkpoint payload is missing or malformed.',
    };
  }
  const cp = raw as Partial<TestingLoopCheckpoint>;
  if (
    typeof cp.testRunId !== 'string' ||
    !cp.testRunId ||
    typeof cp.strategyId !== 'string' ||
    !cp.strategyId ||
    typeof cp.configSpaceHash !== 'string' ||
    !cp.configSpaceHash ||
    typeof cp.algorithm !== 'string' ||
    !Array.isArray(cp.testedFingerprints)
  ) {
    return {
      valid: false,
      status: 'corrupt',
      reason: 'Checkpoint is missing required identity or fingerprint state.',
    };
  }

  if (
    typeof cp.cursorIndex !== 'number' ||
    !Number.isFinite(cp.cursorIndex) ||
    cp.cursorIndex < 0 ||
    typeof cp.totalConfigurationSpace !== 'number' ||
    !Number.isFinite(cp.totalConfigurationSpace) ||
    cp.totalConfigurationSpace < 0 ||
    typeof cp.remainingCombinations !== 'number' ||
    !Number.isFinite(cp.remainingCombinations) ||
    cp.remainingCombinations < 0
  ) {
    return {
      valid: false,
      status: 'corrupt',
      reason: 'Checkpoint cursor or configuration space bounds are corrupted.',
    };
  }

  if (cp.cursorIndexBig !== undefined) {
    try {
      const parsed = BigInt(cp.cursorIndexBig);
      if (parsed < 0n) {
        return {
          valid: false,
          status: 'corrupt',
          reason: 'Checkpoint BigInt cursor cannot be negative.',
        };
      }
    } catch {
      return {
        valid: false,
        status: 'corrupt',
        reason: 'Checkpoint BigInt cursor is not a valid integer.',
      };
    }
  }

  const version = cp.checkpointVersion;
  if (version !== undefined) {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return {
        valid: false,
        status: 'corrupt',
        reason: 'Checkpoint schema version is invalid.',
      };
    }
    if (version > CHECKPOINT_SCHEMA_VERSION) {
      return {
        valid: false,
        status: 'incompatible_version',
        reason: `Checkpoint schema v${version} is newer than supported v${CHECKPOINT_SCHEMA_VERSION}. Reset checkpoint to run in this build.`,
      };
    }
  }

  // Legacy v1 migration path (no checkpointVersion or checkpointVersion === 1)
  if (version === undefined || version < CHECKPOINT_SCHEMA_VERSION) {
    const migrated = finalizeCheckpoint({
      ...(cp as TestingLoopCheckpoint),
      searchMode: cp.searchMode ?? resolveAlgorithmSearchMode(cp.algorithm),
      totalConfigurationSpaceBig:
        cp.totalConfigurationSpaceBig ?? String(cp.totalConfigurationSpace),
      cursorIndexBig: cp.cursorIndexBig ?? String(cp.cursorIndex),
    });
    return {
      valid: true,
      status: 'migrated',
      migratedFromVersion: version ?? 1,
      checkpoint: migrated,
    };
  }

  // v2 strict integrity hash check
  if (typeof cp.integrityHash !== 'string' || !cp.integrityHash) {
    return {
      valid: false,
      status: 'corrupt',
      reason: 'Checkpoint v2 is missing its integrity hash.',
    };
  }
  const { integrityHash: providedHash, ...withoutHash } = cp as TestingLoopCheckpoint;
  const expectedHash = computeCheckpointIntegrityHash(withoutHash);
  if (providedHash !== expectedHash) {
    return {
      valid: false,
      status: 'corrupt',
      reason: 'Checkpoint integrity hash verification failed (corrupted or tampered state).',
    };
  }

  return {
    valid: true,
    status: 'valid',
    checkpoint: cp as TestingLoopCheckpoint,
  };
}

export function createTestRunId(prefix = 'loop'): string {
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(36)
    .padStart(4, '0');
  return `${prefix}_${ts}_${rand}`;
}

export function resolveDatasetId(dataset: Pick<DatasetInfo, 'symbol' | 'provider'>): string {
  return `${dataset.symbol.toUpperCase()}::${dataset.provider}`;
}

export function resolveDatasetVersion(
  dataset: Pick<
    DatasetInfo,
    'dataQualityReport' | 'cloudFingerprint' | 'isSynthetic' | 'dateFrom' | 'dateTo' | 'tickCount'
  >
): string {
  if (dataset.dataQualityReport?.fingerprint) {
    return dataset.dataQualityReport.fingerprint;
  }
  if (dataset.cloudFingerprint) {
    return dataset.cloudFingerprint;
  }
  const tag = dataset.isSynthetic ? 'synthetic' : 'window';
  return `${tag}:${dataset.dateFrom}..${dataset.dateTo}:${dataset.tickCount}`;
}

export function computeConfigSpaceHash(
  strategyId: string,
  config: Pick<
    BacktestConfig,
    | 'symbol'
    | 'timeframe'
    | 'dateFrom'
    | 'dateTo'
    | 'initialCapital'
    | 'lotSize'
    | 'spreadPips'
    | 'commissionPerLot'
    | 'slippagePips'
    | 'modellingMode'
    | 'simulationMode'
  >,
  algorithm: OptimizationAlgorithm,
  axes: OptimisationAxis[]
): string {
  const payload = JSON.stringify({
    strategyId,
    symbol: config.symbol,
    timeframe: config.timeframe,
    dateFrom: config.dateFrom,
    dateTo: config.dateTo,
    initialCapital: config.initialCapital,
    lotSize: config.lotSize,
    spreadPips: config.spreadPips,
    commissionPerLot: config.commissionPerLot,
    slippagePips: config.slippagePips,
    modellingMode: config.modellingMode || config.simulationMode,
    algorithm,
    axes: axes.map((a) => ({ key: a.key, values: a.values })),
  });
  let hash = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `spc_${(hash >>> 0).toString(36).padStart(6, '0')}`;
}

export interface TestingLoopValidationResult {
  valid: boolean;
  error?: string;
  axes: OptimisationAxis[];
  totalConfigurationSpace: number;
  totalConfigurationSpaceBig: string;
  effectivePlannedLimit: number;
}

export function validateTestingLoopConfiguration(
  strategy: StrategyDefinition | null | undefined,
  axesConfig: GenericAxisConfig[],
  algorithm: OptimizationAlgorithm,
  requestedCap: number
): TestingLoopValidationResult {
  if (!strategy) {
    return {
      valid: false,
      error: 'No strategy selected for testing loop execution.',
      axes: [],
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      effectivePlannedLimit: 0,
    };
  }
  if (!strategy.code || strategy.code.trim().length === 0) {
    return {
      valid: false,
      error: `Strategy "${strategy.name}" has empty source code.`,
      axes: [],
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      effectivePlannedLimit: 0,
    };
  }
  if (!strategy.compiledValid) {
    const firstErr = strategy.diagnostics.find((d) => d.severity === 'error');
    return {
      valid: false,
      error: firstErr
        ? `Strategy "${strategy.name}" has compile errors (line ${firstErr.line}: ${firstErr.message}). Fix and recompile in Strategy Lab first.`
        : `Strategy "${strategy.name}" has unresolved compilation errors.`,
      axes: [],
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      effectivePlannedLimit: 0,
    };
  }

  if (algorithm === 'disabled') {
    return {
      valid: true,
      axes: [],
      totalConfigurationSpace: 1,
      totalConfigurationSpaceBig: '1',
      effectivePlannedLimit: 1,
    };
  }

  for (const ax of axesConfig) {
    if (!ax.enabled) continue;
    if (ax.type === 'string') continue;
    if (ax.type === 'bool') {
      if (!ax.includeFalse && !ax.includeTrue) {
        return {
          valid: false,
          error: `Boolean parameter "${ax.label}" must include at least True or False.`,
          axes: [],
          totalConfigurationSpace: 0,
          totalConfigurationSpaceBig: '0',
          effectivePlannedLimit: 0,
        };
      }
      continue;
    }
    if (!Number.isFinite(ax.step) || ax.step <= 0) {
      return {
        valid: false,
        error: `Parameter "${ax.label}" must have step > 0.`,
        axes: [],
        totalConfigurationSpace: 0,
        totalConfigurationSpaceBig: '0',
        effectivePlannedLimit: 0,
      };
    }
    if (!Number.isFinite(ax.start) || !Number.isFinite(ax.end) || ax.end < ax.start) {
      return {
        valid: false,
        error: `Parameter "${ax.label}" end (${ax.end}) must be >= start (${ax.start}).`,
        axes: [],
        totalConfigurationSpace: 0,
        totalConfigurationSpaceBig: '0',
        effectivePlannedLimit: 0,
      };
    }
  }

  const axes = axesConfigToOptimisationAxes(axesConfig);
  if (axes.length === 0) {
    return {
      valid: false,
      error:
        'Configuration space is empty. Enable at least one tunable parameter axis in Plan (or select Single Configuration mode) before starting the testing loop.',
      axes: [],
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      effectivePlannedLimit: 0,
    };
  }

  const exactBig = computeBigIntCombinationSpace(axes);
  const totalConfigurationSpace = estimateTotalCombinationSpace(axes);
  if (exactBig <= 0n || totalConfigurationSpace <= 0) {
    return {
      valid: false,
      error: 'Configuration space produced zero valid parameter combinations.',
      axes: [],
      totalConfigurationSpace: 0,
      totalConfigurationSpaceBig: '0',
      effectivePlannedLimit: 0,
    };
  }

  const safeRequested = Number.isFinite(requestedCap) ? Math.floor(requestedCap) : totalConfigurationSpace;
  if (safeRequested < 1) {
    return {
      valid: false,
      error: 'Run limit must be at least 1 configuration.',
      axes,
      totalConfigurationSpace,
      totalConfigurationSpaceBig: exactBig.toString(),
      effectivePlannedLimit: 0,
    };
  }

  const boundedLimit = Math.min(totalConfigurationSpace, safeRequested, TESTING_LOOP_SAFETY_CAP);
  return {
    valid: true,
    axes,
    totalConfigurationSpace,
    totalConfigurationSpaceBig: exactBig.toString(),
    effectivePlannedLimit: boundedLimit,
  };
}

export function canResumeCheckpoint(
  checkpoint: TestingLoopCheckpoint | null | undefined,
  expectedSpaceHash: string
): boolean {
  const check = validateAndMigrateCheckpoint(checkpoint);
  if (!check.valid || !check.checkpoint) return false;
  const cp = check.checkpoint;
  if (cp.configSpaceHash !== expectedSpaceHash) return false;
  if (cp.status === 'exhausted' || cp.status === 'failed') return false;
  if (cp.exhaustivelyTraversed) return false;
  const hasBigRemaining = (() => {
    try {
      if (cp.totalConfigurationSpaceBig && cp.cursorIndexBig && resolveAlgorithmSearchMode(cp.algorithm) === 'exhaustive') {
        return BigInt(cp.totalConfigurationSpaceBig) > BigInt(cp.cursorIndexBig);
      }
    } catch {
      return false;
    }
    return false;
  })();
  if (cp.remainingCombinations <= 0 && !hasBigRemaining) return false;
  return cp.status === 'paused' || cp.status === 'completed' || cp.status === 'cancelled';
}

export function resolveLoopTerminalStatus(args: {
  testedCount: number;
  totalConfigurationSpace: number;
  paused: boolean;
  cancelled: boolean;
  failed: boolean;
  searchMode?: TestingLoopSearchMode;
  exhaustivelyTraversed?: boolean;
}): {
  status: TestingLoopStatus;
  remainingCombinations: number;
  terminationReason: string;
} {
  const remainingCombinations = Math.max(0, args.totalConfigurationSpace - args.testedCount);
  const mode: TestingLoopSearchMode = args.searchMode ?? 'exhaustive';

  if (args.failed) {
    return {
      status: 'failed',
      remainingCombinations,
      terminationReason: 'Execution halted due to an error.',
    };
  }
  if (args.paused) {
    return {
      status: 'paused',
      remainingCombinations,
      terminationReason:
        remainingCombinations > 0
          ? `Paused by user with ${remainingCombinations.toLocaleString()} untested configuration(s) remaining.`
          : 'Paused after completing the active testing batch.',
    };
  }
  if (args.cancelled) {
    return {
      status: 'cancelled',
      remainingCombinations,
      terminationReason: `Stopped early by user (${remainingCombinations.toLocaleString()} untested configuration(s) remaining).`,
    };
  }
  if (mode === 'heuristic') {
    return {
      status: 'completed',
      remainingCombinations,
      terminationReason:
        remainingCombinations > 0
          ? `Heuristic sampling batch completed (${args.testedCount.toLocaleString()} unique configurations tested; ${remainingCombinations.toLocaleString()} combinations remain in parameter space).`
          : `Heuristic sampling batch completed (${args.testedCount.toLocaleString()} unique configurations tested).`,
    };
  }
  const fullyExhausted =
    args.exhaustivelyTraversed !== undefined
      ? args.exhaustivelyTraversed
      : remainingCombinations === 0;
  if (fullyExhausted && remainingCombinations === 0) {
    return {
      status: 'exhausted',
      remainingCombinations: 0,
      terminationReason: `All ${args.totalConfigurationSpace.toLocaleString()} configuration(s) in the defined space have been exhaustively tested.`,
    };
  }
  return {
    status: 'completed',
    remainingCombinations,
    terminationReason: `Configured batch completed cleanly; ${remainingCombinations.toLocaleString()} untested configuration(s) remain in space.`,
  };
}

export function mergeUniqueRunsByFingerprint(
  existingRuns: OptimisationRun[],
  newRuns: OptimisationRun[]
): OptimisationRun[] {
  const byKey = new Map<string, OptimisationRun>();
  for (const r of existingRuns) {
    const key = r.configFingerprint || r.id;
    byKey.set(key, r);
  }
  for (const r of newRuns) {
    const key = r.configFingerprint || r.id;
    byKey.set(key, r);
  }
  return Array.from(byKey.values());
}

export function attachRunTraceability(
  run: OptimisationRun,
  context: {
    config: BacktestConfig;
    strategyId: string;
    dataset: DatasetInfo;
    testRunId: string;
    executedAtUtc: string;
    status?: 'completed' | 'skipped' | 'failed';
  }
): OptimisationRun {
  const fingerprint = computeConfigFingerprint(
    { ...context.config, params: run.params },
    context.strategyId
  );
  return {
    ...run,
    configId: fingerprint,
    configFingerprint: fingerprint,
    datasetId: resolveDatasetId(context.dataset),
    datasetVersion: resolveDatasetVersion(context.dataset),
    testRunId: context.testRunId,
    executedAtUtc: context.executedAtUtc,
    status: context.status ?? 'completed',
    appVersion: MEVO_APP_VERSION,
  };
}
