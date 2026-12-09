import type {
  PropEvaluationBatchReport,
  PropEvaluationProfile,
  PropEvaluationRunResult,
} from '../types/quant';
import { DEFAULT_PROP_EVALUATION_PROFILES } from '../engine/propFirmEvaluator';
import type { StorageLike } from './testingLoopCheckpointStore';

export const PROP_EVALUATION_STORE_VERSION = 2;

export interface PropEvaluationStoreState {
  selectedProfileIds: string[];
  knownProfileIds?: string[];
  savedReports: PropEvaluationBatchReport[];
  activeReportId: string | null;
}

export interface PropEvaluationStoreEnvelope {
  envelopeVersion: number;
  updatedAtUtc: string;
  selectedProfileIds: string[];
  knownProfileIds?: string[];
  savedReports: PropEvaluationBatchReport[];
  activeReportId: string | null;
}

export type PropEvaluationStoreLoadResult =
  | { status: 'empty'; state: PropEvaluationStoreState }
  | { status: 'loaded'; state: PropEvaluationStoreState }
  | { status: 'corrupt'; reason: string; state: PropEvaluationStoreState }
  | { status: 'incompatible_version'; reason: string; state: PropEvaluationStoreState };

export interface PropEvaluationStoreSaveResult {
  ok: boolean;
  quotaExceeded?: boolean;
  error?: string;
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function buildPropEvaluationStorageKey(
  userKey: string,
  strategyId: string
): string {
  const safeUser = (userKey || 'local').trim() || 'local';
  const safeStrategy = (strategyId || 'default').trim() || 'default';
  return `mevo_prop_eval_v1::${safeUser}::${safeStrategy}`;
}

export function createDefaultPropEvaluationStoreState(
  availableProfiles: PropEvaluationProfile[] = DEFAULT_PROP_EVALUATION_PROFILES
): PropEvaluationStoreState {
  const activeDefaults = availableProfiles.filter(
    (p) => !p.status || p.status === 'active'
  );
  const base = activeDefaults.length > 0 ? activeDefaults : DEFAULT_PROP_EVALUATION_PROFILES;
  return {
    selectedProfileIds: base.map((p) => p.id),
    knownProfileIds: base.map((p) => p.id),
    savedReports: [],
    activeReportId: null,
  };
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { name?: string; code?: number; message?: string };
  return (
    anyErr.name === 'QuotaExceededError' ||
    anyErr.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    anyErr.code === 22 ||
    anyErr.code === 1014 ||
    Boolean(anyErr.message && anyErr.message.toLowerCase().includes('quota'))
  );
}

/**
 * Losslessly clone a batch report for local persistence — preserves EVERY timeline point,
 * daily snapshot, event, and exact profileSnapshot used during simulation.
 */
function preserveLosslessReportForStorage(
  report: PropEvaluationBatchReport
): PropEvaluationBatchReport {
  return {
    ...report,
    results: report.results.map((r: PropEvaluationRunResult) => ({
      ...r,
      profileSnapshot: { ...r.profileSnapshot },
      timeline: [...r.timeline],
      dailySnapshots: [...r.dailySnapshots],
      events: [...r.events],
      validationErrors: [...r.validationErrors],
    })),
  };
}

export function savePropEvaluationStore(
  userKey: string,
  strategyId: string,
  state: PropEvaluationStoreState,
  storageOverride?: StorageLike | null
): PropEvaluationStoreSaveResult {
  const storage = storageOverride === undefined ? resolveDefaultStorage() : storageOverride;
  if (!storage) {
    return { ok: false, error: 'Browser localStorage is unavailable.' };
  }

  const key = buildPropEvaluationStorageKey(userKey, strategyId);
  const envelope: PropEvaluationStoreEnvelope = {
    envelopeVersion: PROP_EVALUATION_STORE_VERSION,
    updatedAtUtc: new Date().toISOString(),
    selectedProfileIds: [...state.selectedProfileIds],
    knownProfileIds: state.knownProfileIds ? [...state.knownProfileIds] : undefined,
    savedReports: state.savedReports.map((r) => preserveLosslessReportForStorage(r)),
    activeReportId: state.activeReportId,
  };

  try {
    storage.setItem(key, JSON.stringify(envelope));
    return { ok: true };
  } catch (err) {
    // Non-destructive handling: never overwrite or truncate existing historical reports on quota error
    if (isQuotaExceededError(err)) {
      return {
        ok: false,
        quotaExceeded: true,
        error:
          'Local browser storage quota reached. Existing evaluation history was preserved untouched; new report remains in active memory and cloud history (when signed in). Export JSON to archive locally.',
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to save evaluation history.',
    };
  }
}

export function loadPropEvaluationStore(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): PropEvaluationStoreLoadResult {
  const fallback = createDefaultPropEvaluationStoreState();
  const storage = storageOverride === undefined ? resolveDefaultStorage() : storageOverride;
  if (!storage) return { status: 'empty', state: fallback };

  const key = buildPropEvaluationStorageKey(userKey, strategyId);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { status: 'empty', state: fallback };
  }
  if (!raw) return { status: 'empty', state: fallback };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'corrupt',
      reason: `Stored evaluation configuration JSON is unreadable (${err instanceof Error ? err.message : 'parse error'}).`,
      state: fallback,
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      status: 'corrupt',
      reason: 'Stored evaluation store root payload is not an object.',
      state: fallback,
    };
  }

  const obj = parsed as Partial<PropEvaluationStoreEnvelope> & {
    profiles?: PropEvaluationProfile[];
  };
  if (
    typeof obj.envelopeVersion === 'number' &&
    obj.envelopeVersion > PROP_EVALUATION_STORE_VERSION
  ) {
    return {
      status: 'incompatible_version',
      reason: `Stored evaluation format v${obj.envelopeVersion} is newer than supported v${PROP_EVALUATION_STORE_VERSION}.`,
      state: fallback,
    };
  }

  const savedReports = Array.isArray(obj.savedReports) ? obj.savedReports : [];
  const validSelected = Array.isArray(obj.selectedProfileIds)
    ? obj.selectedProfileIds.filter((id): id is string => typeof id === 'string')
    : fallback.selectedProfileIds;
  const resolvedSelected =
    validSelected.length > 0 ? validSelected : fallback.selectedProfileIds;
  const validKnown = Array.isArray(obj.knownProfileIds)
    ? obj.knownProfileIds.filter((id): id is string => typeof id === 'string')
    : resolvedSelected;

  return {
    status: 'loaded',
    state: {
      selectedProfileIds: resolvedSelected,
      knownProfileIds: validKnown,
      savedReports,
      activeReportId:
        typeof obj.activeReportId === 'string' &&
        savedReports.some((r) => r.id === obj.activeReportId)
          ? obj.activeReportId
          : null,
    },
  };
}

export function mergeEvaluationReportHistory(
  localReports: PropEvaluationBatchReport[],
  cloudReports: PropEvaluationBatchReport[]
): PropEvaluationBatchReport[] {
  const byId = new Map<string, PropEvaluationBatchReport>();
  for (const r of [...cloudReports, ...localReports]) {
    if (!r || !r.id) continue;
    const existing = byId.get(r.id);
    if (!existing) {
      byId.set(r.id, r);
    } else {
      const existingLen = existing.results.reduce((s, item) => s + item.timeline.length, 0);
      const nextLen = r.results.reduce((s, item) => s + item.timeline.length, 0);
      if (nextLen > existingLen || r.evaluatedAtUtc > existing.evaluatedAtUtc) {
        byId.set(r.id, r);
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    b.evaluatedAtUtc.localeCompare(a.evaluatedAtUtc)
  );
}

export function clearPropEvaluationStore(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): void {
  const storage = storageOverride === undefined ? resolveDefaultStorage() : storageOverride;
  if (!storage) return;
  try {
    storage.removeItem(buildPropEvaluationStorageKey(userKey, strategyId));
  } catch {
    // ignore storage errors
  }
}
