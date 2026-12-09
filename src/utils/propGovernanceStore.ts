import type {
  PropEvaluationAdminNoteRecord,
  PropEvaluationAuditAction,
  PropEvaluationAuditLogEntry,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  PropEvaluationProfileStatus,
  PropEvaluationProfileVersion,
  PropEvaluationRequestStatus,
} from '../types/quant';
import {
  DEFAULT_PROP_EVALUATION_PROFILES,
  diffProfileChangedParameters,
  validateOptionalHttpUrl,
  validateProfileRequestInput,
  validatePropEvaluationProfile,
} from '../engine/propFirmEvaluator';
import type { StorageLike } from './testingLoopCheckpointStore';

const LOCAL_GOV_KEY = 'mevo_prop_eval_governance_v1';

interface LocalGovernanceDatabase {
  profiles: Record<string, PropEvaluationProfile>;
  versions: Record<string, PropEvaluationProfileVersion[]>;
  requests: Record<string, PropEvaluationProfileRequest>;
  adminNotes: Record<string, PropEvaluationAdminNoteRecord>;
  auditLogs: PropEvaluationAuditLogEntry[];
}

export interface GovernanceActor {
  uid: string;
  email: string;
  displayName: string;
  isAdmin: boolean;
}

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

function buildInitialSeedDatabase(): LocalGovernanceDatabase {
  const profiles: Record<string, PropEvaluationProfile> = {};
  const versions: Record<string, PropEvaluationProfileVersion[]> = {};
  for (const preset of DEFAULT_PROP_EVALUATION_PROFILES) {
    const version = preset.version ?? 1;
    const versionId = preset.versionId ?? `${preset.id}_v${version}`;
    const enriched: PropEvaluationProfile = {
      ...preset,
      status: 'active',
      version,
      versionId,
      createdByAdminId: 'system_admin_seed',
      updatedByAdminId: 'system_admin_seed',
      usageCount: 0,
    };
    profiles[preset.id] = enriched;
    versions[preset.id] = [
      {
        versionId,
        profileId: preset.id,
        version,
        publicationStatus: 'published',
        publishedAtUtc: enriched.publishedAtUtc ?? '2026-01-01T00:00:00.000Z',
        createdAtUtc: enriched.createdAtUtc ?? '2026-01-01T00:00:00.000Z',
        publishedByAdminId: 'system_admin_seed',
        changeSummary: 'Initial baseline fictional simulation profile',
        snapshot: { ...enriched },
      },
    ];
  }
  return {
    profiles,
    versions,
    requests: {},
    adminNotes: {},
    auditLogs: [],
  };
}

function readDb(storageOverride?: StorageLike | null): LocalGovernanceDatabase {
  const storage = resolveStorage(storageOverride);
  if (!storage) return buildInitialSeedDatabase();
  const raw = storage.getItem(LOCAL_GOV_KEY);
  if (!raw) {
    const seeded = buildInitialSeedDatabase();
    try {
      storage.setItem(LOCAL_GOV_KEY, JSON.stringify(seeded));
    } catch {
      // ignore quota
    }
    return seeded;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LocalGovernanceDatabase>;
    const seed = buildInitialSeedDatabase();
    return {
      profiles:
        parsed.profiles && Object.keys(parsed.profiles).length > 0
          ? parsed.profiles
          : seed.profiles,
      versions:
        parsed.versions && Object.keys(parsed.versions).length > 0
          ? parsed.versions
          : seed.versions,
      requests: parsed.requests || {},
      adminNotes: parsed.adminNotes || {},
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
    };
  } catch {
    return buildInitialSeedDatabase();
  }
}

function writeDb(dbState: LocalGovernanceDatabase, storageOverride?: StorageLike | null): void {
  const storage = resolveStorage(storageOverride);
  if (!storage) return;
  storage.setItem(LOCAL_GOV_KEY, JSON.stringify(dbState));
}

function requireAdminActor(actor: GovernanceActor | null | undefined): asserts actor is GovernanceActor {
  if (!actor || !actor.uid || !actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Administrator privileges are required for this action.');
  }
}

