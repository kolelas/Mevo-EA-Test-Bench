import type {
  PropEvaluationAdminNoteRecord,
  PropEvaluationAuditLogEntry,
  PropEvaluationBatchReport,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  PropEvaluationProfileStatus,
  PropEvaluationProfileVersion,
  PropEvaluationRequestStatus,
} from '../types/quant';
import { canonicalJsonStringify, sha256HexSync } from '../engine/contentHash';
import { DEFAULT_PROP_EVALUATION_PROFILES } from '../engine/propFirmEvaluator';
import {
  EvaluationProfileSeedError,
  isCloudEvaluationCatalogInitialized,
  listCloudEvaluationAdminNotes,
  listCloudEvaluationAuditLogs,
  listCloudEvaluationProfiles,
  listCloudEvaluationProfileVersions,
  listCloudProfileRequests,
  loadCloudUserEvaluationReports,
  recoverAllPendingEvaluationProfileSupersessions,
  saveCloudEvaluationProfile,
  saveCloudUserEvaluationReport,
  seedDefaultEvaluationProfilesIfEmpty,
  submitCloudProfileRequest,
  transitionCloudProfileStatus,
  updateCloudProfileRequestStatus,
  type BatchOverflowRecoverySummary,
  type EvaluationCloudDeps,
} from '../firebase';
import {
  getLocalAdminNotesMap,
  incrementLocalProfileUsageCounts,
  listLocalAuditLogs,
  listLocalEvaluationProfiles,
  listLocalEvaluationProfileVersions,
  listLocalProfileRequests,
  saveLocalEvaluationProfile,
  submitLocalProfileRequest,
  transitionLocalProfileStatus,
  updateLocalProfileRequestStatus,
  type GovernanceActor,
} from './propGovernanceStore';

export interface GovernanceRuntimeContext {
  actor: GovernanceActor;
  useCloud: boolean;
}

export async function fetchEvaluationProfilesCatalog(
  ctx: GovernanceRuntimeContext,
  options?: EvaluationCloudDeps & {
    onSeedError?: (error: EvaluationProfileSeedError) => void;
  }
): Promise<PropEvaluationProfile[]> {
  if (ctx.useCloud) {
    if (ctx.actor.isAdmin) {
      try {
        await seedDefaultEvaluationProfilesIfEmpty(ctx.actor.uid, options);
      } catch (err) {
        if (err instanceof EvaluationProfileSeedError) {
          options?.onSeedError?.(err);
        } else {
          throw err;
        }
      }
      return listCloudEvaluationProfiles(true, options);
    }
    const cloud = await listCloudEvaluationProfiles(false, options);
    if (cloud.length > 0) return cloud;
    // Respect explicit empty active set once catalog has been initialized by administrators.
    const initialized = await isCloudEvaluationCatalogInitialized(options);
    if (initialized) {
      return [];
    }
    return DEFAULT_PROP_EVALUATION_PROFILES.map((p) => ({ ...p, status: 'active' }));
  }
  return listLocalEvaluationProfiles(ctx.actor);
}

export function createAdminSubmissionSignature(params: {
  mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
  profile: PropEvaluationProfile;
  changeSummary?: string;
  adminNotes?: string;
  requestId?: string | null;
  previousProfile?: PropEvaluationProfile | null;
}): string {
  const { mode, profile, changeSummary, adminNotes, requestId, previousProfile } = params;
  return sha256HexSync(
    canonicalJsonStringify({
      mode,
      profile: {
        ...profile,
        createdAtUtc: undefined,
        updatedAtUtc: undefined,
        publishedAtUtc: undefined,
        usageCount: undefined,
      },
      changeSummary: typeof changeSummary === 'string' ? changeSummary.trim().slice(0, 400) : '',
      adminNotes: typeof adminNotes === 'string' ? adminNotes.slice(0, 4000) : '',
      requestId: requestId ?? null,
      previousProfile: previousProfile
        ? {
            id: previousProfile.id,
            version: previousProfile.version ?? 1,
            updatedAtUtc: previousProfile.updatedAtUtc ?? null,
            status: previousProfile.status ?? null,
          }
        : null,
    })
  );
}

