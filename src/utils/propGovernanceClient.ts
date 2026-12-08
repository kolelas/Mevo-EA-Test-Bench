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
import { DEFAULT_PROP_EVALUATION_PROFILES } from '../engine/propFirmEvaluator';
import {
  listCloudEvaluationAdminNotes,
  listCloudEvaluationAuditLogs,
  listCloudEvaluationProfiles,
  listCloudEvaluationProfileVersions,
  listCloudProfileRequests,
  loadCloudUserEvaluationReports,
  saveCloudEvaluationProfile,
  saveCloudUserEvaluationReport,
  seedDefaultEvaluationProfilesIfEmpty,
  submitCloudProfileRequest,
  transitionCloudProfileStatus,
  updateCloudProfileRequestStatus,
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
  ctx: GovernanceRuntimeContext
): Promise<PropEvaluationProfile[]> {
  if (ctx.useCloud) {
    if (ctx.actor.isAdmin) {
      await seedDefaultEvaluationProfilesIfEmpty(ctx.actor.uid);
      return listCloudEvaluationProfiles(true);
    }
    const cloud = await listCloudEvaluationProfiles(false);
    if (cloud.length > 0) return cloud;
    // Out-of-the-box baseline active presets if Firestore catalog hasn't been initialized yet
    return DEFAULT_PROP_EVALUATION_PROFILES.map((p) => ({ ...p, status: 'active' }));
  }
  return listLocalEvaluationProfiles(ctx.actor);
}

export async function fetchEvaluationProfileVersions(
  ctx: GovernanceRuntimeContext,
  profileId: string
): Promise<PropEvaluationProfileVersion[]> {
  if (ctx.useCloud) {
    return listCloudEvaluationProfileVersions(profileId, ctx.actor.isAdmin);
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
  }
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
  nextStatus: PropEvaluationProfileStatus
): Promise<PropEvaluationProfile> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required.');
  }
  if (ctx.useCloud) {
    return transitionCloudProfileStatus({
      adminUid: ctx.actor.uid,
      profile,
      nextStatus,
    });
  }
  return transitionLocalProfileStatus({
    actor: ctx.actor,
    profileId: profile.id,
    nextStatus,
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
  }
): Promise<PropEvaluationProfileRequest> {
  if (ctx.useCloud) {
    return submitCloudProfileRequest({
      uid: ctx.actor.uid,
      displayName: ctx.actor.displayName,
      email: ctx.actor.email,
      ...input,
    });
  }
  return submitLocalProfileRequest({
    actor: ctx.actor,
    ...input,
  });
}

export async function fetchEvaluationProfileRequests(
  ctx: GovernanceRuntimeContext
): Promise<PropEvaluationProfileRequest[]> {
  if (ctx.useCloud) {
    return listCloudProfileRequests({
      uid: ctx.actor.uid,
      isAdminAccess: ctx.actor.isAdmin,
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
  }
): Promise<PropEvaluationProfileRequest> {
  if (!ctx.actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required to update requests.');
  }
  if (ctx.useCloud) {
    return updateCloudProfileRequestStatus({
      adminUid: ctx.actor.uid,
      ...params,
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
