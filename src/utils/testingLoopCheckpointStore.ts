import type {
  GenericAxisConfig,
  OptimizationAlgorithm,
  OptimizationCriterion,
  OptimisationSearchSummary,
} from '../types/quant';
import type { GenericScaleMode } from '../engine/genericOptimiser';
import {
  CHECKPOINT_SCHEMA_VERSION,
  DEFAULT_TIME_BUDGET_MS,
  MIN_TIME_BUDGET_MS,
  validateAndMigrateCheckpoint,
} from '../engine/testingLoop';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WorkspaceLoopSettingsSnapshot {
  optAlgorithm: OptimizationAlgorithm;
  optCriterion: OptimizationCriterion;
  scaleMode: GenericScaleMode;
  timeBudgetMs: number;
  minNetProfit: number;
  minWinningTrades: number;
  sampleSplitPct: number;
  genericAxes: GenericAxisConfig[];
  symbol?: string;
  timeframe?: string;
  dateFrom?: string;
  dateTo?: string;
  initialCapital?: number;
  lotSize?: number;
  spreadPips?: number;
  commissionPerLot?: number;
  modellingMode?: string;
}

export interface LocalCheckpointEnvelope {
  envelopeVersion: number;
  savedAtUtc: string;
  summary: OptimisationSearchSummary | null;
  settings?: WorkspaceLoopSettingsSnapshot;
}

export type LocalCheckpointLoadResult =
  | { status: 'empty'; summary: null; settings?: WorkspaceLoopSettingsSnapshot }
  | {
      status: 'valid';
      summary: OptimisationSearchSummary | null;
      settings?: WorkspaceLoopSettingsSnapshot;
    }
  | {
      status: 'migrated';
      summary: OptimisationSearchSummary | null;
      migratedFromVersion: number;
      settings?: WorkspaceLoopSettingsSnapshot;
    }
  | { status: 'corrupt'; summary: null; reason: string }
  | { status: 'incompatible_version'; summary: null; reason: string };

const STORAGE_PREFIX_V2 = 'mevo_testing_loop_v2';
const STORAGE_PREFIX_V1 = 'mevo_testing_loop_v1';

function resolveStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function buildCheckpointStorageKey(userKey: string, strategyId: string): string {
  const safeUser = (userKey || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeStrat = (strategyId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${STORAGE_PREFIX_V2}::${safeUser}::${safeStrat}`;
}

export function buildLegacyCheckpointStorageKey(userKey: string, strategyId: string): string {
  const safeUser = (userKey || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeStrat = (strategyId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${STORAGE_PREFIX_V1}::${safeUser}::${safeStrat}`;
}

function normalizeSettingsSnapshot(val: unknown): WorkspaceLoopSettingsSnapshot | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const s = val as Partial<WorkspaceLoopSettingsSnapshot> & { runCap?: unknown };
  if (
    typeof s.optAlgorithm !== 'string' ||
    typeof s.optCriterion !== 'string' ||
    !Array.isArray(s.genericAxes)
  ) {
    return undefined;
  }
  const hasTimeBudget = typeof s.timeBudgetMs === 'number' && Number.isFinite(s.timeBudgetMs);
  const hasLegacyRunCap = typeof s.runCap === 'number' && Number.isFinite(s.runCap);
  if (!hasTimeBudget && !hasLegacyRunCap) {
    return undefined;
  }
  const timeBudgetMs = hasTimeBudget
    ? (s.timeBudgetMs as number) >= MIN_TIME_BUDGET_MS
      ? Math.round(s.timeBudgetMs as number)
      : 0
    : DEFAULT_TIME_BUDGET_MS;
  const { runCap: _legacyRunCap, ...rest } = s;
  return {
    ...(rest as Omit<WorkspaceLoopSettingsSnapshot, 'timeBudgetMs'>),
    timeBudgetMs,
  };
}

export function saveLocalOptimisationCheckpoint(
  userKey: string,
  strategyId: string,
  summary: OptimisationSearchSummary | null,
  storageOverride?: StorageLike | null,
  settings?: WorkspaceLoopSettingsSnapshot
): { ok: boolean; error?: string } {
  const store = resolveStorage(storageOverride);
  if (!store) return { ok: false, error: 'Browser localStorage is unavailable.' };

  let normalizedSummary = summary;
  if (summary && summary.checkpoint) {
    const check = validateAndMigrateCheckpoint(summary.checkpoint);
    if (!check.valid || !check.checkpoint) {
      return {
        ok: false,
        error: check.reason || 'Refused to persist invalid or corrupted checkpoint.',
      };
    }
    normalizedSummary = {
      ...summary,
      checkpoint: check.checkpoint,
    };
  }

  let preservedSettings = settings;
  if (!preservedSettings) {
    const prevRaw = store.getItem(buildCheckpointStorageKey(userKey, strategyId));
    if (prevRaw) {
      try {
        const prevParsed = JSON.parse(prevRaw) as Partial<LocalCheckpointEnvelope>;
        preservedSettings = normalizeSettingsSnapshot(prevParsed?.settings);
      } catch {
        // Ignore corrupted prior JSON during fresh save
      }
    }
  }

  const envelope: LocalCheckpointEnvelope = {
    envelopeVersion: CHECKPOINT_SCHEMA_VERSION,
    savedAtUtc: new Date().toISOString(),
    summary: normalizedSummary,
    ...(preservedSettings ? { settings: preservedSettings } : {}),
  };

  try {
    store.setItem(buildCheckpointStorageKey(userKey, strategyId), JSON.stringify(envelope));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to write checkpoint to localStorage.',
    };
  }
}

