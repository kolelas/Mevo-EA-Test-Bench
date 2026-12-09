import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FilePlus2,
  History,
  Info,
  ListFilter,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import type {
  BacktestResult,
  OptimisationRun,
  PropEvaluationBatchReport,
  PropEvaluationDailyLossBasis,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  PropEvaluationRequestStatus,
  PropEvaluationStatus,
} from '../../types/quant';
import {
  PROP_SIMULATION_DISCLAIMER,
  evaluateBacktestAgainstProfilesAsync,
  matchesEvaluationResultIdentity,
  sanitizeSafeExternalHttpUrl,
  sortAndFilterPropEvaluationResults,
  validateBacktestForPropEvaluation,
  validateProfileRequestInput,
  type PropComparisonSortKey,
} from '../../engine/propFirmEvaluator';
import { computeConfigFingerprint } from '../../engine/workspaceHelpers';
import {
  clearPropEvaluationStore,
  createDefaultPropEvaluationStoreState,
  loadPropEvaluationStore,
  mergeEvaluationReportHistory,
  savePropEvaluationStore,
} from '../../utils/propEvaluationStore';
import {
  fetchCloudUserEvaluationReports,
  fetchEvaluationProfileRequests,
  fetchEvaluationProfilesCatalog,
  recordProfileSimulationUsage,
  submitUserProfileRequest,
  syncCloudUserEvaluationReport,
  type GovernanceRuntimeContext,
} from '../../utils/propGovernanceClient';
import { downloadTextFile } from '../../engine/reportExports';
import { PropEvaluationCharts } from './PropEvaluationCharts';

interface PropFirmEvaluationPanelProps {
  displayedResult: BacktestResult | null;
  displayedWindowLabel: string;
  selectedRun: OptimisationRun | null;
  persistenceUserKey: string;
  userEmail?: string;
  userDisplayName?: string;
  isAdmin?: boolean;
  isE2eFixture?: boolean;
  strategyId: string;
  strategyName: string;
}

const HISTORY_PAGE_SIZE = 10;

const STATUS_BADGE_MAP: Record<
  PropEvaluationStatus,
  { label: string; badgeClass: string }
> = {
  passed: {
    label: 'PASSED',
    badgeClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
  },
  failed: {
    label: 'FAILED',
    badgeClass: 'bg-rose-500/20 border-rose-400/50 text-rose-200',
  },
  compliant_ended: {
    label: 'COMPLIANT ENDED',
    badgeClass: 'bg-purple-500/25 border-purple-300/60 text-purple-100',
  },
  incomplete: {
    label: 'INCOMPLETE',
    badgeClass: 'bg-amber-500/20 border-amber-400/50 text-amber-200',
  },
};

const REQUEST_STATUS_BADGE_MAP: Record<
  PropEvaluationRequestStatus,
  { label: string; badgeClass: string }
> = {
  submitted: {
    label: 'SUBMITTED',
    badgeClass: 'bg-purple-100 border-purple-300 text-purple-800',
  },
  under_review: {
    label: 'UNDER REVIEW',
    badgeClass: 'bg-indigo-100 border-indigo-300 text-indigo-800',
  },
  more_info_required: {
    label: 'MORE INFO REQUIRED',
    badgeClass: 'bg-amber-100 border-amber-300 text-amber-900',
  },
  approved: {
    label: 'APPROVED',
    badgeClass: 'bg-emerald-100 border-emerald-300 text-emerald-800',
  },
  rejected: {
    label: 'REJECTED',
    badgeClass: 'bg-rose-100 border-rose-300 text-rose-800',
  },
};

function formatDailyBasisLabel(basis: PropEvaluationDailyLossBasis): string {
  if (basis === 'max_balance_equity') return 'Max(Bal, Eq)';
  if (basis === 'equity') return 'Start Eq';
  return 'Start Bal';
}

function formatEventTypeLabel(type: string): string {
  switch (type) {
    case 'evaluation_started':
      return 'Started';
    case 'daily_reset':
      return 'Daily Reset';
    case 'trade_closed':
      return 'Trade Closed';
    case 'daily_drawdown_breach':
      return 'Daily DD Breach';
    case 'overall_drawdown_breach':
      return 'Overall DD Breach';
    case 'duration_limit_exceeded':
      return 'Duration Limit';
    case 'profit_target_reached':
      return 'Target Reached';
    case 'profit_objective_reached':
      return 'Target Reached';
    case 'evaluation_passed':
      return 'Passed';
    case 'evaluation_compliant_ended':
      return 'Dataset Ended';
    case 'warning_recovery_triggered':
      return 'Recovery Warn';
    case 'evaluation_incomplete':
      return 'Incomplete';
    default:
      return type;
  }
}