export function sanitizeRequestForOrdinaryUser(
  req: PropEvaluationProfileRequest & { adminNotes?: unknown }
): PropEvaluationProfileRequest {
  const { adminNotes: _removed, ...safe } = req;
  return { ...safe };
}

export function listLocalEvaluationProfiles(
  actor: GovernanceActor | null | undefined,
  storageOverride?: StorageLike | null
): PropEvaluationProfile[] {
  const dbState = readDb(storageOverride);
  const all = Object.values(dbState.profiles);
  const visible = actor?.isAdmin
    ? all
    : all.filter((p) => (p.status ?? 'active') === 'active');
  return visible
    .map((p) => ({ ...p }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listLocalEvaluationProfileVersions(
  profileId: string,
  actor: GovernanceActor | null | undefined,
  storageOverride?: StorageLike | null
): PropEvaluationProfileVersion[] {
  const dbState = readDb(storageOverride);
  const parent = dbState.profiles[profileId];
  const allVersions = dbState.versions[profileId] || [];
  if (actor?.isAdmin) {
    return allVersions.map((v) => ({ ...v, snapshot: { ...v.snapshot } })).sort((a, b) => b.version - a.version);
  }
  if (!parent || (parent.status ?? 'active') !== 'active') {
    return [];
  }
  return allVersions
    .filter((v) => v.publicationStatus === 'published')
    .map((v) => ({ ...v, snapshot: { ...v.snapshot } }))
    .sort((a, b) => b.version - a.version);
}

export function saveLocalEvaluationProfile(params: {
  actor: GovernanceActor;
  profile: PropEvaluationProfile;
  mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
  changeSummary?: string;
  adminNotes?: string;
  requestId?: string | null;
  storageOverride?: StorageLike | null;
}): {
  profile: PropEvaluationProfile;
  versionRecord: PropEvaluationProfileVersion;
  auditLog: PropEvaluationAuditLogEntry;
} {
  const { actor, profile, mode, changeSummary, adminNotes, requestId, storageOverride } = params;
  requireAdminActor(actor);

  const check = validatePropEvaluationProfile(profile);
  if (!check.valid) {
    throw new Error(`Invalid evaluation profile configuration: ${check.errors.join(' ')}`);
  }

  const dbState = readDb(storageOverride);
  const now = new Date().toISOString();
  const existing = dbState.profiles[profile.id];
  const existingVersions = dbState.versions[profile.id] || [];

  if ((mode === 'create' || mode === 'duplicate') && existing) {
    throw new Error(`Evaluation profile ID "${profile.id}" already exists.`);
  }

  const effectiveRequestId =
    requestId !== undefined ? requestId : profile.sourceRequestId ?? existing?.sourceRequestId ?? null;
  if (effectiveRequestId) {
    const req = dbState.requests[effectiveRequestId];
    if (!req) {
      throw new Error(`Referenced profile request "${effectiveRequestId}" was not found.`);
    }
    if (req.status !== 'approved') {
      throw new Error(
        `Request "${effectiveRequestId}" must have status "approved" before linking or publishing a profile (current: "${req.status}").`
      );
    }
  }

  const nextStatus: PropEvaluationProfileStatus =
    mode === 'edit_draft' && existing && existing.status === 'active'
      ? profile.status || 'draft'
      : profile.status || 'draft';

  let nextVersion = existing ? existing.version ?? 1 : 1;
  let prevVersion: number | null = existing ? existing.version ?? 1 : null;
  let action: PropEvaluationAuditAction = 'profile_created';

  if (mode === 'replace_version') {
    nextVersion = (existing?.version ?? 0) + 1;
    action = 'profile_version_replaced';
    // Supersede previously published versions immutably
    dbState.versions[profile.id] = existingVersions.map((v) =>
      v.publicationStatus === 'published' ? { ...v, publicationStatus: 'superseded' } : v
    );
  } else if (mode === 'duplicate') {
    nextVersion = 1;
    prevVersion = null;
    action = 'profile_duplicated';
  } else if (mode === 'edit_draft') {
    if (existing?.status === 'active') {
      throw new Error(
        'Cannot overwrite an active profile in place; use "Replace Configuration (New Version)" so historical versions and reports remain intact.'
      );
    }
    if (existing?.status === 'archived') {
      throw new Error(
        'Archived profiles are immutable; use "Replace Configuration (New Version)" to publish a successor version.'
      );
    }
    action = 'profile_updated_draft';
  } else {
    nextVersion = 1;
    prevVersion = null;
    action = 'profile_created';
  }

  const versionId = `${profile.id}_v${nextVersion}`;
  const publicationStatus =
    nextStatus === 'active'
      ? 'published'
      : nextStatus === 'archived'
        ? 'archived'
        : 'draft';

  const normalizedAffiliate = validateOptionalHttpUrl(
    profile.affiliateUrl,
    'Affiliate link URL'
  ).sanitized;

  const savedProfile: PropEvaluationProfile = {
    ...profile,
    affiliateUrl: normalizedAffiliate,
    isFictional: true,
    status: nextStatus,
    version: nextVersion,
    versionId,
    sourceRequestId: effectiveRequestId,
    accountCurrency: (profile.accountCurrency || 'USD').toUpperCase(),
    startingBalance: profile.startingBalance ?? profile.initialBalance,
    startingEquity: profile.startingEquity ?? profile.startingBalance ?? profile.initialBalance,
    scalingFactor: profile.scalingFactor ?? 1,
    overallBreachBasis: profile.overallBreachBasis ?? 'equity',
    createdAtUtc: existing?.createdAtUtc ?? now,
    updatedAtUtc: now,
    publishedAtUtc:
      nextStatus === 'active'
        ? now
        : existing?.publishedAtUtc ?? null,
    effectiveDateUtc: profile.effectiveDateUtc ?? (nextStatus === 'active' ? now : null),
    createdByAdminId: existing?.createdByAdminId ?? actor.uid,
    updatedByAdminId: actor.uid,
    usageCount: existing?.usageCount ?? 0,
    sourceTag: 'admin',
  };

  const versionRecord: PropEvaluationProfileVersion = {
    versionId,
    profileId: savedProfile.id,
    version: nextVersion,
    publicationStatus,
    publishedAtUtc: nextStatus === 'active' ? now : null,
    createdAtUtc: now,
    publishedByAdminId: actor.uid,
    changeSummary: changeSummary || action,
    snapshot: { ...savedProfile },
  };

  const priorList = dbState.versions[savedProfile.id] || [];
  const updatedVersions =
    mode === 'edit_draft'
      ? [
          versionRecord,
          ...priorList.filter((v) => v.versionId !== versionId),
        ]
      : [versionRecord, ...priorList];

  dbState.profiles[savedProfile.id] = savedProfile;
  dbState.versions[savedProfile.id] = updatedVersions;

  if (typeof adminNotes === 'string') {
    const noteId = `profile_${savedProfile.id}`;
    dbState.adminNotes[noteId] = {
      id: noteId,
      targetType: 'profile',
      targetId: savedProfile.id,
      adminNotes,
      updatedAtUtc: now,
      updatedByAdminId: actor.uid,
    };
  }

  const changedParameters = diffProfileChangedParameters(existing, savedProfile);
  const auditLog: PropEvaluationAuditLogEntry = {
    id: `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    adminUid: actor.uid,
    action,
    profileId: savedProfile.id,
    profileName: savedProfile.name,
    previousVersion: prevVersion,
    newVersion: nextVersion,
    changedParameters,
    timestampUtc: now,
    publicationStatus: nextStatus,
    requestId: effectiveRequestId ?? null,
    note: changeSummary || undefined,
  };
  dbState.auditLogs = [auditLog, ...dbState.auditLogs];

  if (effectiveRequestId && dbState.requests[effectiveRequestId] && nextStatus === 'active') {
    dbState.requests[effectiveRequestId] = {
      ...dbState.requests[effectiveRequestId],
      linkedProfileId: savedProfile.id,
      linkedVersionId: savedProfile.versionId,
      completedAtUtc: now,
      updatedAtUtc: now,
    };
  }

  writeDb(dbState, storageOverride);
  return { profile: savedProfile, versionRecord, auditLog };
}

export function transitionLocalProfileStatus(params: {
  actor: GovernanceActor;
  profileId: string;
  nextStatus: PropEvaluationProfileStatus;
  requestId?: string | null;
  storageOverride?: StorageLike | null;
}): PropEvaluationProfile {
  const { actor, profileId, nextStatus, requestId, storageOverride } = params;
  requireAdminActor(actor);

  const dbState = readDb(storageOverride);
  const existing = dbState.profiles[profileId];
  if (!existing) {
    throw new Error(`Evaluation profile "${profileId}" not found.`);
  }
  if (existing.status === 'archived' && nextStatus !== 'archived') {
    throw new Error(
      `Archived profile "${profileId}" cannot transition directly to "${nextStatus}". Create a new version (replace_version) instead.`
    );
  }
  const effectiveRequestId =
    nextStatus === 'active'
      ? requestId !== undefined
        ? requestId
        : existing.sourceRequestId ?? null
      : null;
  if (effectiveRequestId) {
    const req = dbState.requests[effectiveRequestId];
    if (!req) {
      throw new Error(`Referenced profile request "${effectiveRequestId}" was not found.`);
    }
    if (req.status !== 'approved') {
      throw new Error(
        `Request "${effectiveRequestId}" must have status "approved" before activating a linked profile (current: "${req.status}").`
      );
    }
  }
  if (nextStatus === 'active') {
    const check = validatePropEvaluationProfile(existing);
    if (!check.valid) {
      throw new Error(`Cannot activate invalid profile: ${check.errors.join(' ')}`);
    }
  }

  const now = new Date().toISOString();
  const updated: PropEvaluationProfile = {
    ...existing,
    status: nextStatus,
    updatedAtUtc: now,
    updatedByAdminId: actor.uid,
    publishedAtUtc: nextStatus === 'active' ? now : existing.publishedAtUtc ?? null,
  };
  dbState.profiles[profileId] = updated;

  const versions = dbState.versions[profileId] || [];
  const currentVersionId = updated.versionId ?? `${profileId}_v${updated.version ?? 1}`;
  dbState.versions[profileId] = versions.map((v) =>
    v.versionId === currentVersionId
      ? {
          ...v,
          publicationStatus:
            nextStatus === 'active'
              ? 'published'
              : nextStatus === 'archived'
                ? 'archived'
                : 'draft',
          publishedAtUtc: nextStatus === 'active' ? now : v.publishedAtUtc,
        }
      : v
  );

  if (effectiveRequestId && nextStatus === 'active' && dbState.requests[effectiveRequestId]) {
    dbState.requests[effectiveRequestId] = {
      ...dbState.requests[effectiveRequestId],
      linkedProfileId: profileId,
      linkedVersionId: currentVersionId,
      completedAtUtc: now,
      updatedAtUtc: now,
    };
  }

  const action: PropEvaluationAuditAction =
    nextStatus === 'active'
      ? 'profile_activated'
      : nextStatus === 'inactive'
        ? 'profile_deactivated'
        : nextStatus === 'archived'
          ? 'profile_archived'
          : 'profile_updated_draft';

  dbState.auditLogs = [
    {
      id: `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      adminUid: actor.uid,
      action,
      profileId,
      profileName: updated.name,
      previousVersion: existing.version ?? 1,
      newVersion: updated.version ?? 1,
      changedParameters: ['status'],
      timestampUtc: now,
      publicationStatus: nextStatus,
      requestId: effectiveRequestId ?? null,
    },
    ...dbState.auditLogs,
  ];
  writeDb(dbState, storageOverride);
  return updated;
}

export function incrementLocalProfileUsageCounts(
  profileIds: string[],
  storageOverride?: StorageLike | null
): void {
  const dbState = readDb(storageOverride);
  let touched = false;
  for (const pid of profileIds) {
    if (dbState.profiles[pid]) {
      dbState.profiles[pid] = {
        ...dbState.profiles[pid],
        usageCount: (dbState.profiles[pid].usageCount ?? 0) + 1,
      };
      touched = true;
    }
  }
  if (touched) {
    writeDb(dbState, storageOverride);
  }
}

export function submitLocalProfileRequest(params: {
  actor: GovernanceActor;
  requestedName: string;
  reason: string;
  websiteReference?: string;
  additionalInfo?: string;
  storageOverride?: StorageLike | null;
}): PropEvaluationProfileRequest {
  const { actor, requestedName, reason, websiteReference, additionalInfo, storageOverride } = params;
  if (!actor || !actor.uid) {
    throw new Error('PERMISSION_DENIED: Verified user authentication required to submit a profile request.');
  }
  const check = validateProfileRequestInput({
    requestedName,
    reason,
    websiteReference,
    additionalInfo,
  });
  if (!check.valid) {
    throw new Error(check.errors.join(' '));
  }

  const dbState = readDb(storageOverride);
  const now = new Date().toISOString();
  const id = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const req: PropEvaluationProfileRequest = {
    id,
    ownerId: actor.uid,
    requesterDisplayName: actor.displayName || actor.email || 'User',
    requesterEmail: actor.email || '',
    requestedName: requestedName.trim(),
    reason: reason.trim(),
    websiteReference: check.sanitizedWebsite,
    additionalInfo: (additionalInfo || '').trim(),
    submittedAtUtc: now,
    updatedAtUtc: now,
    status: 'submitted',
    statusMessageToUser: '',
    linkedProfileId: null,
    linkedVersionId: null,
    completedAtUtc: null,
  };
  dbState.requests[id] = req;
  writeDb(dbState, storageOverride);
  return sanitizeRequestForOrdinaryUser(req);
}

export function listLocalProfileRequests(
  actor: GovernanceActor | null | undefined,
  storageOverride?: StorageLike | null
): PropEvaluationProfileRequest[] {
  if (!actor || !actor.uid) return [];
  const dbState = readDb(storageOverride);
  const all = Object.values(dbState.requests);
  const filtered = actor.isAdmin ? all : all.filter((r) => r.ownerId === actor.uid);
  return filtered
    .map((r) => sanitizeRequestForOrdinaryUser(r))
    .sort((a, b) => b.submittedAtUtc.localeCompare(a.submittedAtUtc));
}

function isValidLocalRequestTransition(
  currentStatus: PropEvaluationRequestStatus,
  nextStatus: PropEvaluationRequestStatus
): boolean {
  if (currentStatus === nextStatus) return true;
  if (currentStatus === 'submitted') {
    return ['under_review', 'more_info_required', 'approved', 'rejected'].includes(nextStatus);
  }
  if (currentStatus === 'under_review') {
    return ['more_info_required', 'approved', 'rejected'].includes(nextStatus);
  }
  if (currentStatus === 'more_info_required') {
    return ['under_review', 'approved', 'rejected'].includes(nextStatus);
  }
  return false;
}

export function updateLocalProfileRequestStatus(params: {
  actor: GovernanceActor;
  requestId: string;
  nextStatus: PropEvaluationRequestStatus;
  statusMessageToUser?: string;
  adminNotes?: string;
  linkedProfileId?: string | null;
  linkedVersionId?: string | null;
  markCompleted?: boolean;
  storageOverride?: StorageLike | null;
}): PropEvaluationProfileRequest {
  const {
    actor,
    requestId,
    nextStatus,
    statusMessageToUser,
    adminNotes,
    linkedProfileId,
    linkedVersionId,
    markCompleted,
    storageOverride,
  } = params;
  requireAdminActor(actor);

  const dbState = readDb(storageOverride);
  const existing = dbState.requests[requestId];
  if (!existing) {
    throw new Error(`Evaluation profile request "${requestId}" not found.`);
  }
  if (!isValidLocalRequestTransition(existing.status, nextStatus)) {
    throw new Error(`Invalid request status transition: "${existing.status}" -> "${nextStatus}".`);
  }

  const nextLinkedProfileId =
    linkedProfileId !== undefined ? linkedProfileId : existing.linkedProfileId ?? null;
  const nextLinkedVersionId =
    linkedVersionId !== undefined ? linkedVersionId : existing.linkedVersionId ?? null;

  if (nextLinkedProfileId !== null && nextStatus !== 'approved') {
    throw new Error('Only "approved" requests can link a profile or version.');
  }
  if (nextLinkedVersionId !== null && !nextLinkedProfileId) {
    throw new Error('linkedVersionId requires linkedProfileId.');
  }
  if (nextLinkedProfileId) {
    if (!dbState.profiles[nextLinkedProfileId]) {
      throw new Error(`Linked profile "${nextLinkedProfileId}" does not exist.`);
    }
    if (nextLinkedVersionId) {
      const vers = dbState.versions[nextLinkedProfileId] || [];
      if (!vers.some((v) => v.versionId === nextLinkedVersionId)) {
        throw new Error(`Linked version "${nextLinkedVersionId}" does not exist.`);
      }
    }
  }
  if (markCompleted && (nextStatus !== 'approved' || !nextLinkedProfileId || !nextLinkedVersionId)) {
    throw new Error('Requests can only be marked completed when approved and linked to a profile version.');
  }

  const now = new Date().toISOString();
  const updated: PropEvaluationProfileRequest = {
    ...existing,
    status: nextStatus,
    statusMessageToUser:
      statusMessageToUser !== undefined
        ? statusMessageToUser.trim()
        : existing.statusMessageToUser,
    linkedProfileId: nextLinkedProfileId,
    linkedVersionId: nextLinkedVersionId,
    completedAtUtc: markCompleted ? now : existing.completedAtUtc ?? null,
    updatedAtUtc: now,
  };
  dbState.requests[requestId] = updated;

  if (typeof adminNotes === 'string') {
    const noteId = `request_${requestId}`;
    dbState.adminNotes[noteId] = {
      id: noteId,
      targetType: 'request',
      targetId: requestId,
      adminNotes,
      updatedAtUtc: now,
      updatedByAdminId: actor.uid,
    };
  }

  const action: PropEvaluationAuditAction =
    markCompleted
      ? 'request_completed'
      : nextStatus === 'approved'
        ? 'request_approved'
        : nextStatus === 'rejected'
          ? 'request_rejected'
          : nextStatus === 'more_info_required'
            ? 'request_more_info'
            : 'request_reviewed';

  dbState.auditLogs = [
    {
      id: `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      adminUid: actor.uid,
      action,
      profileId: updated.linkedProfileId || requestId,
      profileName: updated.requestedName,
      previousVersion: null,
      newVersion: null,
      changedParameters: ['request_status'],
      timestampUtc: now,
      publicationStatus: nextStatus,
      requestId,
      note: statusMessageToUser,
    },
    ...dbState.auditLogs,
  ];

  writeDb(dbState, storageOverride);
  return sanitizeRequestForOrdinaryUser(updated);
}

export function getLocalAdminNotesMap(
  actor: GovernanceActor | null | undefined,
  storageOverride?: StorageLike | null
): Record<string, PropEvaluationAdminNoteRecord> {
  if (!actor || !actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Admin internal notes are inaccessible to non-admin users.');
  }
  const dbState = readDb(storageOverride);
  return { ...dbState.adminNotes };
}

export function listLocalAuditLogs(
  actor: GovernanceActor | null | undefined,
  storageOverride?: StorageLike | null
): PropEvaluationAuditLogEntry[] {
  if (!actor || !actor.isAdmin) {
    throw new Error('PERMISSION_DENIED: Audit logs are restricted to administrators.');
  }
  const dbState = readDb(storageOverride);
  return [...dbState.auditLogs];
}