export function createAdminSubmissionIdempotencyKey(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `adm_sub_${Date.now().toString(36)}_${rand}`;
}

export interface AdminEditorSubmissionCoordinator {
  resolveKey: (signature: string) => string;
  getCurrent: () => { signature: string; key: string } | null;
  reset: () => void;
}

export function createAdminEditorSubmissionCoordinator(
  keyFactory: () => string = createAdminSubmissionIdempotencyKey
): AdminEditorSubmissionCoordinator {
  let current: { signature: string; key: string } | null = null;
  return {
    resolveKey(signature: string): string {
      if (current && current.signature === signature) {
        return current.key;
      }
      const nextKey = keyFactory();
      current = { signature, key: nextKey };
      return nextKey;
    },
    getCurrent() {
      return current ? { ...current } : null;
    },
    reset() {
      current = null;
    },
  };
}

export function detectPendingSupersessionProfiles(
  profiles: PropEvaluationProfile[]
): PropEvaluationProfile[] {
  return profiles.filter(
    (p) =>
      Array.isArray(p.pendingSupersessionVersionIds) &&
      p.pendingSupersessionVersionIds.length > 0
  );
}

export async function recoverAdminPendingSupersessions(
  ctx: GovernanceRuntimeContext,
  profiles?: PropEvaluationProfile[],
  options?: EvaluationCloudDeps & {
    batchSize?: number;
    beforeProfile?: (profileId: string) => void | Promise<void>;
    beforeBatch?: (profileId: string, versionIds: string[]) => void | Promise<void>;
    beforeCleanupTx?: (info: {
      profileId: string;
      verifiedSupersededIds: string[];
      remainingCandidateIds: string[];
    }) => void | Promise<void>;
  }
): Promise<BatchOverflowRecoverySummary> {
  if (!ctx.actor.isAdmin) {
    throw new Error(
      'PERMISSION_DENIED: Administrator privileges are required to recover pending version supersessions.'
    );
  }
  if (!ctx.useCloud) {
    const detected = detectPendingSupersessionProfiles(profiles ?? []);
    return {
      detectedProfileIds: detected.map((p) => p.id),
      recoveredProfileIds: [],
      failedProfiles: [],
      totalVersionsSuperseded: 0,
      results: [],
    };
  }
  return recoverAllPendingEvaluationProfileSupersessions({
    adminUid: ctx.actor.uid,
    profiles,
    ...(options || {}),
  });
}

export async function fetchEvaluationProfileVersions(
  ctx: GovernanceRuntimeContext,
  profileId: string,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfileVersion[]> {
  if (ctx.useCloud) {
    return listCloudEvaluationProfileVersions(profileId, ctx.actor.isAdmin, options);
  }
  return listLocalEvaluationProfileVersions(profileId, ctx.actor);
}

export async function saveAdminEvaluationProfile(
  ctx: GovernanceRuntimeContext,
  params: {
    profile: PropEvaluationProfile;
    mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
    changeSummary?: string;
    adminNotes?: string;
    requestId?: string | null;
    previousProfile?: PropEvaluationProfile | null;
    idempotencyKey?: string;
  },
  options?: EvaluationCloudDeps
): Promise<{
  profile: PropEvaluationProfile;
  versionRecord: PropEvaluationProfileVersion;
  auditLog: PropEvaluationAuditLogEntry;
}> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required to save evaluation profiles.');
  }
  if (ctx.useCloud) {
    return saveCloudEvaluationProfile({
      adminUid: ctx.actor.uid,
      ...params,
      ...(options || {}),
    });
  }
  return saveLocalEvaluationProfile({
    actor: ctx.actor,
    ...params,
  });
}

