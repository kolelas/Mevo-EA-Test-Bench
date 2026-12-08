import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  History,
  Info,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  BacktestResult,
  OptimisationRun,
  PropEvaluationBatchReport,
  PropEvaluationDailyLossBasis,
  PropEvaluationOverallLossBasis,
  PropEvaluationProfile,
  PropEvaluationStatus,
} from '../../types/quant';
import {
  COMMON_PROP_TIMEZONES,
  DEFAULT_PROP_EVALUATION_PROFILES,
  PROP_SIMULATION_DISCLAIMER,
  createUnconfiguredAffiliateResolver,
  evaluateBacktestAgainstProfilesAsync,
  sortAndFilterPropEvaluationResults,
  validateBacktestForPropEvaluation,
  validatePropEvaluationProfile,
  type PropComparisonSortKey,
} from '../../engine/propFirmEvaluator';
import {
  clearPropEvaluationStore,
  createDefaultPropEvaluationStoreState,
  loadPropEvaluationStore,
  savePropEvaluationStore,
} from '../../utils/propEvaluationStore';
import { downloadTextFile } from '../../engine/reportExports';
import { PropEvaluationCharts } from './PropEvaluationCharts';

interface PropFirmEvaluationPanelProps {
  displayedResult: BacktestResult | null;
  displayedWindowLabel: string;
  selectedRun: OptimisationRun | null;
  persistenceUserKey: string;
  strategyId: string;
  strategyName: string;
}

const STATUS_BADGE_MAP: Record<
  PropEvaluationStatus,
  { label: string; badgeClass: string }
