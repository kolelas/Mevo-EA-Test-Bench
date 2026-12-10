import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ClipboardList,
  Copy,
  Edit3,
  FileClock,
  GitBranch,
  History,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  PropEvaluationAdminNoteRecord,
  PropEvaluationAuditLogEntry,
  PropEvaluationDailyLossBasis,
  PropEvaluationOverallBreachBasis,
  PropEvaluationOverallLossBasis,
  PropEvaluationProfile,
  PropEvaluationProfileCategory,
  PropEvaluationProfileRequest,
  PropEvaluationProfileStatus,
  PropEvaluationProfileVersion,
  PropEvaluationRequestStatus,
} from '../types/quant';
import type { BatchOverflowRecoverySummary } from '../firebase';
import {
  COMMON_PROP_TIMEZONES,
  sanitizeSafeExternalHttpUrl,
  validatePropEvaluationProfile,
} from '../engine/propFirmEvaluator';
import {
  changeAdminProfileStatus,
  createAdminEditorSubmissionCoordinator,
  createAdminSubmissionSignature,
  detectPendingSupersessionProfiles,
  fetchAdminEvaluationAuditLogs,
  fetchAdminEvaluationNotesMap,
  fetchEvaluationProfileRequests,
  fetchEvaluationProfilesCatalog,
  fetchEvaluationProfileVersions,
  recoverAdminPendingSupersessions,
  saveAdminEvaluationProfile,
  updateAdminProfileRequest,
  type GovernanceRuntimeContext,
} from '../utils/propGovernanceClient';

interface AdminEvaluationViewProps {
  adminUid: string;
  adminEmail: string;
  adminDisplayName: string;
  isE2eFixture?: boolean;
}

type AdminEvalTab = 'directory' | 'requests' | 'audit';
type EditorMode = 'create' | 'edit_draft' | 'replace_version' | 'duplicate';

type OverflowRecoveryStatus =
  | { phase: 'idle'; summary: null; errorText: null }
  | { phase: 'running'; detectedIds: string[]; summary: null; errorText: null }
  | { phase: 'ok'; summary: BatchOverflowRecoverySummary; errorText: null }
  | { phase: 'error'; summary: BatchOverflowRecoverySummary | null; errorText: string };

const PROFILE_STATUS_BADGE: Record<PropEvaluationProfileStatus, string> = {
  active: 'bg-emerald-100 border-emerald-300 text-emerald-800',
  draft: 'bg-purple-100 border-purple-300 text-purple-800',
  inactive: 'bg-amber-100 border-amber-300 text-amber-900',
  archived: 'bg-slate-200 border-slate-300 text-slate-700',
};

const REQ_STATUS_BADGE: Record<PropEvaluationRequestStatus, string> = {
  submitted: 'bg-purple-100 border-purple-300 text-purple-800',
  under_review: 'bg-indigo-100 border-indigo-300 text-indigo-800',
  more_info_required: 'bg-amber-100 border-amber-300 text-amber-900',
  approved: 'bg-emerald-100 border-emerald-300 text-emerald-800',
  rejected: 'bg-rose-100 border-rose-300 text-rose-800',
};

function makeEmptyAdminProfile(seedName = ''): PropEvaluationProfile {
  const slugBase = seedName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const id = `sim_${slugBase || 'custom'}_${Date.now().toString(36).slice(-5)}`;
  return {
    id,
    name: seedName ? `${seedName} (Draft)` : 'New Fictional Evaluation Profile',
    description: 'Administrator-configured fictional evaluation rule profile.',
    affiliateUrl: '',
    category: 'custom_fictional',
    status: 'draft',
    version: 1,
    versionId: `${id}_v1`,
    isFictional: true,
    initialBalance: 100_000,
    accountCurrency: 'USD',
    startingBalance: 100_000,
    startingEquity: 100_000,
    scalingFactor: 1,
    accountMetadata: '',
    maxCalendarDays: 30,
    maxTradingDays: null,
    dailyLossLimitPct: 5,
    dailyLossBasis: 'max_balance_equity',
    dailyResetBoundaryMode: 'calendar_day',
    maxOverallLossPct: 10,
    overallLossBasis: 'initial_balance',
    overallBreachBasis: 'equity',
    overallTrailingLockAtInitial: false,
    profitObjectivePct: 8,
    completionConditionMode: 'all_required_rules',
    minTradingDays: 4,
    minTrades: 1,
    maxSingleDayProfitSharePct: null,
    consistencyMethod: 'positive_day_share',
    recoveryRequiredAfterWarningPct: null,
    warningThresholdPct: null,
    tradingDayDefinition: 'entry_or_exit_trade',
    ruleToggles: {
      dailyLossEnabled: true,
      overallLossEnabled: true,
      profitObjectiveEnabled: true,
      minTradingDaysEnabled: true,
      minTradesEnabled: true,
      consistencyEnabled: true,
      recoveryEnabled: true,
      durationLimitEnabled: true,
    },
    ruleDescriptions: {},
    resetTimezone: 'UTC',
    resetHourLocal: 0,
    sourceTag: 'admin',
  };
}