export function loadLocalOptimisationCheckpoint(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): LocalCheckpointLoadResult {
  const store = resolveStorage(storageOverride);
  if (!store) return { status: 'empty', summary: null };

  const keyV2 = buildCheckpointStorageKey(userKey, strategyId);
  const keyV1 = buildLegacyCheckpointStorageKey(userKey, strategyId);

  const rawV2 = store.getItem(keyV2);
  const rawLegacy = rawV2 === null ? store.getItem(keyV1) : null;
  const rawString = rawV2 ?? rawLegacy;
  const fromLegacyKey = rawV2 === null && rawLegacy !== null;

  if (!rawString) {
    return { status: 'empty', summary: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawString);
  } catch {
    return {
      status: 'corrupt',
      summary: null,
      reason: 'Saved testing loop checkpoint JSON is malformed or truncated.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'corrupt',
      summary: null,
      reason: 'Saved testing loop checkpoint payload is not an object.',
    };
  }

  const record = parsed as Record<string, unknown>;
  let envelopeVersion = 1;
  let candidateSummary: OptimisationSearchSummary | null = null;
  const savedSettings = normalizeSettingsSnapshot(record.settings);

  if ('summary' in record) {
    const envVer = record.envelopeVersion;
    if (typeof envVer === 'number' && Number.isInteger(envVer)) {
      if (envVer > CHECKPOINT_SCHEMA_VERSION) {
        return {
          status: 'incompatible_version',
          summary: null,
          reason: `Local checkpoint format v${envVer} is newer than supported v${CHECKPOINT_SCHEMA_VERSION}. Reset checkpoint to continue.`,
        };
      }
      envelopeVersion = envVer;
    }
    if (record.summary === null) {
      return savedSettings
        ? { status: 'valid', summary: null, settings: savedSettings }
        : { status: 'empty', summary: null };
    }
    if (record.summary && typeof record.summary === 'object') {
      candidateSummary = record.summary as OptimisationSearchSummary;
    }
  } else if ('runs' in record && 'algorithm' in record) {
    // Legacy un-enveloped summary stored in v1
    envelopeVersion = 1;
    candidateSummary = record as unknown as OptimisationSearchSummary;
  }

  if (
    !candidateSummary ||
    !Array.isArray(candidateSummary.runs) ||
    !Array.isArray(candidateSummary.top10ByProfitToDrawdown) ||
    typeof candidateSummary.algorithm !== 'string'
  ) {
    return {
      status: 'corrupt',
      summary: null,
      reason: 'Saved testing loop summary is missing runs or algorithm metadata.',
    };
  }

  if (!candidateSummary.checkpoint) {
    return {
      status: 'valid',
      summary: candidateSummary,
      ...(savedSettings ? { settings: savedSettings } : {}),
    };
  }

  const cpCheck = validateAndMigrateCheckpoint(candidateSummary.checkpoint);
  if (!cpCheck.valid || !cpCheck.checkpoint) {
    return {
      status: cpCheck.status === 'incompatible_version' ? 'incompatible_version' : 'corrupt',
      summary: null,
      reason: cpCheck.reason || 'Checkpoint failed integrity verification.',
    };
  }

  const migratedSummary: OptimisationSearchSummary = {
    ...candidateSummary,
    checkpoint: cpCheck.checkpoint,
  };

  if (fromLegacyKey || cpCheck.status === 'migrated' || envelopeVersion < CHECKPOINT_SCHEMA_VERSION) {
    saveLocalOptimisationCheckpoint(userKey, strategyId, migratedSummary, store, savedSettings);
    if (fromLegacyKey) {
      store.removeItem(keyV1);
    }
    return {
      status: 'migrated',
      summary: migratedSummary,
      migratedFromVersion: cpCheck.migratedFromVersion ?? envelopeVersion,
      ...(savedSettings ? { settings: savedSettings } : {}),
    };
  }

  return {
    status: 'valid',
    summary: migratedSummary,
    ...(savedSettings ? { settings: savedSettings } : {}),
  };
}

export function clearLocalOptimisationCheckpoint(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): void {
  const store = resolveStorage(storageOverride);
  if (!store) return;
  store.removeItem(buildCheckpointStorageKey(userKey, strategyId));
  store.removeItem(buildLegacyCheckpointStorageKey(userKey, strategyId));
}