> = {
  passed: {
    label: 'PASSED',
    badgeClass: 'bg-emerald-500/20 border-emerald-400/45 text-emerald-200',
  },
  failed: {
    label: 'FAILED',
    badgeClass: 'bg-rose-500/20 border-rose-400/45 text-rose-200',
  },
  compliant_ended: {
    label: 'COMPLIANT ENDED',
    badgeClass: 'bg-cyan-500/20 border-cyan-400/45 text-cyan-200',
  },
  incomplete: {
    label: 'INCOMPLETE',
    badgeClass: 'bg-amber-500/20 border-amber-400/45 text-amber-200',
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
  strategyId,
  strategyName,
}) => {
  const [profiles, setProfiles] = useState<PropEvaluationProfile[]>(() =>
    DEFAULT_PROP_EVALUATION_PROFILES.map((p) => ({ ...p }))
  );
  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>(() =>
    DEFAULT_PROP_EVALUATION_PROFILES.map((p) => p.id)
  );
  const [savedReports, setSavedReports] = useState<PropEvaluationBatchReport[]>([]);
  const [activeReportId, setActiveReportId] = useState<string | null>(null);
  const [storeRecoveryNote, setStoreRecoveryNote] = useState<string | null>(null);
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);

  const [isEvaluating, setIsEvaluating] = useState(false);
  const [evalProgress, setEvalProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const evalAbortRef = useRef<AbortController | null>(null);

  // Table filter, search & sort state
  const [statusFilter, setStatusFilter] = useState<PropEvaluationStatus | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<PropComparisonSortKey>('ruleCompliance');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [inspectedProfileId, setInspectedProfileId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'events' | 'daily'>('events');

  // Profile editor state
  const [showProfileManager, setShowProfileManager] = useState(false);
  const [editingProfile, setEditingProfile] = useState<PropEvaluationProfile | null>(null);
  const [profileFormErrors, setProfileFormErrors] = useState<string[]>([]);

  const affiliateResolver = useMemo(() => createUnconfiguredAffiliateResolver(), []);
  const verifiedPartners = useMemo(
    () => affiliateResolver.listVerifiedPartners(),
    [affiliateResolver]
  );

  // Hydrate independent local store on strategy/user change
  useEffect(() => {
    evalAbortRef.current?.abort();
    const key = `${persistenceUserKey}::${strategyId}`;
    const loaded = loadPropEvaluationStore(persistenceUserKey, strategyId);
    setProfiles(loaded.state.profiles);
    setSelectedProfileIds(loaded.state.selectedProfileIds);
    setSavedReports(loaded.state.savedReports);
    setActiveReportId(loaded.state.activeReportId);
    if (loaded.status === 'corrupt' || loaded.status === 'incompatible_version') {
      setStoreRecoveryNote(loaded.reason);
    } else {
      setStoreRecoveryNote(null);
    }
    setHydratedKey(key);
  }, [persistenceUserKey, strategyId]);

  // Persist independent store updates
  useEffect(() => {
    const key = `${persistenceUserKey}::${strategyId}`;
    if (hydratedKey !== key || storeRecoveryNote) return;
    savePropEvaluationStore(persistenceUserKey, strategyId, {
      profiles,
      selectedProfileIds,
      savedReports,
      activeReportId,
    });
  }, [
    hydratedKey,
    persistenceUserKey,
    strategyId,
    profiles,
    selectedProfileIds,
    savedReports,
    activeReportId,
    storeRecoveryNote,
  ]);

  const activeReport: PropEvaluationBatchReport | null = useMemo(() => {
    if (savedReports.length === 0) return null;
    return savedReports.find((r) => r.id === activeReportId) || savedReports[0];
  }, [savedReports, activeReportId]);

  const dataCheck = useMemo(
    () => validateBacktestForPropEvaluation(displayedResult),
    [displayedResult]
  );

  const selectedProfiles = useMemo(
    () => profiles.filter((p) => selectedProfileIds.includes(p.id)),
    [profiles, selectedProfileIds]
  );

  const runPropEvaluation = async (profilesOverride?: PropEvaluationProfile[]) => {
    if (isEvaluating) return;
    const targets = profilesOverride ?? (selectedProfiles.length > 0 ? selectedProfiles : profiles);
    if (targets.length === 0) return;

    evalAbortRef.current?.abort();
    const controller = new AbortController();
    evalAbortRef.current = controller;
    setIsEvaluating(true);
    setEvalProgress({ done: 0, total: targets.length });

    try {
      const report = await evaluateBacktestAgainstProfilesAsync(displayedResult, targets, {
        sourceRunId: selectedRun?.id ?? null,
        sourcePassNumber: selectedRun?.passNumber ?? null,
        signal: controller.signal,
        onProgress: (done, total) => setEvalProgress({ done, total }),
      });

      setSavedReports((prev) => {
        const deduped = prev.filter((r) => r.id !== report.id);
        return [report, ...deduped].slice(0, 15);
      });
      setActiveReportId(report.id);
      if (report.results[0]) {
        setInspectedProfileId(report.results[0].profileId);
      }
      setStoreRecoveryNote(null);
    } finally {
      evalAbortRef.current = null;
      setIsEvaluating(false);
    }
  };

  // Auto-evaluate current completed backtest if valid & no report yet exists for current strategy
  const autoEvaluatedFingerprintRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${persistenceUserKey}::${strategyId}`;
    if (hydratedKey !== key || isEvaluating || !displayedResult || !dataCheck.valid) return;
    if (activeReport && activeReport.strategyId === strategyId) {
      autoEvaluatedFingerprintRef.current = displayedResult.id;
      return;
    }
    if (autoEvaluatedFingerprintRef.current === displayedResult.id) return;
    autoEvaluatedFingerprintRef.current = displayedResult.id;
    void runPropEvaluation();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydratedKey, displayedResult?.id, dataCheck.valid, activeReport?.id, strategyId]);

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

  const openNewProfileForm = () => {
    setProfileFormErrors([]);
    setEditingProfile({
      id: `sim_custom_${Date.now().toString(36)}`,
      name: `Sim Custom Profile ${profiles.length + 1}`,
      description: 'User-configured fictional evaluation rule profile.',
      isFictional: true,
      initialBalance: 100_000,
      maxCalendarDays: 30,
      maxTradingDays: null,
      dailyLossLimitPct: 5,
      dailyLossBasis: 'balance',
      maxOverallLossPct: 10,
      overallLossBasis: 'initial_balance',
      profitObjectivePct: 8,
      minTradingDays: 4,
      minTrades: 1,
      maxSingleDayProfitSharePct: null,
      recoveryRequiredAfterWarningPct: null,
      resetTimezone: 'UTC',
      resetHourLocal: 0,
      sourceTag: 'custom',
    });
    setShowProfileManager(true);
  };

  const handleSaveProfile = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProfile) return;
    const validation = validatePropEvaluationProfile(editingProfile);
    if (!validation.valid) {
      setProfileFormErrors(validation.errors);
      return;
    }
    setProfileFormErrors([]);
    setProfiles((prev) => {
      const exists = prev.some((p) => p.id === editingProfile.id);
      if (exists) {
        return prev.map((p) => (p.id === editingProfile.id ? editingProfile : p));
      }
      return [...prev, editingProfile];
    });
    setSelectedProfileIds((prev) =>
      prev.includes(editingProfile.id) ? prev : [...prev, editingProfile.id]
    );
    setEditingProfile(null);
  };

  const handleDeleteProfile = (id: string) => {
    if (profiles.length <= 1) return;
    setProfiles((prev) => prev.filter((p) => p.id !== id));
    setSelectedProfileIds((prev) => prev.filter((pid) => pid !== id));
  };

  const handleResetDefaults = () => {
    clearPropEvaluationStore(persistenceUserKey, strategyId);
    const def = createDefaultPropEvaluationStoreState();
    setProfiles(def.profiles);
    setSelectedProfileIds(def.selectedProfileIds);
    setSavedReports([]);
    setActiveReportId(null);
    setEditingProfile(null);
    setProfileFormErrors([]);
    setStoreRecoveryNote(null);
  };

  const summary = activeReport?.summary;
  const totalTested = summary?.totalProfilesTested ?? 0;

  return (
    <div data-testid="prop-firm-evaluation-panel" className="space-y-4">
      {/* Simulation Disclaimer & Data Provenance Banner */}
      <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3 space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <ShieldCheck className="w-4 h-4 text-cyan-400 shrink-0" />
              <span className="font-bold text-white">
                Prop Firm Evaluation Simulator (Configurable Fictional Profiles)
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${
                  (activeReport?.isSyntheticData ?? displayedResult?.isSyntheticData ?? true)
                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-200'
                    : 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200'
                }`}
              >
                {(activeReport?.isSyntheticData ?? displayedResult?.isSyntheticData ?? true)
                  ? 'SYNTHETIC DATASET'
                  : 'IMPORTED / HISTORICAL DATASET'}
              </span>
              {selectedRun && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-cyan-400/15 border border-cyan-400/35 text-cyan-200">
                  Source: Pass #{selectedRun.passNumber} · {displayedWindowLabel}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-300 leading-relaxed">
              {PROP_SIMULATION_DISCLAIMER}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => setShowProfileManager((s) => !s)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/25 text-cyan-200 font-semibold cursor-pointer"
            >
              <Edit3 className="w-3.5 h-3.5" />
              <span>Profiles ({selectedProfiles.length}/{profiles.length})</span>
            </button>
            <button
              type="button"
              onClick={openNewProfileForm}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Profile</span>
            </button>
            {isEvaluating ? (
              <button
                type="button"
                onClick={() => evalAbortRef.current?.abort()}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-full bg-rose-500/80 hover:bg-rose-500 text-white font-semibold cursor-pointer"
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
                disabled={selectedProfiles.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] font-semibold cursor-pointer disabled:opacity-45"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Run Evaluation</span>
              </button>
            )}
          </div>
        </div>

        {/* Saved History Switcher & Provenance Line */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-cyan-400/15 text-[10px] font-mono text-slate-400">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              Strategy: <strong className="text-slate-200">{activeReport?.strategyName || strategyName}</strong>
            </span>
            <span>·</span>
            <span>
              Feed:{' '}
              <strong className="text-slate-200">
                {activeReport?.datasetProvider || displayedResult?.dataQuality?.provider || 'No backtest loaded'}
              </strong>
            </span>
            {activeReport && (
              <>
                <span>·</span>
                <span>Hash: {activeReport.batchHash}</span>
                {activeReport.interrupted && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/40">
                    INTERRUPTED ({activeReport.results.length} completed)
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {savedReports.length > 0 && (
              <label className="inline-flex items-center gap-1.5">
                <History className="w-3 h-3 text-cyan-400" />
                <span className="sr-only">Saved Prop Evaluation Reports</span>
                <select
                  aria-label="Saved prop evaluation reports"
                  value={activeReport?.id || ''}
                  onChange={(e) => {
                    const found = savedReports.find((r) => r.id === e.target.value);
                    if (found) {
                      setActiveReportId(found.id);
                      setInspectedProfileId(found.results[0]?.profileId ?? null);
                    }
                  }}
                  className="bg-[#061322] border border-cyan-400/25 rounded-lg px-2 py-1 text-[10px] text-cyan-200 max-w-[260px]"
                >
                  {savedReports.map((rep) => (
                    <option key={rep.id} value={rep.id}>
                      {rep.symbol} {rep.timeframe} · {rep.summary.simulatedPasses}/
                      {rep.summary.totalProfilesTested} pass ·{' '}
                      {rep.evaluatedAtUtc.slice(0, 16).replace('T', ' ')}
                    </option>
                  ))}
                </select>
              </label>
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
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-cyan-400/20 text-cyan-200 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>Export JSON</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {storeRecoveryNote && (
        <div
          role="alert"
          className="bg-amber-950/50 border border-amber-400/40 rounded-xl p-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2"
        >
          <span>{storeRecoveryNote}</span>
          <button
            type="button"
            onClick={handleResetDefaults}
            className="px-2.5 py-1 rounded bg-amber-400 text-[#051220] font-semibold cursor-pointer"
          >
            Reset Evaluation Store
          </button>
        </div>
      )}

      {!displayedResult && !activeReport && (
        <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-6 text-center space-y-2">
          <div className="text-sm font-semibold text-white">
            No Completed Optimizer Backtest Selected
          </div>
          <p className="text-xs text-slate-400 max-w-lg mx-auto">
            Run a Manual Config test or select a pass from the Strategies table above to evaluate its chronological equity curve and trades against configurable fictional evaluation profiles.
          </p>
        </div>
      )}

      {displayedResult && !dataCheck.valid && (
        <div
          role="alert"
          data-testid="prop-eval-incomplete-warning"
          className="bg-amber-950/45 border border-amber-400/40 rounded-xl p-3 text-xs text-amber-200 flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">Incomplete Backtest / Dataset Detected</div>
            <div className="text-[11px] text-amber-200/90 mt-0.5">{dataCheck.errors.join(' ')}</div>
          </div>
        </div>
      )}

      {/* Fictional Profile Selector & Editor Drawer */}
      {showProfileManager && (
        <div
          data-testid="prop-profile-manager"
          className="bg-[#091829] border border-cyan-400/30 rounded-xl p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cyan-400/15 pb-2.5">
            <div>
              <h3 className="text-xs font-bold text-white uppercase tracking-wider">
                Configurable Fictional Evaluation Profiles
              </h3>
              <p className="text-[11px] text-slate-400">
                Select, edit, clone, or create fictional rule sets. All evaluation checks are software simulations.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSelectedProfileIds(profiles.map((p) => p.id))}
                className="px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-slate-200 hover:text-white cursor-pointer"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={handleResetDefaults}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/5 border border-white/10 text-slate-300 hover:text-white cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset Defaults</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {profiles.map((p) => {
              const checked = selectedProfileIds.includes(p.id);
              return (
                <div
                  key={p.id}
                  className={`p-2.5 rounded-xl border text-xs flex items-start justify-between gap-2 ${
                    checked
                      ? 'bg-[#061322] border-cyan-400/40'
                      : 'bg-[#061322]/50 border-white/10 opacity-75'
                  }`}
                >
                  <label className="flex items-start gap-2 cursor-pointer min-w-0 flex-1">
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
                      className="mt-0.5 accent-cyan-400"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-semibold text-white truncate">{p.name}</div>
                      <div className="font-mono text-[10px] text-slate-300">
                        ${p.initialBalance.toLocaleString()} · Obj +{p.profitObjectivePct}% · Daily{' '}
                        {p.dailyLossLimitPct}% ({p.dailyLossBasis}) · Overall {p.maxOverallLossPct}% (
                        {p.overallLossBasis === 'trailing_high_water' ? 'Trailing HWM' : 'Static'})
                      </div>
                      <div className="font-mono text-[10px] text-slate-400">
                        Min {p.minTradingDays}d / {p.minTrades} trd · Reset {p.resetTimezone}{' '}
                        {String(p.resetHourLocal).padStart(2, '0')}:00
                        {p.maxCalendarDays !== null ? ` · Max ${p.maxCalendarDays}d` : ''}
                        {p.maxSingleDayProfitSharePct !== null
                          ? ` · Consistency ≤${p.maxSingleDayProfitSharePct}%`
                          : ''}
                      </div>
                    </div>
                  </label>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={`Edit ${p.name}`}
                      onClick={() => {
                        setProfileFormErrors([]);
                        setEditingProfile({ ...p });
                      }}
                      className="p-1.5 rounded bg-white/5 hover:bg-white/15 text-cyan-200 cursor-pointer"
                      title="Edit profile rules"
                    >
                      <Edit3 className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Clone ${p.name}`}
                      onClick={() => {
                        setProfileFormErrors([]);
                        setEditingProfile({
                          ...p,
                          id: `sim_clone_${Date.now().toString(36)}`,
                          name: `${p.name} (Copy)`,
                          sourceTag: 'custom',
                        });
                      }}
                      className="p-1.5 rounded bg-white/5 hover:bg-white/15 text-slate-200 cursor-pointer"
                      title="Clone profile"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                    {profiles.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Delete ${p.name}`}
                        onClick={() => handleDeleteProfile(p.id)}
                        className="p-1.5 rounded bg-white/5 hover:bg-rose-500/25 text-rose-300 cursor-pointer"
                        title="Delete profile"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Profile Form Editor */}
          {editingProfile && (
            <form
              onSubmit={handleSaveProfile}
              data-testid="prop-profile-editor-form"
              className="bg-[#061322] border border-cyan-400/35 rounded-xl p-3.5 space-y-3 text-xs"
            >
              <div className="flex items-center justify-between">
                <span className="font-bold text-cyan-200">
                  Edit Fictional Rule Profile: {editingProfile.name}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setEditingProfile(null);
                    setProfileFormErrors([]);
                  }}
                  className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
              </div>

              {profileFormErrors.length > 0 && (
                <div
                  role="alert"
                  data-testid="prop-profile-form-errors"
                  className="rounded-lg bg-rose-950/60 border border-rose-500/45 p-2.5 text-[11px] text-rose-200 space-y-0.5"
                >
                  {profileFormErrors.map((err, i) => (
                    <div key={i}>• {err}</div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <div className="sm:col-span-2">
                  <label htmlFor="pf-name" className="block text-[10px] text-slate-400 mb-0.5">
                    Fictional Profile Name
                  </label>
                  <input
                    id="pf-name"
                    type="text"
                    value={editingProfile.name}
                    onChange={(e) =>
                      setEditingProfile({ ...editingProfile, name: e.target.value })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-bal" className="block text-[10px] text-slate-400 mb-0.5">
                    Account Balance ($)
                  </label>
                  <input
                    id="pf-bal"
                    type="number"
                    value={editingProfile.initialBalance}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        initialBalance: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-target" className="block text-[10px] text-slate-400 mb-0.5">
                    Profit Objective (%)
                  </label>
                  <input
                    id="pf-target"
                    type="number"
                    step="0.5"
                    value={editingProfile.profitObjectivePct}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        profitObjectivePct: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>

                <div>
                  <label htmlFor="pf-daily-dd" className="block text-[10px] text-slate-400 mb-0.5">
                    Daily Loss Limit (%)
                  </label>
                  <input
                    id="pf-daily-dd"
                    type="number"
                    step="0.5"
                    value={editingProfile.dailyLossLimitPct}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        dailyLossLimitPct: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-daily-basis" className="block text-[10px] text-slate-400 mb-0.5">
                    Daily Limit Basis
                  </label>
                  <select
                    id="pf-daily-basis"
                    value={editingProfile.dailyLossBasis}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        dailyLossBasis: e.target.value as PropEvaluationDailyLossBasis,
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2 py-1.5 text-white text-xs"
                  >
                    <option value="balance">Start-of-Day Balance</option>
                    <option value="equity">Start-of-Day Equity</option>
                    <option value="max_balance_equity">Max(Balance, Equity)</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pf-overall-dd" className="block text-[10px] text-slate-400 mb-0.5">
                    Overall Loss Limit (%)
                  </label>
                  <input
                    id="pf-overall-dd"
                    type="number"
                    step="0.5"
                    value={editingProfile.maxOverallLossPct}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        maxOverallLossPct: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-overall-basis" className="block text-[10px] text-slate-400 mb-0.5">
                    Overall DD Basis
                  </label>
                  <select
                    id="pf-overall-basis"
                    value={editingProfile.overallLossBasis}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        overallLossBasis: e.target.value as PropEvaluationOverallLossBasis,
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2 py-1.5 text-white text-xs"
                  >
                    <option value="initial_balance">Static Initial Balance</option>
                    <option value="trailing_high_water">Trailing High-Water Mark</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pf-min-days" className="block text-[10px] text-slate-400 mb-0.5">
                    Min Trading Days
                  </label>
                  <input
                    id="pf-min-days"
                    type="number"
                    step="1"
                    value={editingProfile.minTradingDays}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        minTradingDays: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-max-cal" className="block text-[10px] text-slate-400 mb-0.5">
                    Max Calendar Days (Blank = Unlim.)
                  </label>
                  <input
                    id="pf-max-cal"
                    type="number"
                    value={editingProfile.maxCalendarDays ?? ''}
                    placeholder="Unlimited"
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        maxCalendarDays: e.target.value === '' ? null : Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-consistency" className="block text-[10px] text-slate-400 mb-0.5">
                    Consistency Max Day % (Optional)
                  </label>
                  <input
                    id="pf-consistency"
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
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-recovery" className="block text-[10px] text-slate-400 mb-0.5">
                    Recovery Warn DD % (Optional)
                  </label>
                  <input
                    id="pf-recovery"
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
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>

                <div>
                  <label htmlFor="pf-tz" className="block text-[10px] text-slate-400 mb-0.5">
                    Reset Timezone
                  </label>
                  <select
                    id="pf-tz"
                    value={editingProfile.resetTimezone}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        resetTimezone: e.target.value,
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2 py-1.5 text-white text-xs"
                  >
                    {COMMON_PROP_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="pf-reset-hr" className="block text-[10px] text-slate-400 mb-0.5">
                    Daily Reset Hour (0–23 Local)
                  </label>
                  <input
                    id="pf-reset-hr"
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
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="pf-min-trd" className="block text-[10px] text-slate-400 mb-0.5">
                    Min Trades Required
                  </label>
                  <input
                    id="pf-min-trd"
                    type="number"
                    min={0}
                    value={editingProfile.minTrades}
                    onChange={(e) =>
                      setEditingProfile({
                        ...editingProfile,
                        minTrades: Number(e.target.value),
                      })
                    }
                    className="w-full bg-[#091829] border border-cyan-400/25 rounded-lg px-2.5 py-1.5 text-white font-mono text-xs"
                  />
                </div>
                <div className="flex items-end">
                  <button
                    type="submit"
                    className="w-full py-1.5 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-[#051220] font-semibold cursor-pointer"
                  >
                    Save Fictional Profile
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Main Evaluation Dashboard */}
      {activeReport && summary && (
        <>
          {/* 9 Summary KPI Cards */}
          <div
            data-testid="prop-eval-kpi-grid"
            className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-xs"
          >
            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Profiles Tested</div>
              <div className="text-base font-bold font-mono tabular-nums text-white mt-0.5">
                {summary.totalProfilesTested}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Fictional rule profiles</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Simulated Passes</div>
              <div className="text-base font-bold font-mono tabular-nums text-emerald-300 mt-0.5">
                {summary.simulatedPasses}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                Compliant ended: {summary.compliantEndedCount}
              </div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Simulated Failures</div>
              <div className="text-base font-bold font-mono tabular-nums text-rose-400 mt-0.5">
                {summary.simulatedFailures}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Rule breach events</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Incomplete Evaluations</div>
              <div className="text-base font-bold font-mono tabular-nums text-amber-300 mt-0.5">
                {summary.incompleteEvaluations}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Invalid config or dataset</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Simulated Pass %</div>
              <div className="text-base font-bold font-mono tabular-nums text-cyan-300 mt-0.5">
                {summary.simulatedPassRatePct.toFixed(1)}%
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Historical simulation only</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Avg Compliant Duration</div>
              <div className="text-base font-bold font-mono tabular-nums text-white mt-0.5">
                {summary.averageDurationDays.toFixed(1)}d
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Mean across valid runs</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Longest Compliant Duration</div>
              <div className="text-base font-bold font-mono tabular-nums text-cyan-200 mt-0.5">
                {summary.longestCompliantDurationDays.toFixed(1)}d
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Max pre-breach survival</div>
            </div>

            <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Avg Max Drawdown</div>
              <div className="text-base font-bold font-mono tabular-nums text-rose-300 mt-0.5">
                -{summary.averageMaxDrawdownPct.toFixed(2)}%
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Overall drawdown peak</div>
            </div>

            <div className="col-span-2 sm:col-span-1 lg:col-span-2 bg-[#091829] border border-cyan-400/20 rounded-xl p-3">
              <div className="text-[10px] text-slate-400">Most Common Simulated Failure Reason</div>
              <div
                className="text-xs font-bold font-mono text-rose-200 mt-1 truncate"
                title={summary.mostCommonFailureReason}
              >
                {summary.mostCommonFailureReason}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                Across evaluated fictional rule sets
              </div>
            </div>
          </div>

          {/* Survival & Duration Breakdown */}
          <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-white flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-cyan-400" />
                Survival &amp; Rule Outcome Distribution
              </span>
              <div className="flex flex-wrap items-center gap-3 text-[10px] font-mono">
                <span className="text-emerald-300">Passed: {summary.simulatedPasses}</span>
                <span className="text-cyan-300">
                  Compliant Until Ended: {summary.compliantEndedCount}
                </span>
                <span className="text-rose-300">Failed: {summary.simulatedFailures}</span>
                <span className="text-amber-300">Incomplete: {summary.incompleteEvaluations}</span>
              </div>
            </div>
            <div className="w-full h-2.5 rounded-full bg-[#061322] overflow-hidden flex border border-white/10">
              {totalTested > 0 && (
                <>
                  <div
                    className="h-full bg-emerald-400"
                    style={{ width: `${(summary.simulatedPasses / totalTested) * 100}%` }}
                    title={`Passed: ${summary.simulatedPasses}`}
                  />
                  <div
                    className="h-full bg-cyan-400"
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
          <div className="bg-[#091829] border border-cyan-400/20 rounded-xl p-3.5 space-y-3">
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
                    className={`px-2.5 py-1 rounded-full font-semibold border cursor-pointer ${
                      statusFilter === tab.id
                        ? 'bg-cyan-400 text-[#051220] border-cyan-300'
                        : 'bg-[#061322] text-slate-300 border-white/10 hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <div className="flex items-center gap-1.5 bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1">
                  <Search className="w-3 h-3 text-slate-400" />
                  <input
                    type="search"
                    aria-label="Filter evaluation profiles"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search profiles or reasons..."
                    className="bg-transparent text-[11px] text-white placeholder:text-slate-500 focus:outline-none w-40"
                  />
                </div>

                <select
                  aria-label="Sort evaluation comparison table"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as PropComparisonSortKey)}
                  className="bg-[#061322] border border-cyan-400/20 rounded-lg px-2 py-1 text-[11px] text-cyan-200"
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
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#061322] border border-cyan-400/20 text-[11px] text-slate-200 cursor-pointer"
                >
                  <ArrowUpDown className="w-3 h-3 text-cyan-400" />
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
                  <tr className="border-b border-cyan-400/15 text-slate-400 bg-[#061322]">
                    <th className="py-2 px-1.5">Profile</th>
                    <th className="py-2 px-1.5">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('status')}
                        className="hover:text-cyan-300 cursor-pointer"
                      >
                        Status
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('duration')}
                        className="hover:text-cyan-300 cursor-pointer"
                      >
                        Duration
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('profitProgress')}
                        className="hover:text-cyan-300 cursor-pointer"
                      >
                        Obj %
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right whitespace-nowrap">Daily DD</th>
                    <th className="py-2 px-1.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('maxDrawdown')}
                        className="hover:text-cyan-300 cursor-pointer"
                      >
                        Overall DD
                      </button>
                    </th>
                    <th className="py-2 px-1.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSortColumn('ruleCompliance')}
                        className="hover:text-cyan-300 cursor-pointer"
                      >
                        Score
                      </button>
                    </th>
                    <th className="py-2 px-1.5">Outcome Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {filteredResults.map((row) => {
                    const isSelected = inspectedResult?.profileId === row.profileId;
                    const badge = STATUS_BADGE_MAP[row.status];
                    return (
                      <tr
                        key={row.profileId}
                        onClick={() => setInspectedProfileId(row.profileId)}
                        className={`cursor-pointer transition-colors hover:bg-cyan-400/10 ${
                          isSelected ? 'bg-cyan-400/15' : ''
                        }`}
                      >
                        <td className="py-2 px-1.5 font-sans min-w-[140px] max-w-[195px]">
                          <div className="font-semibold text-white leading-snug">{row.profileName}</div>
                          <div className="text-[10px] font-mono text-slate-400">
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
                        <td className="py-2 px-1.5 text-right text-slate-200 whitespace-nowrap">
                          <div>{row.compliantCalendarDays.toFixed(1)}d</div>
                          <div className="text-[9px] text-slate-400">{row.activeTradingDays}d trd</div>
                        </td>
                        <td
                          className={`py-2 px-1.5 text-right font-bold whitespace-nowrap ${
                            row.profitObjectiveProgressPct >= 100
                              ? 'text-emerald-300'
                              : row.profitObjectiveProgressPct >= 0
                                ? 'text-cyan-300'
                                : 'text-rose-400'
                          }`}
                        >
                          {row.profitObjectiveProgressPct.toFixed(1)}%
                        </td>
                        <td className="py-2 px-1.5 text-right text-amber-300 whitespace-nowrap">
                          <div>-{row.maxDailyDrawdownPct.toFixed(2)}%</div>
                          <div className="text-[9px] text-slate-400">/ {row.profileSnapshot.dailyLossLimitPct}%</div>
                        </td>
                        <td className="py-2 px-1.5 text-right text-rose-300 whitespace-nowrap">
                          <div>-{row.maxOverallDrawdownPct.toFixed(2)}%</div>
                          <div className="text-[9px] text-slate-400">/ {row.profileSnapshot.maxOverallLossPct}%</div>
                        </td>
                        <td className="py-2 px-1.5 text-right font-bold text-white whitespace-nowrap">
                          {row.ruleCompliancePct.toFixed(1)}%
                        </td>
                        <td className="py-2 px-1.5 font-sans text-[10px] text-slate-300 min-w-[140px] max-w-[190px]">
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
                      <td colSpan={8} className="py-5 text-center text-slate-400 font-sans">
                        No evaluation profiles match the selected status or search filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Selected Profile Detail & Chronological Event Log */}
          {inspectedResult && (
            <div
              data-testid="prop-eval-detail-panel"
              className="bg-[#091829] border border-cyan-400/20 rounded-xl p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-cyan-400/15 pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-white">
                      Profile Audit: {inspectedResult.profileName}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[9px] font-bold border ${
                        STATUS_BADGE_MAP[inspectedResult.status].badgeClass
                      }`}
                    >
                      {STATUS_BADGE_MAP[inspectedResult.status].label}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">
                      Hash: {inspectedResult.simulationHash}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-300">
                    {inspectedResult.failureReason ||
                      `Completed simulated profit objective (+${inspectedResult.profileSnapshot.profitObjectivePct}%) on ${inspectedResult.passedTimestampIso}.`}
                  </div>
                </div>

                <div className="flex items-center gap-1 p-0.5 bg-[#061322] border border-cyan-400/20 rounded-full text-[11px]">
                  <button
                    type="button"
                    onClick={() => setDetailTab('events')}
                    className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                      detailTab === 'events'
                        ? 'bg-cyan-400 text-[#051220]'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    Chronological Events ({inspectedResult.events.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailTab('daily')}
                    className={`px-3 py-1 rounded-full font-semibold cursor-pointer ${
                      detailTab === 'daily'
                        ? 'bg-cyan-400 text-[#051220]'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    Daily Ledger ({inspectedResult.dailySnapshots.length})
                  </button>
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
                    className="bg-[#061322] border border-white/10 rounded-lg p-2.5 flex items-start gap-2"
                  >
                    {chk.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <div className="text-[10px] text-slate-400">{chk.label}</div>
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
                      <tr className="border-b border-cyan-400/15 text-slate-400 bg-[#061322]">
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Timestamp UTC</th>
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Day Key</th>
                        <th className="py-1.5 px-1.5 whitespace-nowrap">Event</th>
                        <th className="py-1.5 px-1.5 text-right whitespace-nowrap">Balance</th>
                        <th className="py-1.5 px-1.5 text-right whitespace-nowrap">Equity</th>
                        <th className="py-1.5 px-1.5">Detail</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {inspectedResult.events.map((ev) => (
                        <tr key={ev.id} className="hover:bg-white/[0.03]">
                          <td className="py-1.5 px-1.5 text-slate-300 whitespace-nowrap">
                            {ev.timestampIso ? ev.timestampIso.slice(0, 16).replace('T', ' ') : '--'}
                          </td>
                          <td className="py-1.5 px-1.5 text-cyan-300 whitespace-nowrap">
                            {ev.tradingDayKey}
                          </td>
                          <td
                            className={`py-1.5 px-1.5 font-sans font-semibold whitespace-nowrap ${
                              ev.severity === 'fail'
                                ? 'text-rose-400'
                                : ev.severity === 'pass'
                                  ? 'text-emerald-300'
                                  : ev.severity === 'warn'
                                    ? 'text-amber-300'
                                    : 'text-slate-200'
                            }`}
                          >
                            {formatEventTypeLabel(ev.type)}
                          </td>
                          <td className="py-1.5 px-1.5 text-right text-slate-200 whitespace-nowrap">
                            ${ev.balance.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-1.5 px-1.5 text-right text-slate-200 whitespace-nowrap">
                            ${ev.equity.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-1.5 px-1.5 font-sans text-slate-300 leading-snug">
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
                      <tr className="border-b border-cyan-400/15 text-slate-400 bg-[#061322]">
                        <th className="py-1.5 px-2">Day #</th>
                        <th className="py-1.5 px-2">Trading Day</th>
                        <th className="py-1.5 px-2 text-right">Start Bal</th>
                        <th className="py-1.5 px-2 text-right">Daily Floor</th>
                        <th className="py-1.5 px-2 text-right">End Equity</th>
                        <th className="py-1.5 px-2 text-right">Day PnL</th>
                        <th className="py-1.5 px-2 text-right">Max Daily DD</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {inspectedResult.dailySnapshots.map((snap) => (
                        <tr key={`${snap.dayNumber}_${snap.tradingDayKey}`}>
                          <td className="py-1.5 px-2 text-slate-400">{snap.dayNumber}</td>
                          <td className="py-1.5 px-2 text-cyan-300">{snap.tradingDayKey}</td>
                          <td className="py-1.5 px-2 text-right text-slate-200">
                            ${snap.startBalance.toLocaleString()}
                          </td>
                          <td className="py-1.5 px-2 text-right text-amber-300">
                            ${snap.dailyFloor.toLocaleString()}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-200">
                            ${snap.endEquity.toLocaleString()}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-bold ${
                              snap.dayPnl >= 0 ? 'text-emerald-300' : 'text-rose-400'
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
          )}
        </>
      )}

      {/* Decoupled Modular Provider Architecture Disclosure */}
      <div className="bg-[#061322] border border-white/10 rounded-xl px-3.5 py-2.5 flex items-start gap-2 text-[10px] text-slate-400">
        <Info className="w-3.5 h-3.5 text-cyan-400 shrink-0 mt-0.5" />
        <span>
          Provider integration architecture is decoupled from rule simulation math ({verifiedPartners.length} external partner links active). No real-firm pass-rate claims, endorsements, rankings, or external affiliate URLs are embedded in simulation results.
        </span>
      </div>
    </div>
  );
};
