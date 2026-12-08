import type {
  PropEvaluationBatchReport,
  PropEvaluationProfile,
  PropEvaluationTimelinePoint,
} from '../types/quant';
import {
  DEFAULT_PROP_EVALUATION_PROFILES,
  validatePropEvaluationProfile,
} from '../engine/propFirmEvaluator';
import type { StorageLike } from './testingLoopCheckpointStore';

export const PROP_EVAL_STORE_SCHEMA_VERSION = 1;
const PROP_EVAL_PREFIX = 'mevo_prop_eval_v1';
const MAX_SAVED_REPORTS = 15;
const MAX_STORED_TIMELINE_POINTS = 360;

export interface PropEvaluationStoreState {
  schemaVersion: number;
  savedAtUtc: string;
  profiles: PropEvaluationProfile[];
  selectedProfileIds: string[];
  savedReports: PropEvaluationBatchReport[];
  activeReportId: string | null;
}

export type PropEvaluationLoadResult =
  | { status: 'empty'; state: PropEvaluationStoreState }
  | { status: 'valid'; state: PropEvaluationStoreState }
  | { status: 'corrupt'; state: PropEvaluationStoreState; reason: string }
  | { status: 'incompatible_version'; state: PropEvaluationStoreState; reason: string };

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

export function buildPropEvaluationStorageKey(userKey: string, strategyId: string): string {
  const safeUser = (userKey || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeStrat = (strategyId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${PROP_EVAL_PREFIX}::${safeUser}::${safeStrat}`;
}

export function createDefaultPropEvaluationStoreState(): PropEvaluationStoreState {
  const defaults = DEFAULT_PROP_EVALUATION_PROFILES.map((p) => ({ ...p }));
  return {
    schemaVersion: PROP_EVAL_STORE_SCHEMA_VERSION,
    savedAtUtc: '',
    profiles: defaults,
    selectedProfileIds: defaults.map((p) => p.id),
    savedReports: [],
    activeReportId: null,
  };
}

function compactTimelineForStorage(
  timeline: PropEvaluationTimelinePoint[],
  maxPoints = MAX_STORED_TIMELINE_POINTS
): PropEvaluationTimelinePoint[] {
  if (!Array.isArray(timeline) || timeline.length <= maxPoints) return timeline || [];
  const step = (timeline.length - 1) / (maxPoints - 1);
  const pickedIndices = new Set<number>([0, timeline.length - 1]);
  for (let k = 1; k < maxPoints - 1; k++) {
    pickedIndices.add(Math.round(k * step));
  }
  // Always keep max equity peak and deepest drawdown trough
  let peakIdx = 0;
  let maxDdIdx = 0;
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i].scaledEquity > timeline[peakIdx].scaledEquity) peakIdx = i;
    if (timeline[i].overallDrawdownPct > timeline[maxDdIdx].overallDrawdownPct) maxDdIdx = i;
  }
  pickedIndices.add(peakIdx);
  pickedIndices.add(maxDdIdx);
  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((idx) => timeline[idx]);
}

function sanitizeReportForStorage(report: PropEvaluationBatchReport): PropEvaluationBatchReport {
  return {
    ...report,
    results: report.results.map((r) => ({
      ...r,
      timeline: compactTimelineForStorage(r.timeline),
    })),
  };
}

export function savePropEvaluationStore(
  userKey: string,
  strategyId: string,
  state: Omit<PropEvaluationStoreState, 'schemaVersion' | 'savedAtUtc'>,
  storageOverride?: StorageLike | null
): { ok: boolean; error?: string } {
  const store = resolveStorage(storageOverride);
  if (!store) return { ok: false, error: 'Browser localStorage is unavailable.' };

  const compactedReports = state.savedReports
    .slice(0, MAX_SAVED_REPORTS)
    .map(sanitizeReportForStorage);

  const payload: PropEvaluationStoreState = {
    schemaVersion: PROP_EVAL_STORE_SCHEMA_VERSION,
    savedAtUtc: new Date().toISOString(),
    profiles: state.profiles,
    selectedProfileIds: state.selectedProfileIds,
    savedReports: compactedReports,
    activeReportId: state.activeReportId,
  };

  try {
    store.setItem(buildPropEvaluationStorageKey(userKey, strategyId), JSON.stringify(payload));
    return { ok: true };
  } catch (err) {
    // Fallback: keep fewer historical reports if quota tight
    try {
      const trimmedPayload: PropEvaluationStoreState = {
        ...payload,
        savedReports: compactedReports.slice(0, 3),
      };
      store.setItem(
        buildPropEvaluationStorageKey(userKey, strategyId),
        JSON.stringify(trimmedPayload)
      );
      return { ok: true };
    } catch {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to save Prop Firm Evaluation history.',
      };
    }
  }
}

export function loadPropEvaluationStore(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): PropEvaluationLoadResult {
  const store = resolveStorage(storageOverride);
  const fallback = createDefaultPropEvaluationStoreState();
  if (!store) return { status: 'empty', state: fallback };

  const raw = store.getItem(buildPropEvaluationStorageKey(userKey, strategyId));
  if (!raw) return { status: 'empty', state: fallback };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: 'corrupt',
      state: fallback,
      reason: 'Saved Prop Firm Evaluation history JSON is malformed or truncated.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'corrupt',
      state: fallback,
      reason: 'Saved Prop Firm Evaluation payload is invalid.',
    };
  }

  const rec = parsed as Partial<PropEvaluationStoreState>;
  if (
    typeof rec.schemaVersion === 'number' &&
    Number.isInteger(rec.schemaVersion) &&
    rec.schemaVersion > PROP_EVAL_STORE_SCHEMA_VERSION
  ) {
    return {
      status: 'incompatible_version',
      state: fallback,
      reason: `Saved Prop Evaluation schema v${rec.schemaVersion} is newer than supported v${PROP_EVAL_STORE_SCHEMA_VERSION}.`,
    };
  }

  if (!Array.isArray(rec.profiles) || !Array.isArray(rec.savedReports)) {
    return {
      status: 'corrupt',
      state: fallback,
      reason: 'Saved Prop Evaluation state is missing profiles or savedReports arrays.',
    };
  }

  const validProfiles = rec.profiles.filter((p) => validatePropEvaluationProfile(p).valid);
  const profiles = validProfiles.length > 0 ? validProfiles : fallback.profiles;
  const profileIdSet = new Set(profiles.map((p) => p.id));
  const selectedIds = Array.isArray(rec.selectedProfileIds)
    ? rec.selectedProfileIds.filter((id) => typeof id === 'string' && profileIdSet.has(id))
    : profiles.map((p) => p.id);

  const savedReports = rec.savedReports.filter(
    (r): r is PropEvaluationBatchReport =>
      Boolean(r && typeof r === 'object' && typeof r.id === 'string' && Array.isArray(r.results))
  );

  const activeReportId =
    typeof rec.activeReportId === 'string' && savedReports.some((r) => r.id === rec.activeReportId)
      ? rec.activeReportId
      : savedReports[0]?.id ?? null;

  return {
    status: 'valid',
    state: {
      schemaVersion: PROP_EVAL_STORE_SCHEMA_VERSION,
      savedAtUtc: typeof rec.savedAtUtc === 'string' ? rec.savedAtUtc : '',
      profiles,
      selectedProfileIds: selectedIds.length > 0 ? selectedIds : profiles.map((p) => p.id),
      savedReports,
      activeReportId,
    },
  };
}

export function clearPropEvaluationStore(
  userKey: string,
  strategyId: string,
  storageOverride?: StorageLike | null
): void {
  const store = resolveStorage(storageOverride);
  if (!store) return;
  store.removeItem(buildPropEvaluationStorageKey(userKey, strategyId));
}
