import {
  BacktestConfig,
  DatasetInfo,
  GenericAxisConfig,
  MEVO_APP_VERSION,
  OptimizationAlgorithm,
  OptimisationAxis,
  OptimisationRun,
  StrategyDefinition,
  TestingLoopCheckpoint,
  TestingLoopStatus,
} from '../types/quant';
import {
  axesConfigToOptimisationAxes,
  estimateTotalCombinationSpace,
} from './genericOptimiser';
import { computeConfigFingerprint } from './workspaceHelpers';

export const TESTING_LOOP_SAFETY_CAP = 50_000;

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
      effectivePlannedLimit: 0,
    };
  }
  if (!strategy.code || strategy.code.trim().length === 0) {
    return {
      valid: false,
      error: `Strategy "${strategy.name}" has empty source code.`,
      axes: [],
      totalConfigurationSpace: 0,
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
      effectivePlannedLimit: 0,
    };
  }

  if (algorithm === 'disabled') {
    return {
      valid: true,
      axes: [],
      totalConfigurationSpace: 1,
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
        effectivePlannedLimit: 0,
      };
    }
    if (!Number.isFinite(ax.start) || !Number.isFinite(ax.end) || ax.end < ax.start) {
      return {
        valid: false,
        error: `Parameter "${ax.label}" end (${ax.end}) must be >= start (${ax.start}).`,
        axes: [],
        totalConfigurationSpace: 0,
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
      effectivePlannedLimit: 0,
    };
  }

  const totalConfigurationSpace = estimateTotalCombinationSpace(axes);
  if (totalConfigurationSpace <= 0) {
    return {
      valid: false,
      error: 'Configuration space produced zero valid parameter combinations.',
      axes: [],
      totalConfigurationSpace: 0,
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
      effectivePlannedLimit: 0,
    };
  }

  const boundedLimit = Math.min(totalConfigurationSpace, safeRequested, TESTING_LOOP_SAFETY_CAP);
  return {
    valid: true,
    axes,
    totalConfigurationSpace,
    effectivePlannedLimit: boundedLimit,
  };
}

export function canResumeCheckpoint(
  checkpoint: TestingLoopCheckpoint | null | undefined,
  expectedSpaceHash: string
): boolean {
  if (!checkpoint) return false;
  if (checkpoint.configSpaceHash !== expectedSpaceHash) return false;
  if (checkpoint.remainingCombinations <= 0) return false;
  return (
    checkpoint.status === 'paused' ||
    checkpoint.status === 'completed' ||
    checkpoint.status === 'cancelled'
  );
}

export function resolveLoopTerminalStatus(args: {
  testedCount: number;
  totalConfigurationSpace: number;
  paused: boolean;
  cancelled: boolean;
  failed: boolean;
}): {
  status: TestingLoopStatus;
  remainingCombinations: number;
  terminationReason: string;
} {
  const remainingCombinations = Math.max(0, args.totalConfigurationSpace - args.testedCount);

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
          : 'Paused after completing all planned configurations.',
    };
  }
  if (args.cancelled) {
    return {
      status: 'cancelled',
      remainingCombinations,
      terminationReason: `Stopped early by user (${remainingCombinations.toLocaleString()} untested configuration(s) remaining).`,
    };
  }
  if (remainingCombinations === 0) {
    return {
      status: 'exhausted',
      remainingCombinations: 0,
      terminationReason: `All ${args.totalConfigurationSpace.toLocaleString()} configuration(s) in the defined space have been tested.`,
    };
  }
  return {
    status: 'completed',
    remainingCombinations,
    terminationReason: `Configured run cap completed cleanly; ${remainingCombinations.toLocaleString()} untested configuration(s) remain in space.`,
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