export const AdminEvaluationView: React.FC<AdminEvaluationViewProps> = ({
  adminUid,
  adminEmail,
  adminDisplayName,
  isE2eFixture = false,
}) => {
  const ctx: GovernanceRuntimeContext = useMemo(
    () => ({
      actor: {
        uid: adminUid,
        email: adminEmail,
        displayName: adminDisplayName,
        isAdmin: true,
      },
      useCloud: Boolean(!isE2eFixture && adminUid),
    }),
    [adminUid, adminEmail, adminDisplayName, isE2eFixture]
  );

  const [tab, setTab] = useState<AdminEvalTab>('directory');
  const [profiles, setProfiles] = useState<PropEvaluationProfile[]>([]);
  const [requests, setRequests] = useState<PropEvaluationProfileRequest[]>([]);
  const [adminNotesMap, setAdminNotesMap] = useState<Record<string, PropEvaluationAdminNoteRecord>>({});
  const [auditLogs, setAuditLogs] = useState<PropEvaluationAuditLogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [seedWarning, setSeedWarning] = useState<{
    message: string;
    failedProfiles: Array<{ profileId: string; error: string }>;
  } | null>(null);
  const [overflowRecoveryStatus, setOverflowRecoveryStatus] = useState<OverflowRecoveryStatus>({
    phase: 'idle',
    summary: null,
    errorText: null,
  });
  const recoveryInFlightRef = useRef(false);
  const editorSubmittingRef = useRef(false);
  const submissionCoordinatorRef = useRef(createAdminEditorSubmissionCoordinator());
  const componentMountedRef = useRef(true);

  useEffect(() => {
    componentMountedRef.current = true;
    return () => {
      componentMountedRef.current = false;
    };
  }, []);

  // Directory Filters
  const [profileSearch, setProfileSearch] = useState('');
  const [profileStatusFilter, setProfileStatusFilter] = useState<PropEvaluationProfileStatus | 'all'>('all');

  // Request Filters & Inline Edit Drafts
  const [requestStatusFilter, setRequestStatusFilter] = useState<PropEvaluationRequestStatus | 'all'>('all');
  const [requestDraftUserMsg, setRequestDraftUserMsg] = useState<Record<string, string>>({});
  const [requestDraftAdminNote, setRequestDraftAdminNote] = useState<Record<string, string>>({});

  // Audit Search
  const [auditSearch, setAuditSearch] = useState('');

  // Profile Config Editor Drawer/Modal
  const [editorMode, setEditorMode] = useState<EditorMode | null>(null);
  const [editingProfile, setEditingProfile] = useState<PropEvaluationProfile | null>(null);
  const [previousProfileForEdit, setPreviousProfileForEdit] = useState<PropEvaluationProfile | null>(null);
  const [editorAdminNotes, setEditorAdminNotes] = useState('');
  const [editorChangeSummary, setEditorChangeSummary] = useState('');
  const [editorRequestId, setEditorRequestId] = useState<string | null>(null);
  const [editorErrors, setEditorErrors] = useState<string[]>([]);
  const [editorSaving, setEditorSaving] = useState(false);

  // Version History Viewer
  const [versionModalProfile, setVersionModalProfile] = useState<PropEvaluationProfile | null>(null);
  const [versionsList, setVersionsList] = useState<PropEvaluationProfileVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);

  const runPendingSupersessionRecovery = useCallback(
    async (targetProfiles: PropEvaluationProfile[], opts?: { refreshCatalogAfter?: boolean }) => {
      const pending = detectPendingSupersessionProfiles(targetProfiles);
      if (pending.length === 0) {
        if (componentMountedRef.current) {
          setOverflowRecoveryStatus((prev) =>
            prev.phase === 'error' ? { phase: 'idle', summary: null, errorText: null } : prev
          );
        }
        return;
      }
      if (!ctx.useCloud || recoveryInFlightRef.current) {
        return;
      }

      recoveryInFlightRef.current = true;
      if (componentMountedRef.current) {
        setOverflowRecoveryStatus({
          phase: 'running',
          detectedIds: pending.map((p) => p.id),
          summary: null,
          errorText: null,
        });
      }

      try {
        const summary = await recoverAdminPendingSupersessions(ctx, targetProfiles);
        if (!componentMountedRef.current) return;

        if (
          opts?.refreshCatalogAfter &&
          (summary.recoveredProfileIds.length > 0 || summary.totalVersionsSuperseded > 0)
        ) {
          const refreshedProfiles = await fetchEvaluationProfilesCatalog(ctx).catch(() => null);
          if (refreshedProfiles && componentMountedRef.current) {
            setProfiles(refreshedProfiles);
          }
        }

        if (summary.failedProfiles.length > 0) {
          setOverflowRecoveryStatus({
            phase: 'error',
            summary,
            errorText: `${summary.failedProfiles.length} profile(s) still require pending supersession recovery.`,
          });
        } else {
          setOverflowRecoveryStatus({
            phase: 'ok',
            summary,
            errorText: null,
          });
        }
      } catch (err) {
        if (!componentMountedRef.current) return;
        setOverflowRecoveryStatus({
          phase: 'error',
          summary: null,
          errorText:
            err instanceof Error
              ? err.message
              : 'Automatic recovery of pending version supersessions failed.',
        });
      } finally {
        recoveryInFlightRef.current = false;
      }
    },
    [ctx]
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setSeedWarning(null);
    try {
      const [profs, reqs, notes, logs] = await Promise.all([
        fetchEvaluationProfilesCatalog(ctx, {
          onSeedError: (seedErr) => {
            if (!componentMountedRef.current) return;
            setSeedWarning({
              message: seedErr.message,
              failedProfiles: seedErr.report.failedProfiles,
            });
          },
        }),
        fetchEvaluationProfileRequests(ctx).catch((err) => {
          if (componentMountedRef.current) {
            setBanner({
              tone: 'error',
              text: err instanceof Error ? err.message : 'Unable to load evaluation profile requests.',
            });
          }
          return [] as PropEvaluationProfileRequest[];
        }),
        fetchAdminEvaluationNotesMap(ctx).catch(() => ({} as Record<string, PropEvaluationAdminNoteRecord>)),
        fetchAdminEvaluationAuditLogs(ctx).catch(() => [] as PropEvaluationAuditLogEntry[]),
      ]);
      if (!componentMountedRef.current) return;
      setProfiles(profs);
      setRequests(reqs);
      setAdminNotesMap(notes);
      setAuditLogs(logs);
      await runPendingSupersessionRecovery(profs, { refreshCatalogAfter: true });
    } catch (err) {
      if (!componentMountedRef.current) return;
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to load evaluation governance workspace.',
      });
    } finally {
      if (componentMountedRef.current) {
        setLoading(false);
      }
    }
  }, [ctx, runPendingSupersessionRecovery]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const filteredProfiles = useMemo(() => {
    const q = profileSearch.trim().toLowerCase();
    return profiles.filter((p) => {
      const st = p.status || 'active';
      if (profileStatusFilter !== 'all' && st !== profileStatusFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q)
      );
    });
  }, [profiles, profileSearch, profileStatusFilter]);

  const filteredRequests = useMemo(() => {
    return requests.filter((r) =>
      requestStatusFilter === 'all' ? true : r.status === requestStatusFilter
    );
  }, [requests, requestStatusFilter]);

  const filteredAuditLogs = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (l) =>
        l.profileId.toLowerCase().includes(q) ||
        (l.profileName || '').toLowerCase().includes(q) ||
        l.action.toLowerCase().includes(q) ||
        l.adminUid.toLowerCase().includes(q)
    );
  }, [auditLogs, auditSearch]);

  const counts = useMemo(() => {
    return {
      total: profiles.length,
      active: profiles.filter((p) => (p.status || 'active') === 'active').length,
      draft: profiles.filter((p) => p.status === 'draft').length,
      inactiveArchived: profiles.filter(
        (p) => p.status === 'inactive' || p.status === 'archived'
      ).length,
      pendingRequests: requests.filter(
        (r) => r.status === 'submitted' || r.status === 'under_review' || r.status === 'more_info_required'
      ).length,
    };
  }, [profiles, requests]);

  const openCreateForm = () => {
    submissionCoordinatorRef.current.reset();
    setEditorErrors([]);
    setEditorMode('create');
    setPreviousProfileForEdit(null);
    setEditingProfile(makeEmptyAdminProfile());
    setEditorAdminNotes('');
    setEditorChangeSummary('Initial administrator profile configuration');
    setEditorRequestId(null);
  };

  const openEditDraftForm = (p: PropEvaluationProfile) => {
    submissionCoordinatorRef.current.reset();
    setEditorErrors([]);
    setEditorMode('edit_draft');
    setPreviousProfileForEdit(p);
    setEditingProfile({
      ...p,
      ruleToggles: { ...(p.ruleToggles || {}) },
      ruleDescriptions: { ...(p.ruleDescriptions || {}) },
    });
    setEditorAdminNotes(adminNotesMap[`profile_${p.id}`]?.adminNotes || '');
    setEditorChangeSummary('Updated draft profile parameters');
    setEditorRequestId(null);
  };

  const openReplaceVersionForm = (p: PropEvaluationProfile) => {
    submissionCoordinatorRef.current.reset();
    setEditorErrors([]);
    setEditorMode('replace_version');
    setPreviousProfileForEdit(p);
    setEditingProfile({
      ...p,
      status: 'active',
      ruleToggles: { ...(p.ruleToggles || {}) },
      ruleDescriptions: { ...(p.ruleDescriptions || {}) },
    });
    setEditorAdminNotes(adminNotesMap[`profile_${p.id}`]?.adminNotes || '');
    setEditorChangeSummary(`Configuration update replacing v${p.version ?? 1}`);
    setEditorRequestId(null);
  };

  const openDuplicateForm = (p: PropEvaluationProfile) => {
    submissionCoordinatorRef.current.reset();
    setEditorErrors([]);
    setEditorMode('duplicate');
    setPreviousProfileForEdit(null);
    const cloneId = `${p.id}_copy_${Date.now().toString(36).slice(-4)}`;
    setEditingProfile({
      ...p,
      id: cloneId,
      name: `${p.name} (Admin Copy)`,
      status: 'draft',
      version: 1,
      versionId: `${cloneId}_v1`,
      usageCount: 0,
      ruleToggles: { ...(p.ruleToggles || {}) },
      ruleDescriptions: { ...(p.ruleDescriptions || {}) },
    });
    setEditorAdminNotes(adminNotesMap[`profile_${p.id}`]?.adminNotes || '');
    setEditorChangeSummary(`Duplicated internally from ${p.id} v${p.version ?? 1}`);
    setEditorRequestId(null);
  };

  const handleSaveEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProfile || !editorMode || editorSubmittingRef.current) return;
    const validation = validatePropEvaluationProfile(editingProfile);
    if (!validation.valid) {
      setEditorErrors(validation.errors);
      return;
    }
    editorSubmittingRef.current = true;
    setEditorErrors([]);
    setEditorSaving(true);
    const signature = createAdminSubmissionSignature({
      mode: editorMode,
      profile: editingProfile,
      changeSummary: editorChangeSummary,
      adminNotes: editorAdminNotes,
      requestId: editorRequestId,
      previousProfile: previousProfileForEdit,
    });
    const idempotencyKey = submissionCoordinatorRef.current.resolveKey(signature);
    try {
      const res = await saveAdminEvaluationProfile(ctx, {
        profile: editingProfile,
        mode: editorMode,
        changeSummary: editorChangeSummary,
        adminNotes: editorAdminNotes,
        requestId: editorRequestId,
        previousProfile: previousProfileForEdit,
        idempotencyKey,
      });
      submissionCoordinatorRef.current.reset();
      setBanner({
        tone: 'ok',
        text: `Saved "${res.profile.name}" (v${res.profile.version} · ${res.profile.status}).`,
      });
      setEditorMode(null);
      setEditingProfile(null);
      setEditorRequestId(null);
      await refreshAll();
    } catch (err) {
      setEditorErrors([
        err instanceof Error ? err.message : 'Unable to save evaluation profile.',
      ]);
    } finally {
      editorSubmittingRef.current = false;
      if (componentMountedRef.current) {
        setEditorSaving(false);
      }
    }
  };

  const handleStatusTransition = async (
    p: PropEvaluationProfile,
    nextStatus: PropEvaluationProfileStatus
  ) => {
    try {
      const updated = await changeAdminProfileStatus(
        ctx,
        p,
        nextStatus,
        nextStatus === 'active' ? p.sourceRequestId ?? null : null
      );
      setBanner({
        tone: 'ok',
        text: `Profile "${updated.name}" status changed to ${updated.status}.`,
      });
      await refreshAll();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to update profile status.',
      });
    }
  };

  const openVersionsModal = async (p: PropEvaluationProfile) => {
    setVersionModalProfile(p);
    setVersionsLoading(true);
    try {
      const list = await fetchEvaluationProfileVersions(ctx, p.id);
      setVersionsList(list);
    } finally {
      setVersionsLoading(false);
    }
  };

  const handleRequestAction = async (
    req: PropEvaluationProfileRequest,
    nextStatus: PropEvaluationRequestStatus,
    options?: { openDraftAfterApprove?: boolean; markCompleted?: boolean }
  ) => {
    const userMsg =
      requestDraftUserMsg[req.id] !== undefined
        ? requestDraftUserMsg[req.id]
        : req.statusMessageToUser || '';
    const adminNote =
      requestDraftAdminNote[req.id] !== undefined
        ? requestDraftAdminNote[req.id]
        : adminNotesMap[`request_${req.id}`]?.adminNotes || '';
    try {
      await updateAdminProfileRequest(ctx, {
        requestId: req.id,
        nextStatus,
        statusMessageToUser: userMsg,
        adminNotes: adminNote,
        markCompleted: options?.markCompleted,
      });
      setBanner({
        tone: 'ok',
        text: `Request "${req.requestedName}" updated to ${nextStatus}.${
          options?.openDraftAfterApprove
            ? ' Opened draft profile configuration form — profile is NOT active until explicitly published.'
            : ''
        }`,
      });
      await refreshAll();

      if (options?.openDraftAfterApprove) {
        const prefilled = makeEmptyAdminProfile(req.requestedName);
        prefilled.description = `Requested profile: ${req.reason}${
          req.additionalInfo ? ` | ${req.additionalInfo}` : ''
        }`.slice(0, 1800);
        prefilled.status = 'draft'; // Strictly NEVER auto-activates on approval
        prefilled.sourceRequestId = req.id;
        submissionCoordinatorRef.current.reset();
        setEditorErrors([]);
        setEditorMode('create');
        setPreviousProfileForEdit(null);
        setEditingProfile(prefilled);
        setEditorAdminNotes(
          `Approved from user request ${req.id} (${req.requesterEmail}). ${adminNote}`.trim()
        );
        setEditorChangeSummary(`Draft created from approved request ${req.id}`);
        setEditorRequestId(req.id);
        setTab('directory');
      }
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to update profile request.',
      });
    }
  };

  return (
    <div
      data-testid="admin-evaluation-view"
      className="p-4 sm:p-6"
    >
      <div className="eval-white-foundation rounded-2xl p-4 sm:p-6 space-y-5">
        {/* Top Governance Hero */}
        <div className="card-purple-glass rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-purple-300" />
                <h1 className="text-lg font-bold text-white tracking-tight">
                  Evaluation Profile Governance &amp; Admin Management
                </h1>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono bg-purple-500/30 border border-purple-300/60 text-purple-100">
                  ADMIN ONLY
                </span>
              </div>
              <p className="text-xs text-purple-100/80 max-w-3xl">
                Create, configure, version, activate, deactivate, and archive fictional evaluation simulator profiles. Manage user profile requests and audit all configuration changes without corrupting historical reports.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshAll()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 border border-purple-300/35 text-xs text-purple-100 font-semibold cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                data-testid="admin-add-profile-btn"
                onClick={openCreateForm}
                className="btn-neon-purple inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add New Profile</span>
              </button>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
            <div className="card-purple-glass-inner rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Total Profiles</div>
              <div className="text-base font-bold font-mono text-white mt-0.5">{counts.total}</div>
            </div>
            <div className="card-purple-glass-inner rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Published Active</div>
              <div className="text-base font-bold font-mono text-emerald-300 mt-0.5">{counts.active}</div>
            </div>
            <div className="card-purple-glass-inner rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Drafts</div>
              <div className="text-base font-bold font-mono text-purple-300 mt-0.5">{counts.draft}</div>
            </div>
            <div className="card-purple-glass-inner rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Inactive / Archived</div>
              <div className="text-base font-bold font-mono text-amber-300 mt-0.5">{counts.inactiveArchived}</div>
            </div>
            <div className="col-span-2 sm:col-span-1 card-purple-glass-inner rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Pending Requests</div>
              <div className="text-base font-bold font-mono text-purple-200 mt-0.5">{counts.pendingRequests}</div>
            </div>
          </div>

          {/* Navigation Tabs */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {(
              [
                { id: 'directory', label: `Profile Directory (${profiles.length})`, icon: ClipboardList },
                { id: 'requests', label: `Profile Requests (${requests.length})`, icon: GitBranch },
                { id: 'audit', label: `Audit Log (${auditLogs.length})`, icon: History },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`admin-eval-tab-${t.id}`}
                  onClick={() => setTab(t.id)}
                  className={`inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-semibold border cursor-pointer ${
                    tab === t.id
                      ? 'btn-neon-purple'
                      : 'card-purple-glass-inner text-purple-100 hover:border-purple-300/60'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Status Banner */}
        {banner && (
          <div
            role="status"
            data-testid="admin-eval-banner"
            className={`rounded-xl border px-4 py-2.5 text-xs flex items-center justify-between gap-2 ${
              banner.tone === 'ok'
                ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                : 'bg-rose-50 border-rose-300 text-rose-950'
            }`}
          >
            <span>{banner.text}</span>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-[11px] font-semibold underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Resilient Default Catalog Seeding Warning Banner */}
        {seedWarning && (
          <div
            role="status"
            data-testid="admin-seed-warning-banner"
            className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 space-y-1.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4 shrink-0 text-amber-700" />
                <span>
                  Partial Default Preset Seeding Warning — existing profiles and admin tabs remain available
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSeedWarning(null)}
                className="text-[11px] font-semibold underline cursor-pointer"
              >
                Dismiss
              </button>
            </div>
            <p className="text-[11px] text-amber-900">
              {seedWarning.message} Missing historical v1 version snapshots must be recovered manually or via Version Replacement rather than synthesizing historical snapshots.
            </p>
            {seedWarning.failedProfiles.length > 0 && (
              <ul className="list-disc pl-5 text-[11px] text-amber-900 space-y-0.5">
                {seedWarning.failedProfiles.map((fp) => (
                  <li key={fp.profileId}>
                    <span className="font-mono font-semibold">{fp.profileId}</span>: {fp.error}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Automatic Overflow Version Supersession Recovery Panel */}
        {(overflowRecoveryStatus.phase !== 'idle' ||
          detectPendingSupersessionProfiles(profiles).length > 0) && (
          <div
            role="status"
            data-testid="admin-overflow-recovery-panel"
            className={`rounded-xl border px-4 py-3 text-xs space-y-2 ${
              overflowRecoveryStatus.phase === 'error' ||
              detectPendingSupersessionProfiles(profiles).length > 0
                ? 'bg-rose-50 border-rose-300 text-rose-950'
                : overflowRecoveryStatus.phase === 'running'
                  ? 'bg-purple-50 border-purple-300 text-purple-950'
                  : 'bg-emerald-50 border-emerald-300 text-emerald-950'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4 shrink-0" />
                {overflowRecoveryStatus.phase === 'running' ? (
                  <span>
                    Resuming bounded overflow version supersession recovery for{' '}
                    {overflowRecoveryStatus.detectedIds.length} profile(s)...
                  </span>
                ) : overflowRecoveryStatus.phase === 'ok' &&
                  detectPendingSupersessionProfiles(profiles).length === 0 ? (
                  <span>
                    Version supersession recovery complete: superseded{' '}
                    {overflowRecoveryStatus.summary.totalVersionsSuperseded} version(s) across{' '}
                    {overflowRecoveryStatus.summary.recoveredProfileIds.length} profile(s).
                  </span>
                ) : (
                  <span>
                    {overflowRecoveryStatus.errorText ||
                      `${detectPendingSupersessionProfiles(profiles).length} profile(s) have pending version supersession cleanup.`}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {(overflowRecoveryStatus.phase === 'error' ||
                  detectPendingSupersessionProfiles(profiles).length > 0) && (
                  <button
                    type="button"
                    data-testid="admin-retry-overflow-recovery-btn"
                    disabled={overflowRecoveryStatus.phase === 'running'}
                    onClick={() =>
                      void runPendingSupersessionRecovery(profiles, { refreshCatalogAfter: true })
                    }
                    className="btn-neon-purple px-3 py-1 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                  >
                    Retry Recovery
                  </button>
                )}
                {overflowRecoveryStatus.phase === 'ok' &&
                  detectPendingSupersessionProfiles(profiles).length === 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setOverflowRecoveryStatus({ phase: 'idle', summary: null, errorText: null })
                      }
                      className="text-[11px] font-semibold underline cursor-pointer"
                    >
                      Dismiss
                    </button>
                  )}
              </div>
            </div>

            {overflowRecoveryStatus.phase === 'error' &&
              overflowRecoveryStatus.summary?.failedProfiles &&
              overflowRecoveryStatus.summary.failedProfiles.length > 0 && (
                <ul className="list-disc pl-5 text-[11px] space-y-0.5">
                  {overflowRecoveryStatus.summary.failedProfiles.map((fp) => (
                    <li key={fp.profileId}>
                      <span className="font-semibold">{fp.profileName}</span> ({fp.profileId}) —{' '}
                      {fp.remainingPendingIds.length} pending version(s): {fp.error}
                    </li>
                  ))}
                </ul>
              )}
          </div>
        )}

        {/* Complete Admin Profile Configuration Form */}
        {editingProfile && editorMode && (
          <form
            onSubmit={(e) => void handleSaveEditor(e)}
            data-testid="admin-profile-config-form"
            className="card-purple-glass rounded-2xl p-5 space-y-4 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-purple-300/20 pb-3">
              <div>
                <h2 className="text-sm font-bold text-white">
                  {editorMode === 'create'
                    ? 'Create New Evaluation Profile'
                    : editorMode === 'replace_version'
                      ? `Replace Active Configuration — New Immutable Version v${(previousProfileForEdit?.version ?? 1) + 1}`
                      : editorMode === 'duplicate'
                        ? 'Duplicate Evaluation Profile Internally'
                        : `Edit Draft / Inactive Profile: ${editingProfile.name}`}
                </h2>
                <p className="text-[11px] text-purple-200/80">
                  {editorMode === 'replace_version'
                    ? 'Creates a new version snapshot and marks prior published versions as superseded so historical evaluation reports remain accurate.'
                    : 'All rule validations run strictly before saving or activating.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  submissionCoordinatorRef.current.reset();
                  setEditorMode(null);
                  setEditingProfile(null);
                  setEditorErrors([]);
                }}
                className="px-3 py-1 rounded-full bg-white/10 hover:bg-white/20 text-purple-100 cursor-pointer"
              >
                Cancel
              </button>
            </div>

            {editorErrors.length > 0 && (
              <div
                role="alert"
                data-testid="admin-profile-form-errors"
                className="rounded-xl bg-rose-950/80 border border-rose-400/60 p-3 text-rose-100 space-y-1"
              >
                {editorErrors.map((err, i) => (
                  <div key={i}>• {err}</div>
                ))}
              </div>
            )}

            {/* Group 1: Identity, Category, Status & Admin Notes */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label htmlFor="adm-id" className="block text-[10px] text-purple-200 mb-1">
                  Profile ID
                </label>
                <input
                  id="adm-id"
                  type="text"
                  disabled={editorMode === 'edit_draft' || editorMode === 'replace_version'}
                  value={editingProfile.id}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      id: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '_'),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono disabled:opacity-60"
                />
              </div>
              <div>
                <label htmlFor="adm-name" className="block text-[10px] text-purple-200 mb-1">
                  Profile Name *
                </label>
                <input
                  id="adm-name"
                  type="text"
                  required
                  value={editingProfile.name}
                  onChange={(e) => setEditingProfile({ ...editingProfile, name: e.target.value })}
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                />
              </div>
              <div>
                <label htmlFor="adm-status" className="block text-[10px] text-purple-200 mb-1">
                  Publication Status
                </label>
                <select
                  id="adm-status"
                  value={editingProfile.status || 'draft'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      status: e.target.value as PropEvaluationProfileStatus,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="draft">Draft (Hidden from users)</option>
                  <option value="active">Active (Visible to users)</option>
                  <option value="inactive">Inactive</option>
                  <option value="archived">Archived</option>
                </select>
              </div>
              <div>
                <label htmlFor="adm-cat" className="block text-[10px] text-purple-200 mb-1">
                  Category
                </label>
                <select
                  id="adm-cat"
                  value={editingProfile.category || 'custom_fictional'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      category: e.target.value as PropEvaluationProfileCategory,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="two_step">Two-Step Evaluation</option>
                  <option value="one_step">One-Step Evaluation</option>
                  <option value="sprint">Sprint / Strict DD</option>
                  <option value="consistency">Consistency Focus</option>
                  <option value="swing">Swing Evaluation</option>
                  <option value="custom_fictional">Custom Fictional</option>
                </select>
              </div>
              <div className="md:col-span-2">
                <label htmlFor="adm-desc" className="block text-[10px] text-purple-200 mb-1">
                  Public Description
                </label>
                <input
                  id="adm-desc"
                  type="text"
                  value={editingProfile.description}
                  onChange={(e) =>
                    setEditingProfile({ ...editingProfile, description: e.target.value })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                />
              </div>
              <div className="md:col-span-3">
                <label htmlFor="adm-affiliate-url" className="block text-[10px] text-purple-200 mb-1">
                  Affiliate / Partner Link URL{' '}
                  <span className="text-purple-300/75">
                    (Optional · hidden behind prop firm name &amp; results CTA button)
                  </span>
                </label>
                <input
                  id="adm-affiliate-url"
                  data-testid="admin-profile-affiliate-input"
                  type="url"
                  value={editingProfile.affiliateUrl ?? ''}
                  placeholder="https://partner.example.com/?ref=yourcode"
                  onChange={(e) =>
                    setEditingProfile({ ...editingProfile, affiliateUrl: e.target.value })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
            </div>

            {/* Group 2: Account & Scaling */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
              <div>
                <label htmlFor="adm-bal" className="block text-[10px] text-purple-200 mb-1">
                  Initial Balance ($)
                </label>
                <input
                  id="adm-bal"
                  type="number"
                  value={editingProfile.initialBalance}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setEditingProfile({
                      ...editingProfile,
                      initialBalance: v,
                      startingBalance: v,
                      startingEquity: v,
                    });
                  }}
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-ccy" className="block text-[10px] text-purple-200 mb-1">
                  Account Currency
                </label>
                <input
                  id="adm-ccy"
                  type="text"
                  maxLength={5}
                  value={editingProfile.accountCurrency || 'USD'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      accountCurrency: e.target.value.toUpperCase(),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-start-eq" className="block text-[10px] text-purple-200 mb-1">
                  Starting Equity ($)
                </label>
                <input
                  id="adm-start-eq"
                  type="number"
                  value={editingProfile.startingEquity ?? editingProfile.initialBalance}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      startingEquity: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-scale" className="block text-[10px] text-purple-200 mb-1">
                  Scaling Factor
                </label>
                <input
                  id="adm-scale"
                  type="number"
                  step="0.1"
                  value={editingProfile.scalingFactor ?? 1}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      scalingFactor: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-meta" className="block text-[10px] text-purple-200 mb-1">
                  Account Metadata
                </label>
                <input
                  id="adm-meta"
                  type="text"
                  value={editingProfile.accountMetadata || ''}
                  onChange={(e) =>
                    setEditingProfile({ ...editingProfile, accountMetadata: e.target.value })
                  }
                  placeholder="Tier / notes"
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                />
              </div>
            </div>

            {/* Group 3: Daily Loss, Overall Loss & Reset Schedule */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label htmlFor="adm-daily-dd" className="block text-[10px] text-purple-200 mb-1">
                  Daily Loss Limit (%)
                </label>
                <input
                  id="adm-daily-dd"
                  type="number"
                  step="0.5"
                  value={editingProfile.dailyLossLimitPct}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      dailyLossLimitPct: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-daily-basis" className="block text-[10px] text-purple-200 mb-1">
                  Daily Loss Basis
                </label>
                <select
                  id="adm-daily-basis"
                  value={editingProfile.dailyLossBasis}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      dailyLossBasis: e.target.value as PropEvaluationDailyLossBasis,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="balance">Start-of-Day Balance</option>
                  <option value="equity">Start-of-Day Equity</option>
                  <option value="max_balance_equity">Max(Balance, Equity)</option>
                </select>
              </div>
              <div>
                <label htmlFor="adm-overall-dd" className="block text-[10px] text-purple-200 mb-1">
                  Overall Loss Limit (%)
                </label>
                <input
                  id="adm-overall-dd"
                  type="number"
                  step="0.5"
                  value={editingProfile.maxOverallLossPct}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      maxOverallLossPct: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-overall-basis" className="block text-[10px] text-purple-200 mb-1">
                  Overall Loss Basis
                </label>
                <select
                  id="adm-overall-basis"
                  value={editingProfile.overallLossBasis}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      overallLossBasis: e.target.value as PropEvaluationOverallLossBasis,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="initial_balance">Static Initial Balance</option>
                  <option value="trailing_high_water">Trailing High-Water Mark</option>
                </select>
              </div>

              <div>
                <label htmlFor="adm-breach-basis" className="block text-[10px] text-purple-200 mb-1">
                  Overall Breach Check Basis
                </label>
                <select
                  id="adm-breach-basis"
                  value={editingProfile.overallBreachBasis || 'equity'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      overallBreachBasis: e.target.value as PropEvaluationOverallBreachBasis,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="equity">Floating Equity</option>
                  <option value="balance">Realized Balance</option>
                  <option value="min_balance_equity">Min(Balance, Equity)</option>
                </select>
              </div>
              <div>
                <label htmlFor="adm-tz" className="block text-[10px] text-purple-200 mb-1">
                  Reset Timezone (IANA)
                </label>
                <select
                  id="adm-tz"
                  value={editingProfile.resetTimezone}
                  onChange={(e) =>
                    setEditingProfile({ ...editingProfile, resetTimezone: e.target.value })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  {COMMON_PROP_TIMEZONES.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="adm-reset-hr" className="block text-[10px] text-purple-200 mb-1">
                  Daily Reset Hour (0–23)
                </label>
                <input
                  id="adm-reset-hr"
                  type="number"
                  min={0}
                  max={23}
                  value={editingProfile.resetHourLocal}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      resetHourLocal: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-boundary" className="block text-[10px] text-purple-200 mb-1">
                  Daily Boundary Mode
                </label>
                <select
                  id="adm-boundary"
                  value={editingProfile.dailyResetBoundaryMode || 'calendar_day'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      dailyResetBoundaryMode: e.target.value as NonNullable<
                        PropEvaluationProfile['dailyResetBoundaryMode']
                      >,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="calendar_day">Timezone Calendar Day</option>
                  <option value="session_cutoff">Session Cutoff (Custom Hour)</option>
                </select>
              </div>
            </div>

            {/* Group 4: Profit Objective, Duration, Consistency & Recovery */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label htmlFor="adm-target" className="block text-[10px] text-purple-200 mb-1">
                  Profit Objective (%)
                </label>
                <input
                  id="adm-target"
                  type="number"
                  step="0.5"
                  value={editingProfile.profitObjectivePct}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      profitObjectivePct: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-comp-mode" className="block text-[10px] text-purple-200 mb-1">
                  Completion Condition
                </label>
                <select
                  id="adm-comp-mode"
                  value={editingProfile.completionConditionMode || 'all_required_rules'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      completionConditionMode: e.target.value as NonNullable<
                        PropEvaluationProfile['completionConditionMode']
                      >,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="all_required_rules">All Required Rules</option>
                  <option value="profit_and_min_days_only">Profit + Min Days Only</option>
                </select>
              </div>
              <div>
                <label htmlFor="adm-cal-days" className="block text-[10px] text-purple-200 mb-1">
                  Max Calendar Days
                </label>
                <input
                  id="adm-cal-days"
                  type="number"
                  value={editingProfile.maxCalendarDays ?? ''}
                  placeholder="Unlimited"
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      maxCalendarDays: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-max-trd-days" className="block text-[10px] text-purple-200 mb-1">
                  Max Trading Days
                </label>
                <input
                  id="adm-max-trd-days"
                  type="number"
                  value={editingProfile.maxTradingDays ?? ''}
                  placeholder="Unlimited"
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      maxTradingDays: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>

              <div>
                <label htmlFor="adm-min-days" className="block text-[10px] text-purple-200 mb-1">
                  Min Trading Days
                </label>
                <input
                  id="adm-min-days"
                  type="number"
                  value={editingProfile.minTradingDays}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      minTradingDays: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-min-trades" className="block text-[10px] text-purple-200 mb-1">
                  Min Trades Required
                </label>
                <input
                  id="adm-min-trades"
                  type="number"
                  value={editingProfile.minTrades}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      minTrades: Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-trd-def" className="block text-[10px] text-purple-200 mb-1">
                  Trading Day Definition
                </label>
                <select
                  id="adm-trd-def"
                  value={editingProfile.tradingDayDefinition || 'entry_or_exit_trade'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      tradingDayDefinition: e.target.value as NonNullable<
                        PropEvaluationProfile['tradingDayDefinition']
                      >,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="entry_or_exit_trade">Entry or Exit Day</option>
                  <option value="closed_trade_day">Closed Trade Day Only</option>
                </select>
              </div>
              <div>
                <label htmlFor="adm-consistency-method" className="block text-[10px] text-purple-200 mb-1">
                  Consistency Method
                </label>
                <select
                  id="adm-consistency-method"
                  value={editingProfile.consistencyMethod || 'positive_day_share'}
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      consistencyMethod: e.target.value as NonNullable<
                        PropEvaluationProfile['consistencyMethod']
                      >,
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                >
                  <option value="positive_day_share">Share of Positive Days</option>
                  <option value="net_profit_share">Share of Net Profit</option>
                </select>
              </div>

              <div>
                <label htmlFor="adm-cons-pct" className="block text-[10px] text-purple-200 mb-1">
                  Consistency Max Day %
                </label>
                <input
                  id="adm-cons-pct"
                  type="number"
                  value={editingProfile.maxSingleDayProfitSharePct ?? ''}
                  placeholder="Disabled"
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      maxSingleDayProfitSharePct:
                        e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div>
                <label htmlFor="adm-rec-pct" className="block text-[10px] text-purple-200 mb-1">
                  Recovery Warn DD %
                </label>
                <input
                  id="adm-rec-pct"
                  type="number"
                  step="0.5"
                  value={editingProfile.recoveryRequiredAfterWarningPct ?? ''}
                  placeholder="Disabled"
                  onChange={(e) =>
                    setEditingProfile({
                      ...editingProfile,
                      recoveryRequiredAfterWarningPct:
                        e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white font-mono"
                />
              </div>
              <div className="flex items-end pb-1.5">
                <label className="inline-flex items-center gap-2 cursor-pointer text-purple-100">
                  <input
                    type="checkbox"
                    checked={Boolean(editingProfile.overallTrailingLockAtInitial)}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        overallTrailingLockAtInitial: e.target.checked,
                      })
                    }
                    className="accent-purple-400"
                  />
                  <span>Lock Trailing Floor at Initial Balance</span>
                </label>
              </div>
            </div>

            {/* Group 5: Rule Toggles & Admin-Only Notes */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              <div className="card-purple-glass-inner rounded-xl p-3 space-y-2">
                <div className="text-[11px] font-semibold text-purple-200">
                  Per-Rule Enforcement Toggles
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                  {(
                    [
                      ['dailyLossEnabled', 'Daily Loss Rule'],
                      ['overallLossEnabled', 'Overall Loss Rule'],
                      ['profitObjectiveEnabled', 'Profit Objective'],
                      ['minTradingDaysEnabled', 'Min Trading Days'],
                      ['minTradesEnabled', 'Min Trades'],
                      ['consistencyEnabled', 'Consistency Rule'],
                      ['recoveryEnabled', 'Recovery Rule'],
                      ['durationLimitEnabled', 'Duration Limits'],
                    ] as const
                  ).map(([toggleKey, label]) => (
                    <label key={toggleKey} className="inline-flex items-center gap-1.5 cursor-pointer text-purple-100">
                      <input
                        type="checkbox"
                        checked={editingProfile.ruleToggles?.[toggleKey] !== false}
                        onChange={(e) =>
                          setEditingProfile({
                            ...editingProfile,
                            ruleToggles: {
                              ...(editingProfile.ruleToggles || {}),
                              [toggleKey]: e.target.checked,
                            },
                          })
                        }
                        className="accent-purple-400"
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <div>
                  <label htmlFor="adm-change-summary" className="block text-[10px] text-purple-200 mb-1">
                    Audit Change Summary
                  </label>
                  <input
                    id="adm-change-summary"
                    type="text"
                    value={editorChangeSummary}
                    onChange={(e) => setEditorChangeSummary(e.target.value)}
                    className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                  />
                </div>
                <div>
                  <label htmlFor="adm-internal-notes" className="flex items-center gap-1 text-[10px] text-amber-200 mb-1">
                    <Lock className="w-3 h-3" />
                    <span>Internal Admin Notes (Never Visible to Standard Users)</span>
                  </label>
                  <textarea
                    id="adm-internal-notes"
                    rows={2}
                    value={editorAdminNotes}
                    onChange={(e) => setEditorAdminNotes(e.target.value)}
                    placeholder="Private governance notes stored in admin-only collection..."
                    className="w-full card-purple-glass-inner rounded-lg px-2.5 py-1.5 text-white"
                  />
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="submit"
                data-testid="admin-save-profile-btn"
                disabled={editorSaving}
                className="btn-neon-purple px-5 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {editorSaving
                  ? 'Saving...'
                  : editorMode === 'replace_version'
                    ? 'Publish New Version'
                    : 'Save Profile'}
              </button>
            </div>
          </form>
        )}

        {/* Version History Modal */}
        {versionModalProfile && (
          <div
            data-testid="admin-version-history-panel"
            className="card-purple-glass rounded-2xl p-5 space-y-3"
          >
            <div className="flex items-center justify-between border-b border-purple-300/20 pb-2.5">
              <div className="flex items-center gap-2 text-sm font-bold text-white">
                <FileClock className="w-4 h-4 text-purple-300" />
                <span>
                  Version History · {versionModalProfile.name} ({versionModalProfile.id})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setVersionModalProfile(null)}
                className="text-xs text-purple-200 hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>
            {versionsLoading ? (
              <div className="text-xs text-purple-200">Loading immutable versions...</div>
            ) : versionsList.length === 0 ? (
              <div className="text-xs text-purple-200">No version records found.</div>
            ) : (
              <div className="space-y-2">
                {versionsList.map((ver) => (
                  <div
                    key={ver.versionId}
                    className="card-purple-glass-inner rounded-xl p-3 text-xs space-y-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono font-bold text-white">
                        v{ver.version} ({ver.versionId})
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-purple-500/25 border border-purple-300/45 text-purple-100">
                        {ver.publicationStatus}
                      </span>
                    </div>
                    <div className="text-[11px] text-purple-200/80">
                      {ver.changeSummary || 'Version snapshot'} · Admin: {ver.publishedByAdminId} ·{' '}
                      {ver.createdAtUtc.slice(0, 16).replace('T', ' ')} UTC
                    </div>
                    <div className="font-mono text-[10px] text-purple-300">
                      Snapshot: {ver.snapshot.accountCurrency || 'USD'}{' '}
                      {ver.snapshot.initialBalance.toLocaleString()} · Obj +
                      {ver.snapshot.profitObjectivePct}% · Daily {ver.snapshot.dailyLossLimitPct}% ·
                      Overall {ver.snapshot.maxOverallLossPct}% ({ver.snapshot.overallLossBasis})
                      {sanitizeSafeExternalHttpUrl(ver.snapshot.affiliateUrl)
                        ? ' · Affiliate CTA linked'
                        : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 1: PROFILE DIRECTORY */}
        {tab === 'directory' && (
          <div className="card-eval-white rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(['all', 'active', 'draft', 'inactive', 'archived'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setProfileStatusFilter(st)}
                    className={`px-3 py-1 rounded-full font-semibold border cursor-pointer capitalize ${
                      profileStatusFilter === st
                        ? 'btn-neon-purple'
                        : 'bg-slate-50 border-purple-200 text-slate-700 hover:bg-purple-50'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 rounded-lg border border-purple-200 bg-white px-2.5 py-1.5 text-xs">
                <Search className="w-3.5 h-3.5 text-purple-600" />
                <input
                  type="search"
                  aria-label="Search evaluation profiles"
                  value={profileSearch}
                  onChange={(e) => setProfileSearch(e.target.value)}
                  placeholder="Search profile name or ID..."
                  className="bg-transparent text-slate-900 placeholder:text-slate-400 focus:outline-none w-48"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table
                data-testid="admin-profile-directory-table"
                className="w-full text-left text-xs font-mono tabular-nums"
              >
                <thead>
                  <tr className="border-b border-purple-200 bg-purple-50/70 text-slate-700">
                    <th className="py-2 px-2">Profile</th>
                    <th className="py-2 px-2">Status</th>
                    <th className="py-2 px-2">Ver</th>
                    <th className="py-2 px-2">Updated UTC</th>
                    <th className="py-2 px-2 text-right">Usage</th>
                    <th className="py-2 px-2">Last Admin</th>
                    <th className="py-2 px-2 text-right">Governance Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-purple-100">
                  {filteredProfiles.map((p) => {
                    const st = p.status || 'active';
                    return (
                      <tr key={p.id} className="hover:bg-purple-50/40">
                        <td className="py-2.5 px-2 font-sans max-w-[260px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-bold text-slate-900">{p.name}</span>
                            {sanitizeSafeExternalHttpUrl(p.affiliateUrl) && (
                              <span
                                data-testid={`admin-affiliate-badge-${p.id}`}
                                title="Affiliate CTA link configured"
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-semibold bg-purple-100 border border-purple-300 text-purple-800"
                              >
                                <Link2 className="w-2.5 h-2.5" />
                                <span>Affiliate CTA</span>
                              </span>
                            )}
                            {(p.pendingSupersessionVersionIds?.length ?? 0) > 0 && (
                              <span
                                data-testid={`admin-pending-supersession-badge-${p.id}`}
                                title={`${p.pendingSupersessionVersionIds!.length} historical version(s) pending supersession recovery`}
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-semibold bg-amber-100 border border-amber-300 text-amber-900"
                              >
                                <ShieldAlert className="w-2.5 h-2.5" />
                                <span>{p.pendingSupersessionVersionIds!.length} Pending Supersession</span>
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-600 line-clamp-1">
                            {p.description}
                          </div>
                          <div className="text-[10px] font-mono text-purple-700 mt-0.5">
                            {p.accountCurrency || 'USD'} {p.initialBalance.toLocaleString()} · Obj +
                            {p.profitObjectivePct}% · DD {p.dailyLossLimitPct}% /{' '}
                            {p.maxOverallLossPct}%
                          </div>
                        </td>
                        <td className="py-2.5 px-2">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border uppercase ${PROFILE_STATUS_BADGE[st]}`}
                          >
                            {st}
                          </span>
                        </td>
                        <td className="py-2.5 px-2 font-bold text-purple-800">v{p.version ?? 1}</td>
                        <td className="py-2.5 px-2 text-[11px] text-slate-600 whitespace-nowrap">
                          {(p.updatedAtUtc || p.createdAtUtc || '--').slice(0, 16).replace('T', ' ')}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-800">
                          {p.usageCount ?? 0}
                        </td>
                        <td className="py-2.5 px-2 text-[11px] text-slate-600 truncate max-w-[120px]">
                          {p.updatedByAdminId || 'system_admin'}
                        </td>
                        <td className="py-2.5 px-2 text-right font-sans whitespace-nowrap">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1">
                            {st !== 'active' && st !== 'archived' && (
                              <button
                                type="button"
                                onClick={() => openEditDraftForm(p)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-purple-200 bg-white hover:bg-purple-50 text-[10px] font-semibold text-purple-800 cursor-pointer"
                              >
                                <Edit3 className="w-3 h-3" />
                                <span>Edit Draft</span>
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`replace-version-${p.id}`}
                              onClick={() => openReplaceVersionForm(p)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-purple-300 bg-purple-50 hover:bg-purple-100 text-[10px] font-semibold text-purple-900 cursor-pointer"
                            >
                              <GitBranch className="w-3 h-3" />
                              <span>Replace v+1</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => openDuplicateForm(p)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[10px] font-semibold text-slate-700 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              <span>Duplicate</span>
                            </button>
                            <button
                              type="button"
                              data-testid={`view-versions-${p.id}`}
                              onClick={() => void openVersionsModal(p)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[10px] font-semibold text-slate-700 cursor-pointer"
                            >
                              <History className="w-3 h-3" />
                              <span>Versions</span>
                            </button>
                            {st !== 'active' && st !== 'archived' ? (
                              <button
                                type="button"
                                onClick={() => void handleStatusTransition(p, 'active')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-[10px] font-semibold text-white cursor-pointer"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Activate</span>
                              </button>
                            ) : st === 'active' ? (
                              <button
                                type="button"
                                onClick={() => void handleStatusTransition(p, 'inactive')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-500 hover:bg-amber-400 text-[10px] font-semibold text-white cursor-pointer"
                              >
                                <ShieldAlert className="w-3 h-3" />
                                <span>Deactivate</span>
                              </button>
                            ) : null}
                            {st !== 'archived' && (
                              <button
                                type="button"
                                onClick={() => void handleStatusTransition(p, 'archived')}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-300 bg-slate-100 hover:bg-slate-200 text-[10px] font-semibold text-slate-700 cursor-pointer"
                              >
                                <Archive className="w-3 h-3" />
                                <span>Archive</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredProfiles.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-500 font-sans">
                        No evaluation profiles match the selected status or search filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 2: PROFILE REQUESTS */}
        {tab === 'requests' && (
          <div className="card-eval-white rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {(
                  [
                    'all',
                    'submitted',
                    'under_review',
                    'more_info_required',
                    'approved',
                    'rejected',
                  ] as const
                ).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setRequestStatusFilter(st)}
                    className={`px-3 py-1 rounded-full font-semibold border cursor-pointer capitalize ${
                      requestStatusFilter === st
                        ? 'btn-neon-purple'
                        : 'bg-slate-50 border-purple-200 text-slate-700 hover:bg-purple-50'
                    }`}
                  >
                    {st.replace(/_/g, ' ')}
                  </button>
                ))}
              </div>
            </div>

            {filteredRequests.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">
                No user evaluation profile requests found for this filter.
              </div>
            ) : (
              <div className="space-y-3">
                {filteredRequests.map((req) => {
                  const existingAdminNote = adminNotesMap[`request_${req.id}`]?.adminNotes || '';
                  const draftMsg =
                    requestDraftUserMsg[req.id] ?? req.statusMessageToUser ?? '';
                  const draftNote = requestDraftAdminNote[req.id] ?? existingAdminNote;

                  return (
                    <div
                      key={req.id}
                      data-testid={`admin-request-card-${req.id}`}
                      className="rounded-xl border border-purple-200 bg-slate-50/70 p-4 space-y-3 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-slate-900 text-sm">
                              {req.requestedName}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold border uppercase ${REQ_STATUS_BADGE[req.status]}`}
                            >
                              {req.status.replace(/_/g, ' ')}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-600 mt-0.5">
                            Requester: <strong>{req.requesterDisplayName}</strong> ({req.requesterEmail}) ·{' '}
                            {req.submittedAtUtc.slice(0, 16).replace('T', ' ')} UTC
                          </div>
                        </div>
                        {req.linkedProfileId && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-100 text-emerald-800 border border-emerald-300">
                            Linked: {req.linkedProfileId} {req.linkedVersionId ? `(${req.linkedVersionId})` : ''}
                          </span>
                        )}
                      </div>

                      <p className="text-slate-800">{req.reason}</p>
                      {req.websiteReference && (
                        <div className="text-[11px] font-mono text-purple-700 break-all">
                          Reference URL: {req.websiteReference}
                        </div>
                      )}
                      {req.additionalInfo && (
                        <div className="text-[11px] text-slate-600">
                          Additional Info: {req.additionalInfo}
                        </div>
                      )}

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-700 mb-1">
                            Status Message Shown to User
                          </label>
                          <input
                            type="text"
                            value={draftMsg}
                            onChange={(e) =>
                              setRequestDraftUserMsg((prev) => ({
                                ...prev,
                                [req.id]: e.target.value,
                              }))
                            }
                            className="w-full rounded-lg border border-purple-200 bg-white px-2.5 py-1.5 text-slate-900"
                          />
                        </div>
                        <div>
                          <label className="flex items-center gap-1 text-[10px] font-semibold text-amber-900 mb-1">
                            <Lock className="w-3 h-3" />
                            <span>Internal Admin Notes (Admin-Only)</span>
                          </label>
                          <input
                            type="text"
                            value={draftNote}
                            onChange={(e) =>
                              setRequestDraftAdminNote((prev) => ({
                                ...prev,
                                [req.id]: e.target.value,
                              }))
                            }
                            placeholder="Internal review reasoning..."
                            className="w-full rounded-lg border border-amber-300 bg-amber-50/50 px-2.5 py-1.5 text-slate-900"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleRequestAction(req, 'under_review')}
                          className="px-2.5 py-1 rounded-full border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 font-semibold text-[11px] cursor-pointer"
                        >
                          Mark Under Review
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRequestAction(req, 'more_info_required')}
                          className="px-2.5 py-1 rounded-full border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 font-semibold text-[11px] cursor-pointer"
                        >
                          Request More Info
                        </button>
                        <button
                          type="button"
                          data-testid={`approve-draft-request-${req.id}`}
                          onClick={() =>
                            void handleRequestAction(req, 'approved', {
                              openDraftAfterApprove: true,
                            })
                          }
                          className="btn-neon-purple inline-flex items-center gap-1 px-3 py-1 rounded-full font-semibold text-[11px] cursor-pointer"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          <span>Approve &amp; Open Draft Form</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRequestAction(req, 'rejected')}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-800 font-semibold text-[11px] cursor-pointer"
                        >
                          <XCircle className="w-3 h-3" />
                          <span>Reject</span>
                        </button>
                        <button
                          type="button"
                          disabled={req.status !== 'approved' || !req.linkedProfileId || !req.linkedVersionId}
                          title={
                            req.status === 'approved' && req.linkedProfileId && req.linkedVersionId
                              ? 'Mark linked evaluation profile request completed'
                              : 'Requires approved status and a published linked profile version'
                          }
                          onClick={() =>
                            void handleRequestAction(req, req.status, { markCompleted: true })
                          }
                          className="px-2.5 py-1 rounded-full border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-semibold text-[11px] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          Mark Completed
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: AUDIT LOG */}
        {tab === 'audit' && (
          <div className="card-eval-white rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Append-Only Governance Audit Trail
              </div>
              <div className="flex items-center gap-1.5 rounded-lg border border-purple-200 bg-white px-2.5 py-1.5 text-xs">
                <Search className="w-3.5 h-3.5 text-purple-600" />
                <input
                  type="search"
                  aria-label="Search audit log"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="Filter action or profile ID..."
                  className="bg-transparent text-slate-900 placeholder:text-slate-400 focus:outline-none w-48"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table
                data-testid="admin-audit-log-table"
                className="w-full text-left text-[11px] font-mono tabular-nums"
              >
                <thead>
                  <tr className="border-b border-purple-200 bg-purple-50/70 text-slate-700">
                    <th className="py-2 px-2">Timestamp UTC</th>
                    <th className="py-2 px-2">Admin UID</th>
                    <th className="py-2 px-2">Action</th>
                    <th className="py-2 px-2">Profile</th>
                    <th className="py-2 px-2">Versions</th>
                    <th className="py-2 px-2">Status</th>
                    <th className="py-2 px-2">Changed Parameters</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-purple-100">
                  {filteredAuditLogs.map((entry) => (
                    <tr key={entry.id} className="hover:bg-purple-50/40">
                      <td className="py-2 px-2 whitespace-nowrap text-slate-600">
                        {entry.timestampUtc.slice(0, 19).replace('T', ' ')}
                      </td>
                      <td className="py-2 px-2 text-slate-700 truncate max-w-[110px]">
                        {entry.adminUid}
                      </td>
                      <td className="py-2 px-2 font-semibold text-purple-800 whitespace-nowrap">
                        {entry.action}
                      </td>
                      <td className="py-2 px-2 text-slate-900 font-sans">
                        {entry.profileName || entry.profileId}
                      </td>
                      <td className="py-2 px-2 whitespace-nowrap text-slate-700">
                        {entry.previousVersion !== null && entry.previousVersion !== undefined
                          ? `v${entry.previousVersion} → v${entry.newVersion ?? '?'}`
                          : entry.newVersion
                            ? `v${entry.newVersion}`
                            : '--'}
                      </td>
                      <td className="py-2 px-2 uppercase text-slate-700">
                        {entry.publicationStatus}
                      </td>
                      <td className="py-2 px-2 text-slate-600 max-w-[260px]">
                        {entry.changedParameters.join(', ') || 'initial'}
                      </td>
                    </tr>
                  ))}
                  {filteredAuditLogs.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-500 font-sans">
                        No governance audit log entries recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