export const PropFirmEvaluationPanel: React.FC<PropFirmEvaluationPanelProps> = ({
  displayedResult,
  displayedWindowLabel,
  selectedRun,
  persistenceUserKey,
  userEmail = 'trader@mevo.local',
  userDisplayName = 'Trader',
  isAdmin = false,
  isE2eFixture = false,
  strategyId,
  strategyName,
}) => {
  const governanceCtx: GovernanceRuntimeContext = useMemo(
    () => ({
      actor: {
        uid: persistenceUserKey || 'local',
        email: userEmail,
        displayName: userDisplayName,
        isAdmin,
      },
      useCloud: Boolean(!isE2eFixture && persistenceUserKey && persistenceUserKey !== 'local'),
    }),
    [persistenceUserKey, userEmail, userDisplayName, isAdmin, isE2eFixture]
  );

  // Admin-published active evaluation profiles (strictly read-only to ordinary users)
  const [profiles, setProfiles] = useState<PropEvaluationProfile[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(() => Boolean(governanceCtx.useCloud));
  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);
  const [showProfilesDrawer, setShowProfilesDrawer] = useState(false);

  // Saved evaluation reports history (unbounded, paginated)
  const [savedReports, setSavedReports] = useState<PropEvaluationBatchReport[]>([]);
  const [activeReportId, setActiveReportId] = useState<string | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);
  const [storeRecoveryNote, setStoreRecoveryNote] = useState<string | null>(null);
  const [storageQuotaWarning, setStorageQuotaWarning] = useState<string | null>(null);
  const [cloudSyncWarning, setCloudSyncWarning] = useState<string | null>(null);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);

  // User profile request state + own request history
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [userRequests, setUserRequests] = useState<PropEvaluationProfileRequest[]>([]);
  const [showRequestsDrawer, setShowRequestsDrawer] = useState(false);
  const [reqName, setReqName] = useState('');
  const [reqReason, setReqReason] = useState('');
  const [reqWebsite, setReqWebsite] = useState('');
  const [reqAdditionalInfo, setReqAdditionalInfo] = useState('');
  const [reqErrors, setReqErrors] = useState<string[]>([]);
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reqNotice, setReqNotice] = useState<string | null>(null);

  // Evaluation runner state & monotonic race guard
  const [isEvaluating, setIsEvaluating] = useState(false);
  const [evalProgress, setEvalProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const evalAbortRef = useRef<AbortController | null>(null);
  const evalSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const autoEvaluatedIdentitiesRef = useRef<Set<string>>(new Set());
  const knownProfileIdsRef = useRef<string[]>([]);

  // Table filter, search & sort state
  const [statusFilter, setStatusFilter] = useState<PropEvaluationStatus | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<PropComparisonSortKey>('ruleCompliance');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [inspectedProfileId, setInspectedProfileId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'events' | 'daily'>('events');

  const activePartnerLinkCount = useMemo(
    () => profiles.filter((p) => Boolean(sanitizeSafeExternalHttpUrl(p.affiliateUrl))).length,
    [profiles]
  );

  // Identity key uniquely binding the currently selected backtest/pass/window
  const currentResultIdentityKey = useMemo(() => {
    if (!displayedResult) return null;
    const cfgFp = computeConfigFingerprint(displayedResult.config, displayedResult.config.strategyId);
    const dsFp = displayedResult.dataQuality?.summary?.fingerprint || 'no_dataset_fp';
    return `${persistenceUserKey}::${strategyId}::${displayedResult.id}::${cfgFp}::${dsFp}`;
  }, [displayedResult, persistenceUserKey, strategyId]);

  const reloadCatalogAndRequests = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setProfilesLoading(true);
    try {
      const [catalog, requests] = await Promise.all([
        fetchEvaluationProfilesCatalog(governanceCtx),
        fetchEvaluationProfileRequests(governanceCtx).catch(() => [] as PropEvaluationProfileRequest[]),
      ]);
      if (loadSeqRef.current !== seq) return;
      const activeOnly = catalog.filter((p) => !p.status || p.status === 'active');
      const prevKnownSet = new Set(knownProfileIdsRef.current);
      const newlyPublishedIds = activeOnly
        .map((p) => p.id)
        .filter((id) => !prevKnownSet.has(id));
      knownProfileIdsRef.current = Array.from(
        new Set([...knownProfileIdsRef.current, ...activeOnly.map((p) => p.id)])
      );
      setProfiles(activeOnly);
      setSelectedProfileIds((prev) => {
        if (activeOnly.length === 0) return [];
        const activeIdSet = new Set(activeOnly.map((p) => p.id));
        const kept = prev.filter((id) => activeIdSet.has(id));
        const merged = Array.from(new Set([...kept, ...newlyPublishedIds]));
        return merged.length > 0 ? merged : activeOnly.map((p) => p.id);
      });
      setUserRequests(requests);
    } catch (err) {
      if (loadSeqRef.current === seq) {
        setCloudSyncWarning(
          err instanceof Error
            ? `Unable to load cloud evaluation profiles: ${err.message}`
            : 'Unable to load cloud evaluation profiles.'
        );
      }
    } finally {
      if (loadSeqRef.current === seq) {
        setProfilesLoading(false);
      }
    }
  }, [governanceCtx]);

  // Hydrate governance catalog + requests + lossless evaluation history on user/strategy switch
  useEffect(() => {
    evalAbortRef.current?.abort();
    evalSeqRef.current += 1;
    const key = `${persistenceUserKey}::${strategyId}`;
    setHydratedKey(null);
    setActiveReportId(null);
    setInspectedProfileId(null);
    setStorageQuotaWarning(null);
    setCloudSyncWarning(null);
    autoEvaluatedIdentitiesRef.current.clear();

    const loaded = loadPropEvaluationStore(persistenceUserKey, strategyId);
    knownProfileIdsRef.current =
      loaded.state.knownProfileIds && loaded.state.knownProfileIds.length > 0
        ? [...loaded.state.knownProfileIds]
        : [...loaded.state.selectedProfileIds];
    if (loaded.status === 'loaded') {
      setSelectedProfileIds(loaded.state.selectedProfileIds);
    }
    setSavedReports(loaded.state.savedReports);
    if (loaded.status === 'corrupt' || loaded.status === 'incompatible_version') {
      setStoreRecoveryNote(loaded.reason);
    } else {
      setStoreRecoveryNote(null);
    }

    let cancelled = false;
    void (async () => {
      await reloadCatalogAndRequests();
      if (governanceCtx.useCloud) {
        try {
          const cloudReports = await fetchCloudUserEvaluationReports(
            governanceCtx,
            strategyId
          );
          if (!cancelled && cloudReports.length > 0) {
            setSavedReports((prev) => mergeEvaluationReportHistory(prev, cloudReports));
          }
        } catch (err) {
          if (!cancelled) {
            setCloudSyncWarning(
              err instanceof Error
                ? `Cloud evaluation history load warning: ${err.message}`
                : 'Cloud evaluation history could not be loaded.'
            );
          }
        }
      }
      if (!cancelled) {
        setHydratedKey(key);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [persistenceUserKey, strategyId, governanceCtx, reloadCatalogAndRequests]);

  // Persist evaluation selection & history non-destructively (never truncates, handles quota errors cleanly)
  useEffect(() => {
    const key = `${persistenceUserKey}::${strategyId}`;
    if (hydratedKey !== key || storeRecoveryNote) return;
    const res = savePropEvaluationStore(persistenceUserKey, strategyId, {
      selectedProfileIds,
      knownProfileIds: knownProfileIdsRef.current,
      savedReports,
      activeReportId,
    });
    if (!res.ok && res.quotaExceeded) {
      setStorageQuotaWarning(
        res.error ||
          'Local storage quota reached; existing evaluation history was preserved untouched.'
      );
    } else if (res.ok) {
      setStorageQuotaWarning(null);
    }
  }, [
    hydratedKey,
    persistenceUserKey,
    strategyId,
    selectedProfileIds,
    savedReports,
    activeReportId,
    storeRecoveryNote,
  ]);

  const dataCheck = useMemo(
    () => validateBacktestForPropEvaluation(displayedResult),
    [displayedResult]
  );

  // Strict stale-report prevention:
  // ONLY match activeReport if it strictly satisfies matchesEvaluationResultIdentity for displayedResult!
  const activeReport: PropEvaluationBatchReport | null = useMemo(() => {
    if (!displayedResult) return null;
    if (activeReportId) {
      const explicit = savedReports.find((r) => r.id === activeReportId);
      if (
        explicit &&
        matchesEvaluationResultIdentity(explicit, displayedResult, strategyId, persistenceUserKey)
      ) {
        return explicit;
      }
    }
    return (
      savedReports.find((r) =>
        matchesEvaluationResultIdentity(r, displayedResult, strategyId, persistenceUserKey)
      ) || null
    );
  }, [savedReports, activeReportId, displayedResult, strategyId, persistenceUserKey]);

  const selectedProfiles = useMemo(
    () => profiles.filter((p) => selectedProfileIds.includes(p.id) && (!p.status || p.status === 'active')),
    [profiles, selectedProfileIds]
  );

  const runPropEvaluation = async (profilesOverride?: PropEvaluationProfile[]) => {
    const targets = profilesOverride ?? (selectedProfiles.length > 0 ? selectedProfiles : profiles);
    if (targets.length === 0) return;

    evalAbortRef.current?.abort();
    const controller = new AbortController();
    evalAbortRef.current = controller;
    const seq = ++evalSeqRef.current;
    const targetIdentitySnapshot = currentResultIdentityKey;

    setIsEvaluating(true);
    setEvalProgress({ done: 0, total: targets.length });

    try {
      const report = await evaluateBacktestAgainstProfilesAsync(displayedResult, targets, {
        ownerId: persistenceUserKey,
        sourceBacktestResultId: displayedResult?.id ?? null,
        sourceRunId: selectedRun?.id ?? null,
        sourcePassNumber: selectedRun?.passNumber ?? null,
        signal: controller.signal,
        onProgress: (done, total) => {
          if (evalSeqRef.current === seq) {
            setEvalProgress({ done, total });
          }
        },
      });

      // Discard stale async completion if user switched backtest/strategy/pass while running
      if (evalSeqRef.current !== seq || targetIdentitySnapshot !== currentResultIdentityKey) {
        return;
      }

      setSavedReports((prev) => {
        const deduped = prev.filter((r) => r.id !== report.id);
        return [report, ...deduped];
      });
      setActiveReportId(report.id);
      setHistoryPage(1);
      setInspectedProfileId(report.results[0]?.profileId ?? null);
      setStoreRecoveryNote(null);

      void recordProfileSimulationUsage(
        governanceCtx,
        targets.map((p) => p.id)
      );
      if (governanceCtx.useCloud) {
        void syncCloudUserEvaluationReport(governanceCtx, report).catch((err) => {
          setCloudSyncWarning(
            err instanceof Error
              ? `Cloud evaluation report sync failed (kept locally): ${err.message}`
              : 'Cloud evaluation report sync failed (kept locally).'
          );
        });
      }
    } finally {
      if (evalSeqRef.current === seq) {
        evalAbortRef.current = null;
        setIsEvaluating(false);
      }
    }
  };

  // Clear stale selection immediately whenever displayedResult changes, and auto-run if valid & absent
  useEffect(() => {
    evalAbortRef.current?.abort();
    evalSeqRef.current += 1;
    setIsEvaluating(false);

    const key = `${persistenceUserKey}::${strategyId}`;
    if (hydratedKey !== key || profilesLoading) return;

    if (!displayedResult || !dataCheck.valid) {
      setActiveReportId(null);
      setInspectedProfileId(null);
      return;
    }

    const matchingSaved = savedReports.find((r) =>
      matchesEvaluationResultIdentity(r, displayedResult, strategyId, persistenceUserKey)
    );
    if (matchingSaved) {
      setActiveReportId(matchingSaved.id);
      setInspectedProfileId(matchingSaved.results[0]?.profileId ?? null);
      if (currentResultIdentityKey) {
        autoEvaluatedIdentitiesRef.current.add(currentResultIdentityKey);
      }
      return;
    }

    // No saved report for this exact backtest/pass: clear previous report immediately
    setActiveReportId(null);
    setInspectedProfileId(null);

    if (
      currentResultIdentityKey &&
      selectedProfiles.length > 0 &&
      !autoEvaluatedIdentitiesRef.current.has(currentResultIdentityKey)
    ) {
      autoEvaluatedIdentitiesRef.current.add(currentResultIdentityKey);
      void runPropEvaluation(selectedProfiles);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydratedKey, profilesLoading, currentResultIdentityKey, dataCheck.valid, strategyId, persistenceUserKey]);

  const handleResetHistoryOnly = () => {
    clearPropEvaluationStore(persistenceUserKey, strategyId);
    const def = createDefaultPropEvaluationStoreState(profiles);
    setSelectedProfileIds(def.selectedProfileIds);
    setSavedReports([]);
    setActiveReportId(null);
    setStoreRecoveryNote(null);
    setStorageQuotaWarning(null);
  };

  const handleSubmitProfileRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setReqNotice(null);
    const check = validateProfileRequestInput({
      requestedName: reqName,
      reason: reqReason,
      websiteReference: reqWebsite,
      additionalInfo: reqAdditionalInfo,
    });
    if (!check.valid) {
      setReqErrors(check.errors);
      return;
    }
    setReqErrors([]);
    setReqSubmitting(true);
    try {
      const created = await submitUserProfileRequest(governanceCtx, {
        requestedName: reqName,
        reason: reqReason,
        websiteReference: reqWebsite,
        additionalInfo: reqAdditionalInfo,
      });
      setUserRequests((prev) => [created, ...prev]);
      setReqName('');
      setReqReason('');
      setReqWebsite('');
      setReqAdditionalInfo('');
      setShowRequestForm(false);
      setShowRequestsDrawer(true);
      setReqNotice(
        `Request "${created.requestedName}" submitted (${created.status}). An administrator will review and configure any approved profile as a draft before activation.`
      );
    } catch (err) {
      setReqErrors([err instanceof Error ? err.message : 'Unable to submit profile request.']);
    } finally {
      setReqSubmitting(false);
    }
  };

  const filteredResults = useMemo(() => {
    if (!activeReport) return [];
    return sortAndFilterPropEvaluationResults(activeReport.results, {
      statusFilter,
      searchQuery,
      sortBy,
      sortDirection,
    });
  }, [activeReport, statusFilter, searchQuery, sortBy, sortDirection]);

  const inspectedResult = useMemo(() => {
    if (!activeReport || activeReport.results.length === 0) return null;
    return (
      activeReport.results.find((r) => r.profileId === inspectedProfileId) ||
      filteredResults[0] ||
      activeReport.results[0]
    );
  }, [activeReport, inspectedProfileId, filteredResults]);

  const toggleSortColumn = (col: PropComparisonSortKey) => {
    if (sortBy === col) {
      setSortDirection((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDirection(col === 'maxDrawdown' ? 'asc' : 'desc');
    }
  };

  const totalHistoryPages = Math.max(1, Math.ceil(savedReports.length / HISTORY_PAGE_SIZE));
  const pagedHistoryReports = useMemo(() => {
    const start = (historyPage - 1) * HISTORY_PAGE_SIZE;
    return savedReports.slice(start, start + HISTORY_PAGE_SIZE);
  }, [savedReports, historyPage]);

  const summary = activeReport?.summary;
  const totalTested = summary?.totalProfilesTested ?? 0;

  return (
    <div
      data-testid="prop-firm-evaluation-panel"
      className="eval-white-foundation rounded-2xl p-4 sm:p-5 space-y-4"
    >
      {/* Top Banner: Simulation Disclaimer, Data Provenance & Read-Only Governance Controls */}
      <div className="card-purple-glass rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <ShieldCheck className="w-4 h-4 text-purple-300 shrink-0" />
              <span className="font-bold text-white text-sm">
                Prop Firm Evaluation Simulator (Admin-Managed Profiles)
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${
                  (activeReport?.isSyntheticData ?? displayedResult?.isSyntheticData ?? true)
                    ? 'bg-amber-500/20 border-amber-400/45 text-amber-200'
                    : 'bg-emerald-500/20 border-emerald-400/45 text-emerald-200'
                }`}
              >
                {(activeReport?.isSyntheticData ?? displayedResult?.isSyntheticData ?? true)
                  ? 'SYNTHETIC DATASET'
                  : 'IMPORTED / HISTORICAL DATASET'}
              </span>
              {selectedRun && (
                <span
                  data-testid="prop-eval-source-badge"
                  className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-purple-500/30 border border-purple-300/60 text-purple-100"
                >
                  Source: Pass #{selectedRun.passNumber} · {displayedWindowLabel}
                </span>
              )}
            </div>
            <p className="text-[11px] text-purple-100/80 leading-relaxed">
              {PROP_SIMULATION_DISCLAIMER} Evaluation profiles are centrally governed by administrators; users select active published profiles or submit requests for new profiles.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <button
              type="button"
              data-testid="toggle-available-profiles-btn"
              onClick={() => setShowProfilesDrawer((s) => !s)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 border border-purple-300/35 text-purple-100 font-semibold cursor-pointer"
            >
              <ListFilter className="w-3.5 h-3.5 text-purple-300" />
              <span>Available Profiles ({selectedProfiles.length}/{profiles.length})</span>
            </button>

            <button
              type="button"
              data-testid="open-profile-request-btn"
              onClick={() => {
                setShowRequestForm((s) => !s);
                setReqErrors([]);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-purple-500/25 hover:bg-purple-500/40 border border-purple-300/50 text-white font-semibold cursor-pointer"
            >
              <FilePlus2 className="w-3.5 h-3.5 text-purple-200" />
              <span>Request an Evaluation Profile</span>
            </button>

            <button
              type="button"
              data-testid="toggle-my-requests-btn"
              onClick={() => setShowRequestsDrawer((s) => !s)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 border border-purple-300/30 text-purple-100 font-semibold cursor-pointer"
            >
              <History className="w-3.5 h-3.5 text-purple-300" />
              <span>My Requests ({userRequests.length})</span>
            </button>

            {isEvaluating ? (
              <button
                type="button"
                onClick={() => evalAbortRef.current?.abort()}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full bg-rose-500 hover:bg-rose-400 text-white font-semibold cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>
                  Stop ({evalProgress.done}/{evalProgress.total})
                </span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="run-prop-evaluation-btn"
                onClick={() => void runPropEvaluation()}
                disabled={selectedProfiles.length === 0 || !displayedResult}
                className="btn-neon-purple inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full font-semibold cursor-pointer disabled:opacity-45"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Run Evaluation</span>
              </button>
            )}
          </div>
        </div>

        {/* Active Result Identity & Lossless History Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-purple-300/20 text-[10px] font-mono text-purple-200/80 min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 max-w-full overflow-hidden">
            <span className="truncate max-w-full">
              Strategy: <strong className="text-white">{activeReport?.strategyName || strategyName}</strong>
            </span>
            <span>·</span>
            <span className="truncate max-w-[260px]">
              Feed:{' '}
              <strong className="text-white">
                {activeReport?.datasetProvider || displayedResult?.dataQuality?.provider || 'No backtest loaded'}
              </strong>
            </span>
            {activeReport && (
              <>
                <span>·</span>
                <span data-testid="prop-eval-report-id" className="whitespace-nowrap">
                  Report: {activeReport.id}
                </span>
                <span>·</span>
                <span className="whitespace-nowrap">Hash: {activeReport.batchHash}</span>
                {activeReport.profileVersionSetKey && (
                  <>
                    <span>·</span>
                    <span
                      className="inline-block truncate max-w-[220px] align-bottom text-purple-200/75"
                      title={activeReport.profileVersionSetKey}
                    >
                      VersionSet: {activeReport.results.length} profiles
                    </span>
                  </>
                )}
                {activeReport.interrupted && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-400/40">
                    INTERRUPTED ({activeReport.results.length} completed)
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {savedReports.length > 0 && (
              <button
                type="button"
                data-testid="toggle-eval-history-btn"
                onClick={() => setShowHistoryDrawer((s) => !s)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 border border-purple-300/30 text-purple-100 cursor-pointer"
              >
                <History className="w-3 h-3 text-purple-300" />
                <span>History ({savedReports.length})</span>
              </button>
            )}
            {activeReport && (
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    JSON.stringify(activeReport, null, 2),
                    `${activeReport.symbol}_prop_evaluation_${activeReport.batchHash}.json`,
                    'application/json'
                  )
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 border border-purple-300/30 text-purple-100 cursor-pointer"
              >
                <Download className="w-3 h-3 text-purple-300" />
                <span>Export JSON</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Notices & Recovery Alerts */}
      {reqNotice && (
        <div
          role="status"
          data-testid="prop-request-success-notice"
          className="rounded-xl border border-purple-300 bg-purple-50 px-3.5 py-2.5 text-xs text-purple-950 flex items-center justify-between gap-2"
        >
          <span>{reqNotice}</span>
          <button
            type="button"
            onClick={() => setReqNotice(null)}
            className="text-[11px] font-semibold text-purple-700 hover:text-purple-950 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {cloudSyncWarning && (
        <div
          role="status"
          data-testid="prop-eval-cloud-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950 flex items-center justify-between gap-2"
        >
          <span>{cloudSyncWarning}</span>
          <button
            type="button"
            onClick={() => setCloudSyncWarning(null)}
            className="text-[11px] font-semibold text-amber-800 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {storageQuotaWarning && (
        <div
          role="status"
          data-testid="prop-eval-quota-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950 flex items-center justify-between gap-2"
        >
          <span>{storageQuotaWarning}</span>
          <button
            type="button"
            onClick={() => setStorageQuotaWarning(null)}
            className="text-[11px] font-semibold text-amber-800 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {storeRecoveryNote && (
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2"
        >
          <span>{storeRecoveryNote}</span>
          <button
            type="button"
            onClick={handleResetHistoryOnly}
            className="px-3 py-1 rounded-lg bg-amber-500 text-white font-semibold cursor-pointer"
          >
            Clear Corrupted History
          </button>
        </div>
      )}

      {/* User-Side Request an Evaluation Profile Form */}
      {showRequestForm && (
        <form
          onSubmit={(e) => void handleSubmitProfileRequest(e)}
          data-testid="prop-profile-request-form"
          className="card-eval-white rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-purple-100 pb-2.5">
            <div>
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Request a New Evaluation Profile
              </h3>
              <p className="text-[11px] text-slate-600">
                Submit rule preferences or reference documentation to administrators. Approved profiles are reviewed, configured as drafts, and explicitly published by admins.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowRequestForm(false);
                setReqErrors([]);
              }}
              className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              Cancel
            </button>
          </div>

          {reqErrors.length > 0 && (
            <div
              role="alert"
              data-testid="prop-profile-request-errors"
              className="rounded-lg bg-rose-50 border border-rose-300 p-2.5 text-xs text-rose-800 space-y-0.5"
            >
              {reqErrors.map((err, i) => (
                <div key={i}>• {err}</div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div>
              <label htmlFor="req-profile-name" className="block text-[11px] font-semibold text-slate-700 mb-1">
                Requested Profile / Provider Name *
              </label>
              <input
                id="req-profile-name"
                type="text"
                required
                value={reqName}
                onChange={(e) => setReqName(e.target.value)}
                placeholder="e.g. Institutional Swing 150K Rule Set"
                className="w-full rounded-lg border border-purple-200 bg-white px-3 py-2 text-slate-900 focus:outline-none focus:border-purple-500"
              />
            </div>

            <div>
              <label htmlFor="req-website-url" className="block text-[11px] font-semibold text-slate-700 mb-1">
                Optional Website / Rule Specification URL (https://)
              </label>
              <input
                id="req-website-url"
                type="text"
                value={reqWebsite}
                onChange={(e) => setReqWebsite(e.target.value)}
                placeholder="https://example.com/rules"
                className="w-full rounded-lg border border-purple-200 bg-white px-3 py-2 text-slate-900 focus:outline-none focus:border-purple-500"
              />
            </div>

            <div className="md:col-span-2">
              <label htmlFor="req-reason" className="block text-[11px] font-semibold text-slate-700 mb-1">
                Reason / Desired Rule Summary *
              </label>
              <textarea
                id="req-reason"
                rows={2}
                required
                value={reqReason}
                onChange={(e) => setReqReason(e.target.value)}
                placeholder="Describe why you need this rule profile (e.g., daily loss basis, trailing drawdown lock, profit target, reset timezone)."
                className="w-full rounded-lg border border-purple-200 bg-white px-3 py-2 text-slate-900 focus:outline-none focus:border-purple-500"
              />
            </div>

            <div className="md:col-span-2">
              <label htmlFor="req-extra" className="block text-[11px] font-semibold text-slate-700 mb-1">
                Additional Information (Optional)
              </label>
              <textarea
                id="req-extra"
                rows={2}
                value={reqAdditionalInfo}
                onChange={(e) => setReqAdditionalInfo(e.target.value)}
                placeholder="Account balance tiers, min trading days, consistency cap notes..."
                className="w-full rounded-lg border border-purple-200 bg-white px-3 py-2 text-slate-900 focus:outline-none focus:border-purple-500"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="submit"
              data-testid="submit-profile-request-btn"
              disabled={reqSubmitting}
              className="btn-neon-purple px-4 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {reqSubmitting ? 'Submitting...' : 'Submit Profile Request'}
            </button>
          </div>
        </form>
      )}

      {/* User's Own Profile Request History / Status Tracking (Strictly Scoped; Zero Admin Notes) */}
      {showRequestsDrawer && (
        <div
          data-testid="prop-user-requests-drawer"
          className="card-eval-white rounded-xl p-4 space-y-3"
        >
          <div className="flex items-center justify-between border-b border-purple-100 pb-2">
            <div>
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                My Evaluation Profile Requests
              </h3>
              <p className="text-[11px] text-slate-600">
                Track administrator review progress on your submitted profile requests.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void reloadCatalogAndRequests()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-purple-200 text-xs text-purple-700 hover:bg-purple-50 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Refresh</span>
            </button>
          </div>

          {userRequests.length === 0 ? (
            <div className="text-xs text-slate-500 py-3">
              You have not submitted any evaluation profile requests yet.
            </div>
          ) : (
            <div className="space-y-2">
              {userRequests.map((req) => {
                const badge = REQUEST_STATUS_BADGE_MAP[req.status];
                return (
                  <div
                    key={req.id}
                    className="rounded-xl border border-purple-100 bg-slate-50/70 p-3 text-xs space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-slate-900">{req.requestedName}</span>
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.badgeClass}`}
                        >
                          {badge.label}
                        </span>
                        <span className="font-mono text-[10px] text-slate-500">
                          {req.submittedAtUtc.slice(0, 16).replace('T', ' ')} UTC
                        </span>
                      </div>
                    </div>
                    <p className="text-slate-700">{req.reason}</p>
                    {req.websiteReference && (
                      <div className="text-[11px] font-mono text-purple-700 break-all">
                        Ref: {req.websiteReference}
                      </div>
                    )}
                    {req.statusMessageToUser && (
                      <div className="text-[11px] text-purple-900 bg-purple-50 border border-purple-200 rounded-lg px-2.5 py-1.5">
                        Status Note: {req.statusMessageToUser}
                      </div>
                    )}
                    {req.linkedProfileId && (
                      <div className="text-[10px] font-mono text-emerald-700">
                        Published Profile: {req.linkedProfileId}
                        {req.linkedVersionId ? ` (${req.linkedVersionId})` : ''}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Available Evaluation Profiles (Strictly Read-Only Selection for Simulation) */}
      {showProfilesDrawer && (
        <div
          data-testid="prop-available-profiles-drawer"
          className="card-eval-white rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-purple-100 pb-2.5">
            <div>
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Available Evaluation Profiles (Admin-Published Active Catalog)
              </h3>
              <p className="text-[11px] text-slate-600">
                Select which published fictional evaluation profiles to simulate. Profile parameters are governed by administrators.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSelectedProfileIds(profiles.map((p) => p.id))}
                className="px-2.5 py-1 rounded-full border border-purple-200 bg-purple-50 text-purple-800 font-semibold hover:bg-purple-100 cursor-pointer"
              >
                Select All Active
              </button>
              <button
                type="button"
                onClick={() => void reloadCatalogAndRequests()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-purple-200 bg-white text-slate-700 hover:bg-purple-50 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${profilesLoading ? 'animate-spin' : ''}`} />
                <span>Sync Catalog</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {profiles.map((p) => {
              const checked = selectedProfileIds.includes(p.id);
              return (
                <label
                  key={p.id}
                  className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 cursor-pointer transition-colors ${
                    checked
                      ? 'bg-purple-50/70 border-purple-400'
                      : 'bg-slate-50 border-slate-200 opacity-75'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      setSelectedProfileIds((prev) =>
                        e.target.checked
                          ? [...prev, p.id]
                          : prev.filter((id) => id !== p.id)
                      );
                    }}
                    className="mt-0.5 accent-purple-600"
                  />
                  <div className="min-w-0 space-y-0.5 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      {(() => {
                        const drawerSafeUrl = sanitizeSafeExternalHttpUrl(p.affiliateUrl);
                        return drawerSafeUrl ? (
                          <a
                            href={drawerSafeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            title={`Visit ${p.name}`}
                            className="inline-flex items-center gap-1 font-bold text-slate-900 hover:text-purple-700 underline decoration-purple-300 underline-offset-2 truncate"
                          >
                            <span className="truncate">{p.name}</span>
                            <ExternalLink className="w-3 h-3 text-purple-600 shrink-0" />
                          </a>
                        ) : (
                          <span className="font-bold text-slate-900 truncate">{p.name}</span>
                        );
                      })()}
                      <span className="px-1.5 py-0.5 rounded-full text-[9px] font-mono font-semibold bg-purple-100 text-purple-800 border border-purple-200">
                        v{p.version ?? 1}
                      </span>
                    </div>
                    <div className="font-mono text-[10px] text-slate-700">
                      {p.accountCurrency || 'USD'} {p.initialBalance.toLocaleString()} · Obj +
                      {p.profitObjectivePct}% · Daily {p.dailyLossLimitPct}% ({p.dailyLossBasis}) ·
                      Overall {p.maxOverallLossPct}% (
                      {p.overallLossBasis === 'trailing_high_water' ? 'Trailing HWM' : 'Static'})
                    </div>
                    <div className="font-mono text-[10px] text-slate-500">
                      Min {p.minTradingDays}d / {p.minTrades} trd · Reset {p.resetTimezone}{' '}
                      {String(p.resetHourLocal).padStart(2, '0')}:00
                      {p.maxCalendarDays !== null ? ` · Max ${p.maxCalendarDays}d` : ''}
                      {p.maxSingleDayProfitSharePct !== null
                        ? ` · Consistency ≤${p.maxSingleDayProfitSharePct}%`
                        : ''}
                    </div>
                  </div>
                </label>
              );
            })}
            {profiles.length === 0 && (
              <div className="col-span-2 text-xs text-slate-500 py-4 text-center">
                No active evaluation profiles are currently published.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Paginated Lossless Evaluation Report History Drawer */}
      {showHistoryDrawer && savedReports.length > 0 && (
        <div
          data-testid="prop-eval-history-drawer"
          className="card-eval-white rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-purple-100 pb-2">
            <div>
              <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                Saved Evaluation History ({savedReports.length} Total · Lossless)
              </h3>
              <p className="text-[11px] text-slate-600">
                Historical reports preserve exact simulated timelines and embedded rule snapshots across profile version updates.
              </p>
            </div>
            <div className="flex items-center gap-1.5 text-xs">
              <button
                type="button"
                disabled={historyPage <= 1}
                onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                className="p-1 rounded border border-purple-200 text-purple-700 disabled:opacity-40 cursor-pointer"
                aria-label="Previous history page"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="font-mono text-[11px] text-slate-700">
                Page {historyPage}/{totalHistoryPages}
              </span>
              <button
                type="button"
                disabled={historyPage >= totalHistoryPages}
                onClick={() => setHistoryPage((p) => Math.min(totalHistoryPages, p + 1))}
                className="p-1 rounded border border-purple-200 text-purple-700 disabled:opacity-40 cursor-pointer"
                aria-label="Next history page"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            {pagedHistoryReports.map((rep) => {
              const matchesCurrent = matchesEvaluationResultIdentity(
                rep,
                displayedResult,
                strategyId,
                persistenceUserKey
              );
              const isSelected = activeReport?.id === rep.id;
              return (
                <button
                  key={rep.id}
                  type="button"
                  onClick={() => {
                    if (matchesCurrent) {
                      setActiveReportId(rep.id);
                      setInspectedProfileId(rep.results[0]?.profileId ?? null);
                    }
                  }}
                  disabled={!matchesCurrent}
                  title={
                    matchesCurrent
                      ? 'Load report for the currently selected backtest result'
                      : 'Bound to a different backtest pass/config; select that pass to view'
                  }
                  className={`w-full text-left px-3 py-2 rounded-lg border text-[11px] font-mono flex flex-wrap items-center justify-between gap-2 ${
                    isSelected
                      ? 'bg-purple-100 border-purple-500 text-purple-950 font-semibold'
                      : matchesCurrent
                        ? 'bg-white border-purple-200 text-slate-800 hover:bg-purple-50 cursor-pointer'
                        : 'bg-slate-50 border-slate-200 text-slate-400 cursor-not-allowed'
                  }`}
                >
                  <span>
                    {rep.symbol} {rep.timeframe} · {rep.sourcePassNumber ? `Pass #${rep.sourcePassNumber}` : 'Manual'} ·{' '}
                    {rep.summary.simulatedPasses}/{rep.summary.totalProfilesTested} pass
                  </span>
                  <span>
                    {rep.evaluatedAtUtc.slice(0, 16).replace('T', ' ')} · {rep.batchHash}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Empty / Incomplete States */}
      {!displayedResult && (
        <div
          data-testid="prop-eval-empty-state"
          className="card-purple-glass rounded-xl p-6 text-center space-y-2"
        >
          <div className="text-sm font-semibold text-white">
            No Completed Optimizer Backtest Selected
          </div>
          <p className="text-xs text-purple-200/80 max-w-lg mx-auto">
            Run a Manual Config test or select a pass from the Strategies table above to evaluate its chronological equity curve and trades against active admin-managed evaluation profiles.
          </p>
        </div>
      )}

      {displayedResult && !dataCheck.valid && (
        <div
          role="alert"
          data-testid="prop-eval-incomplete-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">Incomplete Backtest / Dataset Detected</div>
            <div className="text-[11px] text-amber-900 mt-0.5">{dataCheck.errors.join(' ')}</div>
          </div>
        </div>
      )}

      {displayedResult && dataCheck.valid && !activeReport && !isEvaluating && (
        <div
          data-testid="prop-eval-pending-banner"
          className="card-purple-glass rounded-xl p-5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="space-y-1">
            <div className="text-xs font-bold text-white">
              {profilesLoading
                ? 'Loading Active Evaluation Profiles...'
                : profiles.length === 0
                  ? 'No Active Evaluation Profiles Currently Published'
                  : 'Ready to Evaluate Selected Backtest Result'}
            </div>
            <div className="text-[11px] text-purple-200/80">
              {profilesLoading
                ? 'Fetching published governance catalog from Cloud Firestore.'
                : profiles.length === 0
                  ? 'All profiles are currently inactive/archived or awaiting administrator publication. You may submit a profile request above.'
                  : `${selectedRun ? `Pass #${selectedRun.passNumber}` : displayedWindowLabel} has not been evaluated against your selected profiles yet.`}
            </div>
          </div>
          <button
            type="button"
            disabled={profilesLoading || selectedProfiles.length === 0}
            onClick={() => void runPropEvaluation()}
            className="btn-neon-purple px-4 py-2 rounded-full text-xs font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            Run Evaluation Now
          </button>
        </div>
      )}

      {/* Main Evaluation Dashboard */}
      {activeReport && summary && (
        <>
          {/* 9 Summary KPI Cards (Dark-Purple Glass + Neon-Purple Accents) */}
          <div
            data-testid="prop-eval-kpi-grid"
            className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-xs"
          >
            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Profiles Tested</div>
              <div className="text-base font-bold font-mono tabular-nums text-white mt-0.5">
                {summary.totalProfilesTested}
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Admin-published profiles</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Simulated Passes</div>
              <div className="text-base font-bold font-mono tabular-nums text-emerald-300 mt-0.5">
                {summary.simulatedPasses}
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">
                Compliant ended: {summary.compliantEndedCount}
              </div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Simulated Failures</div>
              <div className="text-base font-bold font-mono tabular-nums text-rose-300 mt-0.5">
                {summary.simulatedFailures}
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Rule breach events</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Incomplete Evaluations</div>
              <div className="text-base font-bold font-mono tabular-nums text-amber-300 mt-0.5">
                {summary.incompleteEvaluations}
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Invalid config or dataset</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Simulated Pass %</div>
              <div className="text-base font-bold font-mono tabular-nums text-purple-300 mt-0.5">
                {summary.simulatedPassRatePct.toFixed(1)}%
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Historical simulation only</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Avg Compliant Duration</div>
              <div className="text-base font-bold font-mono tabular-nums text-white mt-0.5">
                {summary.averageDurationDays.toFixed(1)}d
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Mean across valid runs</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Longest Compliant Duration</div>
              <div className="text-base font-bold font-mono tabular-nums text-purple-300 mt-0.5">
                {summary.longestCompliantDurationDays.toFixed(1)}d
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Max pre-breach survival</div>
            </div>

            <div className="card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Avg Max Drawdown</div>
              <div className="text-base font-bold font-mono tabular-nums text-rose-300 mt-0.5">
                -{summary.averageMaxDrawdownPct.toFixed(2)}%
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">Overall drawdown peak</div>
            </div>

            <div className="col-span-2 sm:col-span-1 lg:col-span-2 card-purple-glass rounded-xl p-3">
              <div className="text-[10px] text-purple-200/75">Most Common Simulated Failure Reason</div>
              <div
                className="text-xs font-bold font-mono text-rose-200 mt-1 truncate"
                title={summary.mostCommonFailureReason}
              >
                {summary.mostCommonFailureReason}
              </div>
              <div className="text-[10px] text-purple-200/70 mt-0.5">
                Across evaluated fictional rule sets
              </div>
            </div>
          </div>

          {/* Survival & Duration Breakdown */}
          <div className="card-purple-glass rounded-xl p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-white flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-purple-300" />
                Survival &amp; Rule Outcome Distribution
              </span>
              <div className="flex flex-wrap items-center gap-3 text-[10px] font-mono">
                <span className="text-emerald-300">Passed: {summary.simulatedPasses}</span>
                <span className="text-purple-200">
                  Compliant Until Ended: {summary.compliantEndedCount}
                </span>
                <span className="text-rose-300">Failed: {summary.simulatedFailures}</span>
                <span className="text-amber-300">Incomplete: {summary.incompleteEvaluations}</span>
              </div>
            </div>
            <div className="w-full h-2.5 rounded-full bg-black/35 overflow-hidden flex border border-purple-300/20">
              {totalTested > 0 && (
                <>
                  <div
                    className="h-full bg-emerald-400"
                    style={{ width: `${(summary.simulatedPasses / totalTested) * 100}%` }}
                    title={`Passed: ${summary.simulatedPasses}`}
                  />
                  <div
                    className="h-full bg-purple-400"
                    style={{ width: `${(summary.compliantEndedCount / totalTested) * 100}%` }}
                    title={`Compliant Until Dataset Ended: ${summary.compliantEndedCount}`}
                  />
                  <div
                    className="h-full bg-rose-400"
                    style={{ width: `${(summary.simulatedFailures / totalTested) * 100}%` }}
                    title={`Failed: ${summary.simulatedFailures}`}
                  />
                  <div
                    className="h-full bg-amber-400"
                    style={{ width: `${(summary.incompleteEvaluations / totalTested) * 100}%` }}
                    title={`Incomplete: ${summary.incompleteEvaluations}`}
                  />
                </>
              )}
            </div>
          </div>

          {/* 4 Interactive Prop Evaluation Charts */}
          <PropEvaluationCharts
            selectedResult={inspectedResult}
            comparisonResults={filteredResults.length > 0 ? filteredResults : activeReport.results}
            onSelectProfileId={(pid) => setInspectedProfileId(pid)}
          />

          {/* Comparison Table Controls & Sortable Table */}
          <div className="card-purple-glass rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'passed', label: 'Passed' },
                    { id: 'compliant_ended', label: 'Compliant Ended' },
                    { id: 'failed', label: 'Failed' },
                    { id: 'incomplete', label: 'Incomplete' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusFilter(tab.id)}
                    className={`px-3 py-1 rounded-full font-semibold border cursor-pointer ${
                      statusFilter === tab.id
                        ? 'btn-neon-purple'
                        : 'card-purple-glass-inner text-purple-200 hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="flex items-center gap-1.5 card-purple-glass-inner rounded-lg px-2.5 py-1">
                  <Search className="w-3 h-3 text-purple-300" />
                  <input
                    type="search"
                    aria-label="Filter evaluation profiles"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search profiles or reasons..."
                    className="bg-transparent text-[11px] text-white placeholder:text-purple-200/50 focus:outline-none w-40"
                  />
                </div>

                <select
                  aria-label="Sort evaluation comparison table"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as PropComparisonSortKey)}
                  className="card-purple-glass-inner rounded-lg px-2 py-1 text-[11px] text-purple-100"
                >
                  <option value="ruleCompliance">Sort: Rule Compliance</option>
                  <option value="status">Sort: Completion Status</option>
                  <option value="duration">Sort: Compliant Duration</option>
                  <option value="maxDrawdown">Sort: Max Drawdown</option>
                  <option value="profitProgress">Sort: Profit Progress</option>
                  <option value="failureFrequency">Sort: Failure Frequency</option>
                </select>

                <button
                  type="button"
                  onClick={() => setSortDirection((d) => (d === 'desc' ? 'asc' : 'desc'))}
                  aria-label="Toggle sort direction"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg card-purple-glass-inner text-[11px] text-purple-100 cursor-pointer"
                >
                  <ArrowUpDown className="w-3 h-3 text-purple-300" />
                  <span>{sortDirection.toUpperCase()}</span>
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table
                data-testid="prop-eval-comparison-table"
                className="w-full text-left text-[11px] font-mono tabular-nums"
              >
                <thead>
                  <tr className="border-b border-purple-300/20 text-purple-200/80 bg-black/25">
                    <th className="py-2 px-1.5">Profile</th>
                    <th className="py-2 px-1.5">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('status')}
                        className="hover:text-purple-300 cursor-pointer"
                      >
                        Status
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('duration')}
                        className="hover:text-purple-300 cursor-pointer"
                      >
                        Duration
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('profitProgress')}
                        className="hover:text-purple-300 cursor-pointer"
                      >
                        Obj %
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right whitespace-nowrap">Daily DD</th>
                    <th className="py-2 px-1.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('maxDrawdown')}
                        className="hover:text-purple-300 cursor-pointer"
                      >
                        Overall DD
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('ruleCompliance')}
                        className="hover:text-purple-300 cursor-pointer"
                      >
                        Score
                      </button>
                    </th>
                    <th className="py-2 px-1.5">Outcome Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-purple-300/10">
                  {filteredResults.map((row) => {
                    const isSelected = inspectedResult?.profileId === row.profileId;
                    const badge = STATUS_BADGE_MAP[row.status];
                    const rowSafeAffiliateUrl = sanitizeSafeExternalHttpUrl(
                      row.profileSnapshot.affiliateUrl
                    );
                    return (
                      <tr
                        key={row.profileId}
                        onClick={() => setInspectedProfileId(row.profileId)}
                        className={`cursor-pointer transition-colors hover:bg-purple-500/15 ${
                          isSelected ? 'bg-purple-500/25' : ''
                        }`}
                      >
                        <td className="py-2 px-1.5 font-sans min-w-[140px] max-w-[205px]">
                          <div className="font-semibold text-white leading-snug">
                            {rowSafeAffiliateUrl ? (
                              <a
                                href={rowSafeAffiliateUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                data-testid={`prop-firm-name-link-${row.profileId}`}
                                title={`Open ${row.profileName}`}
                                className="inline-flex items-center gap-1 text-white hover:text-purple-300 underline decoration-purple-400/50 underline-offset-2 transition-colors"
                              >
                                <span>{row.profileName}</span>
                                <ExternalLink className="w-3 h-3 text-purple-300 shrink-0" />
                              </a>
                            ) : (
                              <span>{row.profileName}</span>
                            )}{' '}
                            <span className="text-[9px] font-mono text-purple-300">
                              v{row.profileVersion ?? row.profileSnapshot.version ?? 1}
                            </span>
                          </div>
                          <div className="text-[10px] font-mono text-purple-200/75">
                            ${row.profileSnapshot.initialBalance.toLocaleString()} ·{' '}
                            {formatDailyBasisLabel(row.profileSnapshot.dailyLossBasis)} ·{' '}
                            {row.profileSnapshot.overallLossBasis === 'trailing_high_water'
                              ? 'Trailing'
                              : 'Static'}
                          </div>
                        </td>
                        <td className="py-2 px-1.5">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[9px] font-bold border whitespace-nowrap ${badge.badgeClass}`}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2 px-1.5 text-right text-slate-100 whitespace-nowrap">
                          <div>{row.compliantCalendarDays.toFixed(1)}d</div>
                          <div className="text-[9px] text-purple-200/70">{row.activeTradingDays}d trd</div>
                        </td>
                        <td
                          className={`py-2 px-1.5 text-right font-bold whitespace-nowrap ${
                            row.profitObjectiveProgressPct >= 100
                              ? 'text-emerald-300'
                              : row.profitObjectiveProgressPct >= 0
                                ? 'text-purple-200'
                                : 'text-rose-300'
                          }`}
                        >
                          {row.profitObjectiveProgressPct.toFixed(1)}%
                        </td>
                        <td className="py-2 px-1.5 text-right text-amber-300 whitespace-nowrap">
                          <div>-{row.maxDailyDrawdownPct.toFixed(2)}%</div>
                          <div className="text-[9px] text-purple-200/70">/ {row.profileSnapshot.dailyLossLimitPct}%</div>
                        </td>
                        <td className="py-2 px-1.5 text-right text-rose-300 whitespace-nowrap">
                          <div>-{row.maxOverallDrawdownPct.toFixed(2)}%</div>
                          <div className="text-[9px] text-purple-200/70">/ {row.profileSnapshot.maxOverallLossPct}%</div>
                        </td>
                        <td className="py-2 px-1.5 text-right font-bold text-white whitespace-nowrap">
                          {row.ruleCompliancePct.toFixed(1)}%
                        </td>
                        <td className="py-2 px-1.5 font-sans text-[10px] text-purple-100/85 min-w-[140px] max-w-[195px]">
                          <div
                            className="leading-snug line-clamp-2"
                            title={row.failureReason || 'All rules met'}
                          >
                            {row.failureReason ||
                              (row.status === 'passed'
                                ? `Passed at ${row.passedTimestampIso?.slice(0, 16).replace('T', ' ')}`
                                : 'Compliant')}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredResults.length === 0 && (
                    <tr>
                      <td colSpan={8} className="py-5 text-center text-purple-200/70 font-sans">
                        No evaluation profiles match the selected status or search filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Selected Profile Detail & Chronological Event Log */}
          {inspectedResult && (() => {
            const inspectedSafeAffiliateUrl = sanitizeSafeExternalHttpUrl(
              inspectedResult.profileSnapshot.affiliateUrl
            );
            return (
            <div
              data-testid="prop-eval-detail-panel"
              className="card-purple-glass rounded-xl p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-purple-300/20 pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-white">
                      Profile Audit:{' '}
                      {inspectedSafeAffiliateUrl ? (
                        <a
                          href={inspectedSafeAffiliateUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-testid="prop-eval-audit-name-link"
                          title={`Open ${inspectedResult.profileName}`}
                          className="inline-flex items-center gap-1 text-white hover:text-purple-300 underline decoration-purple-400/50 underline-offset-2 transition-colors"
                        >
                          <span>{inspectedResult.profileName}</span>
                          <ExternalLink className="w-3 h-3 text-purple-300 shrink-0" />
                        </a>
                      ) : (
                        inspectedResult.profileName
                      )}{' '}
                      (v{inspectedResult.profileVersion ?? 1})
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[9px] font-bold border ${
                        STATUS_BADGE_MAP[inspectedResult.status].badgeClass
                      }`}
                    >
                      {STATUS_BADGE_MAP[inspectedResult.status].label}
                    </span>
                    <span className="font-mono text-[10px] text-purple-200/75">
                      Hash: {inspectedResult.simulationHash}
                    </span>
                  </div>
                  <div className="text-[11px] text-purple-100/85">
                    {inspectedResult.failureReason ||
                      `Completed simulated profit objective (+${inspectedResult.profileSnapshot.profitObjectivePct}%) on ${inspectedResult.passedTimestampIso}.`}
                  </div>
                </div>

                <div className="w-full sm:w-auto flex flex-wrap items-center gap-2">
                  {inspectedSafeAffiliateUrl && (
                    <a
                      href={inspectedSafeAffiliateUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="prop-eval-affiliate-cta-btn"
                      className="btn-neon-purple inline-flex max-w-full items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-full text-[11px] font-semibold text-center leading-tight transition-opacity hover:opacity-95"
                    >
                      <span className="truncate">Start {inspectedResult.profileName} Challenge</span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    </a>
                  )}
                  <div className="grid w-full sm:w-auto grid-cols-2 sm:inline-flex items-center gap-1 p-0.5 card-purple-glass-inner rounded-full text-[11px]">
                    <button
                      type="button"
                      onClick={() => setDetailTab('events')}
                      className={`px-3 py-1 rounded-full font-semibold cursor-pointer text-center transition-colors ${
                        detailTab === 'events'
                          ? 'bg-purple-500/45 border border-purple-300/50 text-white shadow-sm'
                          : 'text-purple-200 hover:text-white'
                      }`}
                    >
                      Chronological Events ({inspectedResult.events.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailTab('daily')}
                      className={`px-3 py-1 rounded-full font-semibold cursor-pointer text-center transition-colors ${
                        detailTab === 'daily'
                          ? 'bg-purple-500/45 border border-purple-300/50 text-white shadow-sm'
                          : 'text-purple-200 hover:text-white'
                      }`}
                    >
                      Daily Ledger ({inspectedResult.dailySnapshots.length})
                    </button>
                  </div>
                </div>
              </div>

              {/* Rule Checklist */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2 text-[11px]">
                {[
                  {
                    label: 'Daily DD Limit',
                    ok: inspectedResult.failureCategory !== 'daily_drawdown',
                    detail: `-${inspectedResult.maxDailyDrawdownPct.toFixed(2)}% / ${inspectedResult.profileSnapshot.dailyLossLimitPct}%`,
                  },
                  {
                    label: 'Overall DD Limit',
                    ok: inspectedResult.failureCategory !== 'overall_drawdown',
                    detail: `-${inspectedResult.maxOverallDrawdownPct.toFixed(2)}% / ${inspectedResult.profileSnapshot.maxOverallLossPct}%`,
                  },
                  {
                    label: 'Profit Objective',
                    ok: inspectedResult.profitObjectiveReached,
                    detail: `${inspectedResult.profitObjectiveProgressPct.toFixed(1)}% of +${inspectedResult.profileSnapshot.profitObjectivePct}%`,
                  },
                  {
                    label: 'Min Trading Days & Trades',
                    ok: inspectedResult.minTradingDaysMet && inspectedResult.minTradesMet,
                    detail: `${inspectedResult.activeTradingDays} / ${inspectedResult.profileSnapshot.minTradingDays}d · ${inspectedResult.tradesEvaluated} / ${inspectedResult.profileSnapshot.minTrades} trd`,
                  },
                  {
                    label: 'Consistency Cap',
                    ok: inspectedResult.consistencyCompliant,
                    detail:
                      inspectedResult.profileSnapshot.maxSingleDayProfitSharePct === null
                        ? 'Disabled'
                        : `${inspectedResult.consistencyMaxDaySharePct?.toFixed(1) ?? '--'}% / ≤${inspectedResult.profileSnapshot.maxSingleDayProfitSharePct}%`,
                  },
                  {
                    label: 'Recovery Guard',
                    ok: inspectedResult.recoveryRuleMet,
                    detail: inspectedResult.recoveryRuleTriggered
                      ? inspectedResult.recoveryRuleMet
                        ? 'Recovered'
                        : 'Pending'
                      : 'Not Triggered',
                  },
                ].map((chk) => (
                  <div
                    key={chk.label}
                    className="card-purple-glass-inner rounded-lg p-2.5 flex items-start gap-2"
                  >
                    {chk.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <div className="text-[10px] text-purple-200/75">{chk.label}</div>
                      <div className="font-mono font-semibold text-white text-[11px] leading-snug">
                        {chk.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {detailTab === 'events' ? (
                <div className="max-h-64 overflow-y-auto overflow-x-auto">
                  <table className="w-full text-left text-[11px] font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-purple-300/20 text-purple-200/80 bg-black/25">
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Timestamp UTC</th>
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Day Key</th>
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Event</th>
                        <th className="py-1.5 px-1.5 text-right whitespace-nowrap">Balance</th>
                        <th className="py-1.5 px-1.5 text-right whitespace-nowrap">Equity</th>
                        <th className="py-1.5 px-1.5">Detail</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-purple-300/10">
                      {inspectedResult.events.map((ev) => (
                        <tr key={ev.id} className="hover:bg-purple-500/10">
                          <td className="py-1.5 px-1.5 text-purple-100 whitespace-nowrap">
                            {ev.timestampIso ? ev.timestampIso.slice(0, 16).replace('T', ' ') : '--'}
                          </td>
                          <td className="py-1.5 px-1.5 text-purple-300 whitespace-nowrap">
                            {ev.tradingDayKey}
                          </td>
                          <td
                            className={`py-1.5 px-1.5 font-sans font-semibold whitespace-nowrap ${
                              ev.severity === 'fail'
                                ? 'text-rose-300'
                                : ev.severity === 'pass'
                                  ? 'text-emerald-300'
                                  : ev.severity === 'warn'
                                    ? 'text-amber-300'
                                    : 'text-purple-100'
                            }`}
                          >
                            {formatEventTypeLabel(ev.type)}
                          </td>
                          <td className="py-1.5 px-1.5 text-right text-white whitespace-nowrap">
                            ${ev.balance.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-1.5 px-1.5 text-right text-white whitespace-nowrap">
                            ${ev.equity.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-1.5 px-1.5 font-sans text-purple-100/85 leading-snug">
                            {ev.message}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="max-h-60 overflow-y-auto overflow-x-auto">
                  <table className="w-full text-left text-[11px] font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-purple-300/20 text-purple-200/80 bg-black/25">
                        <th className="py-1.5 px-2">Day #</th>
                        <th className="py-1.5 px-2">Trading Day</th>
                        <th className="py-1.5 px-2 text-right">Start Bal</th>
                        <th className="py-1.5 px-2 text-right">Daily Floor</th>
                        <th className="py-1.5 px-2 text-right">End Equity</th>
                        <th className="py-1.5 px-2 text-right">Day PnL</th>
                        <th className="py-1.5 px-2 text-right">Max Daily DD</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-purple-300/10">
                      {inspectedResult.dailySnapshots.map((snap) => (
                        <tr key={`${snap.dayNumber}_${snap.tradingDayKey}`}>
                          <td className="py-1.5 px-2 text-purple-200/75">{snap.dayNumber}</td>
                          <td className="py-1.5 px-2 text-purple-300">{snap.tradingDayKey}</td>
                          <td className="py-1.5 px-2 text-right text-white">
                            ${snap.startBalance.toLocaleString()}
                          </td>
                          <td className="py-1.5 px-2 text-right text-amber-300">
                            ${snap.dailyFloor.toLocaleString()}
                          </td>
                          <td className="py-1.5 px-2 text-right text-white">
                            ${snap.endEquity.toLocaleString()}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-bold ${
                              snap.dayPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'
                            }`}
                          >
                            {snap.dayPnl >= 0 ? '+' : '-'}${Math.abs(snap.dayPnl).toFixed(2)}
                          </td>
                          <td className="py-1.5 px-2 text-right text-rose-300">
                            -{snap.maxDailyDrawdownPct.toFixed(2)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            );
          })()}
        </>
      )}

      {/* Decoupled Modular Provider Architecture Disclosure */}
      <div className="rounded-xl border border-purple-200 bg-purple-50/70 px-3.5 py-2.5 flex items-start gap-2 text-[10px] text-slate-700">
        <Info className="w-3.5 h-3.5 text-purple-600 shrink-0 mt-0.5" />
        <span>
          Provider integration architecture is decoupled from rule simulation math ({activePartnerLinkCount} optional administrator partner{' '}
          {activePartnerLinkCount === 1 ? 'link' : 'links'} active). No real-firm pass-rate guarantees, endorsements, or rankings are implied.
        </span>
      </div>
    </div>
  );
};