export async function changeAdminProfileStatus(
  ctx: GovernanceRuntimeContext,
  profile: PropEvaluationProfile,
  nextStatus: PropEvaluationProfileStatus,
  requestId?: string | null,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfile> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required.');
  }
  if (ctx.useCloud) {
    return transitionCloudProfileStatus({
      adminUid: ctx.actor.uid,
      profile,
      nextStatus,
      requestId: requestId ?? profile.sourceRequestId ?? null,
      ...(options || {}),
    });
  }
  return transitionLocalProfileStatus({
    actor: ctx.actor,
    profileId: profile.id,
    nextStatus,
    requestId: requestId ?? profile.sourceRequestId ?? null,
  });
}

export async function recordProfileSimulationUsage(
  ctx: GovernanceRuntimeContext,
  profileIds: string[]
): Promise<void> {
  if (profileIds.length === 0) return;
  if (!ctx.useCloud) {
    incrementLocalProfileUsageCounts(profileIds);
  }
}

export async function submitUserProfileRequest(
  ctx: GovernanceRuntimeContext,
  input: {
    requestedName: string;
    reason: string;
    websiteReference?: string;
    additionalInfo?: string;
  },
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfileRequest> {
  if (ctx.useCloud) {
    return submitCloudProfileRequest({
      uid: ctx.actor.uid,
      displayName: ctx.actor.displayName,
      email: ctx.actor.email,
      ...input,
      ...(options || {}),
    });
  }
  return submitLocalProfileRequest({
    actor: ctx.actor,
    ...input,
  });
}

export async function fetchEvaluationProfileRequests(
  ctx: GovernanceRuntimeContext,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfileRequest[]> {
  if (ctx.useCloud) {
    return listCloudProfileRequests({
      uid: ctx.actor.uid,
      isAdminAccess: ctx.actor.isAdmin,
      ...(options || {}),
    });
  }
  return listLocalProfileRequests(ctx.actor);
}

export async function updateAdminProfileRequest(
  ctx: GovernanceRuntimeContext,
  params: {
    requestId: string;
    nextStatus: PropEvaluationRequestStatus;
    statusMessageToUser?: string;
    adminNotes?: string;
    linkedProfileId?: string | null;
    linkedVersionId?: string | null;
    markCompleted?: boolean;
  },
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfileRequest> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required to update requests.');
  }
  if (ctx.useCloud) {
    return updateCloudProfileRequestStatus({
      adminUid: ctx.actor.uid,
      ...params,
      ...(options || {}),
    });
  }
  return updateLocalProfileRequestStatus({
    actor: ctx.actor,
    ...params,
  });
}

export async function fetchAdminEvaluationNotesMap(
  ctx: GovernanceRuntimeContext
): Promise<Record<string, PropEvaluationAdminNoteRecord>> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Admin internal notes are inaccessible to non-admin users.');
  }
  if (ctx.useCloud) {
    return listCloudEvaluationAdminNotes();
  }
  return getLocalAdminNotesMap(ctx.actor);
}

export async function fetchAdminEvaluationAuditLogs(
  ctx: GovernanceRuntimeContext
): Promise<PropEvaluationAuditLogEntry[]> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Audit logs are restricted to administrators.');
  }
  if (ctx.useCloud) {
    return listCloudEvaluationAuditLogs();
  }
  return listLocalAuditLogs(ctx.actor);
}

export async function syncCloudUserEvaluationReport(
  ctx: GovernanceRuntimeContext,
  report: PropEvaluationBatchReport
): Promise<void> {
  if (!ctx.useCloud) return;
  await saveCloudUserEvaluationReport(ctx.actor.uid, report);
}

export async function fetchCloudUserEvaluationReports(
  ctx: GovernanceRuntimeContext,
  strategyId?: string
): Promise<PropEvaluationBatchReport[]> {
  if (!ctx.useCloud) return [];
  return loadCloudUserEvaluationReports(ctx.actor.uid, strategyId);
}
