import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  AppSection,
  AuthUserProfile,
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  MarketArchiveSummary,
  OptimisationSearchSummary,
  StrategyDefinition,
  StrategyParamValue,
  TickRecord,
  UserDatasetCloudManifest,
} from './types/quant';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './engine/presets';
import {
  buildDataQualitySummary,
  computeTicksFingerprint,
  generateHistoricalTicks,
  TickValidationSummary,
} from './engine/marketData';
import { runBacktest } from './engine/backtestEngine';
import { sanitizeParamsToStrategy } from './engine/genericOptimiser';
import {
  buildDefaultParamsRecord,
  generateMt5SetFile,
  parseImportedStrategyFile,
  resetStrategyParamsToDefaults,
} from './engine/strategyImport';
import {
  buildMt5FailedResult,
  buildMt5NotPerformedResult,
  buildMt5ResultFromNativeReport,
  executeMt5ViaAdapter,
  parseMt5ReportViaServer,
  sha256Hex,
} from './engine/mt5Adapter';
import { validateMt5BridgeResponseEnvelope } from './engine/mt5BridgeContract';
import { modellingToSimulationMode, resolveModellingMode } from './engine/mt5Bridge';
import { resolveAuthorizedSection } from './engine/accessControl';
import { readSectionFromSearch, syncBrowserSectionHistory } from './engine/navigation';
import { filterTicksByDateWindow, validateDateWindow } from './engine/archiveManagement';
import {
  auth,
  deleteUserBacktest,
  deleteUserCloudDataset,
  deleteUserStrategy,
  ensureUserProfile,
  fetchMarketArchiveTicksWindow,
  fetchUserCloudDatasetTicksWindow,
  isAdminUser,
  listMarketArchives,
  loadUserBacktests,
  loadUserCloudDatasets,
  loadUserOptimisations,
  loadUserProjectConfig,
  loadUserStrategies,
  sanitizeUserDatasetSymbol,
  saveUserBacktest,
  saveUserCloudDataset,
  saveUserOptimisation,
  saveUserProjectConfig,
  saveUserStrategy,
  signOutUser,
  testFirestoreConnection,
} from './firebase';
import {
  deleteUserDatasetEntry,
  loadUserDatasetEntries,
  mergeDatasetsWithUserOverrides,
  saveUserDatasetEntry,
  type UserDatasetEntry,
} from './utils/userDatasetStore';
import { TopHeader, ShellTheme } from './components/TopHeader';
import { AuthGate } from './components/AuthGate';

const AdminArchiveView = lazy(() =>
  import('./components/AdminArchiveView').then((m) => ({ default: m.AdminArchiveView }))
);
const DashboardView = lazy(() =>
  import('./components/DashboardView').then((m) => ({ default: m.DashboardView }))
);
const StrategyLabView = lazy(() =>
  import('./components/StrategyLabView').then((m) => ({ default: m.StrategyLabView }))
);
const WorkspaceView = lazy(() =>
  import('./components/WorkspaceView').then((m) => ({ default: m.WorkspaceView }))
);
const MarketDataView = lazy(() =>
  import('./components/MarketDataView').then((m) => ({ default: m.MarketDataView }))
);
const OptimisationView = lazy(() =>
  import('./components/OptimisationView').then((m) => ({ default: m.OptimisationView }))
);
const AnalyticsView = lazy(() =>
  import('./components/AnalyticsView').then((m) => ({ default: m.AnalyticsView }))
);
const SupervisorView = lazy(() =>
  import('./components/SupervisorView').then((m) => ({ default: m.SupervisorView }))
);
const RoadmapView = lazy(() =>
  import('./components/RoadmapView').then((m) => ({ default: m.RoadmapView }))
);

function archiveSummaryToDatasetInfo(arc: MarketArchiveSummary): DatasetInfo {
  const dateFrom = arc.fromUtc ? new Date(arc.fromUtc).toISOString().slice(0, 10) : '2025-01-01';
  const dateTo = arc.toUtc ? new Date(arc.toUtc).toISOString().slice(0, 10) : '2025-01-01';
  const quoteProvenance =
    arc.quoteProvenance ||
    (arc.archiveSource === 'binance_vision'
      ? 'executed_trade_estimated_spread'
      : 'authentic_bid_ask');
  return {
    symbol: arc.symbol,
    name: `${arc.symbol} (${arc.provider})`,
    assetClass: arc.assetClass,
    provenanceType: arc.provenanceType || 'downloaded',
    quoteProvenance,
    storageScope: 'shared_archive',
    isSynthetic: false,
    isIncomplete: false,
    provider: arc.provider,
    licenseNote: arc.description || `Shared ${arc.archiveSource} multi-year tick archive.`,
    tickCount: arc.totalTicks,
    dateFrom,
    dateTo,
    qualityScore: 100,
    gapsDetected: 0,
    duplicatesRemoved: arc.dataQuality?.rejectionReasons?.duplicate ?? 0,
    dataQualityReport: arc.dataQuality,
    avgSpreadPips: arc.avgSpreadPips,
    pipSize: arc.pipSize,
    contractSize: arc.contractSize,
    basePrice: arc.symbol.includes('JPY') ? 150 : arc.symbol.includes('BTC') ? 85000 : arc.symbol.includes('XAU') ? 2650 : 1.08,
    volatility: 0.85,
    instrumentSpec: arc.instrumentSpec,
  };
}

function parseUtcRangeBounds(dateFrom: string, dateTo: string): { fromUtc: number; toUtc: number } {
  const fromMs = Date.parse(`${dateFrom}T00:00:00.000Z`);
  const toMs = Date.parse(`${dateTo}T23:59:59.999Z`);
  return {
    fromUtc: Number.isFinite(fromMs) ? fromMs : 0,
    toUtc: Number.isFinite(toMs) ? toMs : Date.now(),
  };
}

function readSectionFromLocation(): AppSection {
  if (typeof window === 'undefined') return 'dashboard';
  return readSectionFromSearch(window.location.search);
}

export default function App() {
  const initialSection: AppSection = useMemo(() => readSectionFromLocation(), []);

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [userProfile, setUserProfile] = useState<AuthUserProfile | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const isAdmin = useMemo(() => isAdminUser(firebaseUser), [firebaseUser]);

  const [activeSection, setActiveSection] = useState<AppSection>(() =>
    resolveAuthorizedSection(initialSection, false)
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Strictly ONE active EA in the workbench; no other active scripts exist alongside it
  const initialEa = useMemo(() => resetStrategyParamsToDefaults(PRESET_STRATEGIES[0]), []);
  const [activeStrategy, setActiveStrategy] = useState<StrategyDefinition>(initialEa);
  const [importedMode, setImportedMode] = useState(false);

  const [datasets, setDatasets] = useState<DatasetInfo[]>(PRESET_DATASETS);
  const [archiveSummaries, setArchiveSummaries] = useState<Record<string, MarketArchiveSummary>>({});
  const [cloudUserManifests, setCloudUserManifests] = useState<Record<string, UserDatasetCloudManifest>>({});
  const [customTicksMap, setCustomTicksMap] = useState<Record<string, TickRecord[]>>({});
  const userDatasetEntriesRef = useRef<Record<string, UserDatasetEntry>>({});
  const cloudUserDatasetsRef = useRef<DatasetInfo[]>([]);
  const cloudUserManifestsRef = useRef<Record<string, UserDatasetCloudManifest>>({});
  const hydratedArchiveWindowsRef = useRef<Record<string, { fromUtc: number; toUtc: number }>>({});
  const didApplyInitialRouteRef = useRef(false);
  const projectHydratedRef = useRef(false);

  const defaultDataset = PRESET_DATASETS[0];

  const [config, setConfig] = useState<BacktestConfig>({
    strategyId: initialEa.id,
    strategyName: initialEa.name,
    engine: initialEa.engine,
    symbol: defaultDataset.symbol,
    provider: defaultDataset.provider,
    timeframe: 'H1',
    dateFrom: '2026-09-01',
    dateTo: '2026-10-10',
    initialCapital: 10_000,
    lotSize: 0.1,
    commissionPerLot: 3.5,
    spreadPips: defaultDataset.avgSpreadPips,
    slippagePips: 0.2,
    simulationMode: 'precision_tick',
    modellingMode: 'real_ticks',
    allowApproximateMt5Research: false,
    params: buildDefaultParamsRecord(initialEa),
  });

  const [recentResults, setRecentResults] = useState<BacktestResult[]>([]);
  const [activeResult, setActiveResult] = useState<BacktestResult | null>(null);
  const [savedStrategies, setSavedStrategies] = useState<StrategyDefinition[]>([]);
  const [userOptimisationsMap, setUserOptimisationsMap] = useState<Record<string, OptimisationSearchSummary>>({});
  const [hydratedUserResult, setHydratedUserResult] = useState(false);
  const [storageNotice, setStorageNotice] = useState<{
    tone: 'error' | 'warn';
    text: string;
  } | null>(null);
  const [optimisationSummary, setOptimisationSummary] =
    useState<OptimisationSearchSummary | null>(null);
  const [optimisationAutoRunToken, setOptimisationAutoRunToken] = useState(0);
  const [hasUserRunBacktest, setHasUserRunBacktest] = useState(false);
  const [isRunning, setIsRunning] = useState(false);

  const navigateSection = useCallback(
    (requested: AppSection) => {
      const authorized = resolveAuthorizedSection(requested, isAdmin);
      setActiveSection((prev) => {
        if (prev === authorized) {
          syncBrowserSectionHistory(authorized, isAdmin, 'replace');
          return prev;
        }
        syncBrowserSectionHistory(authorized, isAdmin, 'push');
        return authorized;
      });
    },
    [isAdmin]
  );

  useEffect(() => {
    setActiveSection((prev) => {
      const resolved = resolveAuthorizedSection(prev, isAdmin);
      if (authReady && firebaseUser?.emailVerified) {
        syncBrowserSectionHistory(resolved, isAdmin, 'replace');
      }
      return resolved;
    });
  }, [isAdmin, authReady, firebaseUser]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const requested = readSectionFromSearch(window.location.search);
      const authorized = resolveAuthorizedSection(requested, isAdmin);
      if (requested !== authorized) {
        syncBrowserSectionHistory(authorized, isAdmin, 'replace');
      }
      setActiveSection(authorized);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [isAdmin]);

  const reportPersistenceFailure = useCallback((actionLabel: string, detail?: string) => {
    setStorageNotice({
      tone: 'error',
      text: `${actionLabel} failed to persist (${detail || 'storage write error'}). Changes remain active only in this browser session.`,
    });
  }, []);

  const persistRequest = useCallback(
    async (
      url: string,
      options: RequestInit,
      actionLabel: string
    ): Promise<Record<string, unknown> | null> => {
      try {
        const resp = await fetch(url, options);
        const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        if (!resp.ok) {
          const errMsg = typeof payload.error === 'string' ? payload.error : `HTTP ${resp.status}`;
          reportPersistenceFailure(actionLabel, errMsg);
          return null;
        }
        return payload;
      } catch (err) {
        reportPersistenceFailure(
          actionLabel,
          err instanceof Error ? err.message : 'network unreachable'
        );
        return null;
      }
    },
    [reportPersistenceFailure]
  );

  const activeDataset = useMemo(
    () => datasets.find((d) => d.symbol === config.symbol) || datasets[0],
    [datasets, config.symbol]
  );

  const activeTicks = useMemo(() => {
    const custom = customTicksMap[activeDataset.symbol];
    if (custom && custom.length > 0) {
      return filterTicksByDateWindow(custom, config.dateFrom, config.dateTo);
    }
    if (!validateDateWindow(config.dateFrom, config.dateTo).valid) {
      return [];
    }
    return generateHistoricalTicks(activeDataset, config.dateFrom, config.dateTo);
  }, [customTicksMap, activeDataset, config.dateFrom, config.dateTo]);

  const ensureArchiveTicksForRange = useCallback(
    async (symbol: string, dateFrom: string, dateTo: string): Promise<TickRecord[]> => {
      const upper = symbol.trim().toUpperCase();
      const dateCheck = validateDateWindow(dateFrom, dateTo);
      if (!dateCheck.valid) {
        setStorageNotice({
          tone: 'warn',
          text: dateCheck.error || 'Invalid date range.',
        });
        return [];
      }
      const { fromUtc, toUtc } = dateCheck;
      const cloudManifest = cloudUserManifestsRef.current[upper];
      const archive = archiveSummaries[upper];
      const cachedRange = hydratedArchiveWindowsRef.current[upper];
      const existingTicks = customTicksMap[upper];

      if (
        cachedRange &&
        existingTicks &&
        existingTicks.length > 0 &&
        cachedRange.fromUtc <= fromUtc &&
        cachedRange.toUtc >= toUtc
      ) {
        return existingTicks.filter(
          (t) => t.timestampUtc >= fromUtc && t.timestampUtc <= toUtc
        );
      }

      if (cloudManifest && firebaseUser?.uid) {
        const res = await fetchUserCloudDatasetTicksWindow({
          uid: firebaseUser.uid,
          manifest: cloudManifest,
          dateFromUtc: fromUtc,
          dateToUtc: toUtc,
        });
        if (!res.uploadComplete || res.missingChunks.length > 0) {
          setStorageNotice({
            tone: 'warn',
            text: `${upper} cloud dataset ${
              !res.uploadComplete
                ? `had an interrupted upload (${cloudManifest.committedChunks}/${cloudManifest.plannedChunks} chunks)`
                : `is missing ${res.missingChunks.length} of ${res.requestedChunks} requested chunk(s)`
            }.`,
          });
        }
        if (res.ticks.length > 0) {
          hydratedArchiveWindowsRef.current[upper] = { fromUtc, toUtc };
          setCustomTicksMap((prev) => ({ ...prev, [upper]: res.ticks }));
        }
        return res.ticks;
      }

      if (!archive) {
        return existingTicks ? filterTicksByDateWindow(existingTicks, dateFrom, dateTo) : [];
      }

      const windowRes = await fetchMarketArchiveTicksWindow({
        archive,
        dateFromUtc: fromUtc,
        dateToUtc: toUtc,
        adminAccess: isAdmin,
      });

      if (windowRes.missingChunks.length > 0) {
        setStorageNotice({
          tone: 'warn',
          text: `Shared archive ${upper} is missing ${windowRes.missingChunks.length} of ${windowRes.requestedChunks} requested chunk(s) (${windowRes.missingChunks.slice(0, 3).join(', ')}).`,
        });
      }

      if (windowRes.ticks.length > 0) {
        hydratedArchiveWindowsRef.current[upper] = { fromUtc, toUtc };
        setCustomTicksMap((prev) => ({ ...prev, [upper]: windowRes.ticks }));
      }
      return windowRes.ticks;
    },
    [archiveSummaries, customTicksMap, firebaseUser, isAdmin]
  );

  const handleHydrateArchiveWindow = useCallback(
    async (
      symbol: string,
      dateFrom: string,
      dateTo: string
    ): Promise<{ ok: boolean; message: string }> => {
      const dateCheck = validateDateWindow(dateFrom, dateTo);
      if (!dateCheck.valid) {
        return {
          ok: false,
          message: dateCheck.error || 'Invalid date range.',
        };
      }
      const { fromUtc, toUtc } = dateCheck;
      const upper = symbol.trim().toUpperCase();
      try {
        const cloudManifest = cloudUserManifestsRef.current[upper];
        if (cloudManifest && firebaseUser?.uid) {
          const cloudRes = await fetchUserCloudDatasetTicksWindow({
            uid: firebaseUser.uid,
            manifest: cloudManifest,
            dateFromUtc: fromUtc,
            dateToUtc: toUtc,
          });
          if (cloudRes.ticks.length === 0) {
            return {
              ok: false,
              message:
                cloudRes.missingChunks.length > 0
                  ? `Missing ${cloudRes.missingChunks.length} private cloud chunk(s) for ${upper} inside ${dateFrom} → ${dateTo}.`
                  : `No cloud ticks found for ${upper} inside ${dateFrom} → ${dateTo}.`,
            };
          }
          hydratedArchiveWindowsRef.current[upper] = { fromUtc, toUtc };
          setCustomTicksMap((prev) => ({ ...prev, [upper]: cloudRes.ticks }));
          setConfig((prev) =>
            prev.symbol === upper ? { ...prev, dateFrom, dateTo } : prev
          );
          return {
            ok: true,
            message:
              !cloudRes.uploadComplete || cloudRes.missingChunks.length > 0
                ? `Loaded ${cloudRes.ticks.length.toLocaleString()} private cloud ticks for ${upper} (${dateFrom} → ${dateTo}) with completeness warning (${cloudRes.missingChunks.length} missing chunks).`
                : `Loaded ${cloudRes.ticks.length.toLocaleString()} private cloud ticks for ${upper} (${dateFrom} → ${dateTo}).`,
          };
        }

        const archive = archiveSummaries[upper];
        if (!archive) {
          return {
            ok: false,
            message: `No cloud archive manifest found for ${upper}.`,
          };
        }
        const windowRes = await fetchMarketArchiveTicksWindow({
          archive,
          dateFromUtc: fromUtc,
          dateToUtc: toUtc,
          adminAccess: isAdmin,
        });
        if (windowRes.ticks.length === 0) {
          return {
            ok: false,
            message:
              windowRes.missingChunks.length > 0
                ? `Missing ${windowRes.missingChunks.length} archive chunk(s) in ${upper} inside ${dateFrom} → ${dateTo}.`
                : `No archived ticks found for ${upper} inside ${dateFrom} → ${dateTo}.`,
          };
        }
        hydratedArchiveWindowsRef.current[archive.symbol] = { fromUtc, toUtc };
        setCustomTicksMap((prev) => ({ ...prev, [archive.symbol]: windowRes.ticks }));
        setConfig((prev) =>
          prev.symbol === archive.symbol ? { ...prev, dateFrom, dateTo } : prev
        );
        return {
          ok: true,
          message:
            windowRes.missingChunks.length > 0
              ? `Streamed ${windowRes.ticks.length.toLocaleString()} ticks for ${upper} (${dateFrom} → ${dateTo}), with ${windowRes.missingChunks.length} missing chunk warning(s).`
              : `Streamed ${windowRes.ticks.length.toLocaleString()} archived ticks for ${upper} (${dateFrom} → ${dateTo}).`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : `Failed to stream archive for ${upper}.`,
        };
      }
    },
    [archiveSummaries, firebaseUser, isAdmin]
  );

  const executeBacktest = useCallback(
    async (
      overrideConfig?: BacktestConfig,
      overrideStrategy?: StrategyDefinition,
      navigateToWorkspace = false
    ) => {
      const targetStrat = overrideStrategy || activeStrategy;
      const baseCfg = overrideConfig || config;
      const dateCheck = validateDateWindow(baseCfg.dateFrom, baseCfg.dateTo);
      if (!dateCheck.valid) {
        setStorageNotice({
          tone: 'error',
          text: dateCheck.error || 'Invalid backtest date window.',
        });
        return;
      }
      const targetConfig: BacktestConfig = {
        ...baseCfg,
        strategyId: targetStrat.id,
        strategyName: targetStrat.name,
        engine: targetStrat.engine,
        params: sanitizeParamsToStrategy(targetStrat, baseCfg.params),
      };
      const targetDataset =
        datasets.find((d) => d.symbol === targetConfig.symbol) || activeDataset;

      setIsRunning(true);
      try {
        const localCustom = customTicksMap[targetDataset.symbol];
        let targetTicks =
          localCustom && localCustom.length > 0
            ? filterTicksByDateWindow(localCustom, targetConfig.dateFrom, targetConfig.dateTo)
            : [];
        if (
          cloudUserManifestsRef.current[targetDataset.symbol] ||
          archiveSummaries[targetDataset.symbol]
        ) {
          const streamed = await ensureArchiveTicksForRange(
            targetDataset.symbol,
            targetConfig.dateFrom,
            targetConfig.dateTo
          ).catch((err) => {
            setStorageNotice({
              tone: 'warn',
              text: `Could not stream cloud ticks for ${targetDataset.symbol} (${err instanceof Error ? err.message : 'network error'}). Using active local/session data.`,
            });
            return [] as TickRecord[];
          });
          if (streamed.length > 0) {
            targetTicks = streamed;
          }
        }
        if (targetTicks.length === 0 && targetDataset.isSynthetic) {
          targetTicks = generateHistoricalTicks(
            targetDataset,
            targetConfig.dateFrom,
            targetConfig.dateTo
          );
        } else if (targetTicks.length === 0 && (!localCustom || localCustom.length === 0)) {
          targetTicks = generateHistoricalTicks(
            targetDataset,
            targetConfig.dateFrom,
            targetConfig.dateTo
          );
        }

        let res: BacktestResult;

        if (targetStrat.engine === 'mt5') {
          const setText = generateMt5SetFile(targetStrat, targetConfig, null);
          const adapterResp = await executeMt5ViaAdapter(targetStrat, targetConfig, setText);

          if (adapterResp.status === 'executed') {
            const check = validateMt5BridgeResponseEnvelope(adapterResp);
            if (check.valid) {
              res = buildMt5ResultFromNativeReport(
                targetStrat,
                targetDataset,
                targetTicks,
                targetConfig,
                adapterResp
              );
            } else {
              res = buildMt5FailedResult(
                targetStrat,
                targetDataset,
                targetTicks,
                targetConfig,
                `MT5 execution response failed verification: ${check.errors.join(' ')}`,
                adapterResp
              );
            }
          } else if (adapterResp.status === 'failed') {
            // Real compile/execution failure must always surface as TEST FAILED, never silently hidden
            res = buildMt5FailedResult(
              targetStrat,
              targetDataset,
              targetTicks,
              targetConfig,
              adapterResp.reason,
              adapterResp
            );
          } else if (!targetConfig.allowApproximateMt5Research) {
            res = buildMt5NotPerformedResult(
              targetStrat,
              targetDataset,
              targetTicks,
              targetConfig,
              adapterResp.reason
            );
            setActiveResult(res);
            setHasUserRunBacktest(true);
            setRecentResults((prev) => [res, ...prev.filter((r) => r.id !== res.id)].slice(0, 15));
            if (navigateToWorkspace) {
              navigateSection('workspace');
            }
            return;
          } else {
            const approx = runBacktest(targetStrat, targetDataset, targetTicks, targetConfig);
            res = {
              ...approx,
              executionBackend: 'ts_research_approximation',
              engineVersion: `${approx.engineVersion} (TS Research Approximation — NOT Native MT5)`,
              logs: [
                {
                  timestamp: approx.createdAt,
                  level: 'warn',
                  message: `Native MT5 terminal not executed (${adapterResp.reason}). Executed via explicitly opted-in TypeScript Research Approximation.`,
                },
                ...approx.logs,
              ],
            };
          }
        } else {
          res = runBacktest(targetStrat, targetDataset, targetTicks, targetConfig);
        }

        setActiveResult(res);
        setHasUserRunBacktest(true);
        setRecentResults((prev) => [res, ...prev.filter((r) => r.id !== res.id)].slice(0, 15));
        if (navigateToWorkspace) {
          navigateSection('workspace');
        }
        if (firebaseUser?.uid) {
          saveUserBacktest(firebaseUser.uid, res).catch((err) => {
            reportPersistenceFailure(
              'Cloud backtest result',
              err instanceof Error ? err.message : 'Firestore write error'
            );
          });
        } else {
          const persistPayload: BacktestResult =
            res.bars.length > 1500
              ? {
                  ...res,
                  bars: res.bars.slice(-1500),
                  equityCurve: res.equityCurve.slice(-1500),
                  indicators: res.indicators.map((ind) => ({
                    ...ind,
                    values: ind.values.slice(-1500),
                  })),
                }
              : res;
          void persistRequest(
            '/api/backtests',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(persistPayload),
            },
            'Backtest result'
          );
        }
      } finally {
        setIsRunning(false);
      }
    },
    [
      config,
      activeStrategy,
      datasets,
      activeDataset,
      customTicksMap,
      archiveSummaries,
      ensureArchiveTicksForRange,
      firebaseUser,
      navigateSection,
      persistRequest,
      reportPersistenceFailure,
    ]
  );

  const applyCloudArchiveList = useCallback((archivesList: MarketArchiveSummary[]) => {
    const bySymbol: Record<string, MarketArchiveSummary> = {};
    for (const arc of archivesList) {
      bySymbol[arc.symbol] = arc;
    }
    setArchiveSummaries(bySymbol);
    const merged = mergeDatasetsWithUserOverrides({
      presets: PRESET_DATASETS,
      cloudArchives: archivesList,
      userEntries: Object.values(userDatasetEntriesRef.current),
      cloudUserDatasets: cloudUserDatasetsRef.current,
      archiveToDataset: archiveSummaryToDatasetInfo,
    });
    setDatasets(merged.datasets);
    return merged;
  }, []);

  const refreshCloudArchives = useCallback(async () => {
    const list = await listMarketArchives(isAdmin);
    applyCloudArchiveList(list);
  }, [isAdmin, applyCloudArchiveList]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (!user) {
        projectHydratedRef.current = false;
        userDatasetEntriesRef.current = {};
        cloudUserDatasetsRef.current = [];
        cloudUserManifestsRef.current = {};
        setCloudUserManifests({});
        setUserProfile(null);
        setAuthError(null);
        setSavedStrategies([]);
        setRecentResults([]);
        setActiveResult(null);
        setUserOptimisationsMap({});
        setOptimisationSummary(null);
        setArchiveSummaries({});
        setCustomTicksMap({});
        setDatasets(PRESET_DATASETS);
        hydratedArchiveWindowsRef.current = {};
        setAuthReady(true);
        return;
      }

      if (!user.emailVerified) {
        projectHydratedRef.current = false;
        setUserProfile(null);
        setAuthError(
          'Your account email is not verified in Firebase Auth. Please verify your email or sign out to switch to a verified Google account.'
        );
        setAuthReady(true);
        return;
      }

      projectHydratedRef.current = false;
      userDatasetEntriesRef.current = {};
      cloudUserDatasetsRef.current = [];
      cloudUserManifestsRef.current = {};
      try {
        const profile = await ensureUserProfile(user);
        setUserProfile(profile);
        setAuthError(null);
        const adminAccess = isAdminUser(user);
        if (!didApplyInitialRouteRef.current) {
          didApplyInitialRouteRef.current = true;
          const resolvedInit = resolveAuthorizedSection(initialSection, adminAccess);
          setActiveSection(resolvedInit);
          syncBrowserSectionHistory(resolvedInit, adminAccess, 'replace');
        } else {
          setActiveSection((prev) => {
            const resolved = resolveAuthorizedSection(prev, adminAccess);
            syncBrowserSectionHistory(resolved, adminAccess, 'replace');
            return resolved;
          });
        }

        const loadErrors: string[] = [];
        const [
          connStatus,
          archivesList,
          cloudStrategies,
          cloudBacktests,
          cloudOptimisations,
          savedProject,
          cloudUserDatasets,
          localDatasetCacheRes,
        ] = await Promise.all([
          testFirestoreConnection(),
          listMarketArchives(adminAccess).catch((err) => {
            loadErrors.push(err instanceof Error ? `archives: ${err.message}` : 'archives');
            return [] as MarketArchiveSummary[];
          }),
          loadUserStrategies(user.uid).catch((err) => {
            loadErrors.push(err instanceof Error ? `strategies: ${err.message}` : 'strategies');
            return [] as StrategyDefinition[];
          }),
          loadUserBacktests(user.uid).catch((err) => {
            loadErrors.push(err instanceof Error ? `backtests: ${err.message}` : 'backtests');
            return [] as BacktestResult[];
          }),
          loadUserOptimisations(user.uid).catch((err) => {
            loadErrors.push(
              err instanceof Error ? `optimisations: ${err.message}` : 'optimisations'
            );
            return {} as Record<string, OptimisationSearchSummary>;
          }),
          loadUserProjectConfig(user.uid).catch((err) => {
            loadErrors.push(err instanceof Error ? `project: ${err.message}` : 'project');
            return null;
          }),
          loadUserCloudDatasets(user.uid).catch((err) => {
            loadErrors.push(err instanceof Error ? `cloud datasets: ${err.message}` : 'cloud datasets');
            return [];
          }),
          loadUserDatasetEntries(user.uid),
        ]);

        if (!connStatus.ok && connStatus.error) {
          loadErrors.push(connStatus.error);
        }
        if (!localDatasetCacheRes.ok && localDatasetCacheRes.errorCode !== 'UNAVAILABLE' && localDatasetCacheRes.error) {
          loadErrors.push(localDatasetCacheRes.error);
        }

        const entryMap: Record<string, UserDatasetEntry> = {};
        for (const entry of localDatasetCacheRes.entries) {
          entryMap[entry.symbol.toUpperCase()] = entry;
        }
        userDatasetEntriesRef.current = entryMap;

        const manifestMap: Record<string, UserDatasetCloudManifest> = {};
        const cloudDatasetsList: DatasetInfo[] = [];
        for (const rec of cloudUserDatasets) {
          const sym = rec.manifest.symbol.toUpperCase();
          manifestMap[sym] = rec.manifest;
          cloudDatasetsList.push(rec.dataset);
          if (!rec.manifest.uploadComplete) {
            loadErrors.push(
              `Private cloud dataset ${sym} has an incomplete upload (${rec.manifest.committedChunks}/${rec.manifest.plannedChunks} chunks)`
            );
          }
        }
        cloudUserManifestsRef.current = manifestMap;
        cloudUserDatasetsRef.current = cloudDatasetsList;
        setCloudUserManifests(manifestMap);

        const mergedMarket = applyCloudArchiveList(archivesList);
        const restoredTicksMap: Record<string, TickRecord[]> = { ...mergedMarket.ticksBySymbol };

        // Cross-device hydration: restore personal cloud datasets whose ticks aren't cached in this browser's IndexedDB yet
        for (const rec of cloudUserDatasets) {
          const sym = rec.manifest.symbol.toUpperCase();
          const localEntry = entryMap[sym];
          const localMatchesCloud = Boolean(
            localEntry &&
              (localEntry.dataset.cloudFingerprint === rec.manifest.fingerprint ||
                localEntry.dataset.dataQualityReport?.fingerprint === rec.manifest.fingerprint) &&
              localEntry.ticks.length === rec.manifest.totalTicks
          );
          if (localMatchesCloud && localEntry) {
            restoredTicksMap[sym] = localEntry.ticks;
            hydratedArchiveWindowsRef.current[sym] = {
              fromUtc: rec.manifest.fromUtc,
              toUtc: rec.manifest.toUtc,
            };
          } else if (
            rec.manifest.chunkIndex.length > 0 &&
            (rec.manifest.totalTicks <= 25_000 || savedProject?.config?.symbol === sym)
          ) {
            const hydrated = await fetchUserCloudDatasetTicksWindow({
              uid: user.uid,
              manifest: rec.manifest,
              ...(rec.manifest.totalTicks > 25_000
                ? {
                    dateFromUtc: Math.max(rec.manifest.fromUtc, rec.manifest.toUtc - 30 * 86_400_000),
                    dateToUtc: rec.manifest.toUtc,
                  }
                : {}),
            }).catch((err) => {
              loadErrors.push(
                `cloud dataset ticks (${sym}): ${err instanceof Error ? err.message : 'fetch error'}`
              );
              return null;
            });
            if (hydrated) {
              if (hydrated.missingChunks.length > 0) {
                loadErrors.push(
                  `Cloud dataset ${sym} missing ${hydrated.missingChunks.length} chunk(s)`
                );
              }
              if (hydrated.ticks.length > 0) {
                restoredTicksMap[sym] = hydrated.ticks;
                hydratedArchiveWindowsRef.current[sym] = {
                  fromUtc: hydrated.ticks[0].timestampUtc,
                  toUtc: hydrated.ticks[hydrated.ticks.length - 1].timestampUtc,
                };
                if (rec.manifest.totalTicks <= 25_000) {
                  const cacheEntry: UserDatasetEntry = {
                    symbol: sym,
                    dataset: rec.dataset,
                    ticks: hydrated.ticks,
                    updatedAt: Date.now(),
                  };
                  entryMap[sym] = cacheEntry;
                  void saveUserDatasetEntry(user.uid, cacheEntry).then((cacheRes) => {
                    if (!cacheRes.ok && cacheRes.errorCode !== 'UNAVAILABLE') {
                      setStorageNotice({
                        tone: 'warn',
                        text: `Restored ${sym} from Cloud Firestore, but local IndexedDB cache write failed (${cacheRes.error}).`,
                      });
                    }
                  });
                }
              }
            }
          }
        }

        setCustomTicksMap(restoredTicksMap);

        let resolvedEa = initialEa;
        if (cloudStrategies.length > 0) {
          setSavedStrategies(cloudStrategies);
          const requestedStrategy = savedProject?.activeStrategyId
            ? cloudStrategies.find((s) => s.id === savedProject.activeStrategyId)
            : undefined;
          resolvedEa = requestedStrategy || cloudStrategies[0];
        } else {
          setSavedStrategies([]);
          const presetMatch = savedProject?.activeStrategyId
            ? PRESET_STRATEGIES.find((p) => p.id === savedProject.activeStrategyId)
            : undefined;
          resolvedEa = presetMatch ? resetStrategyParamsToDefaults(presetMatch) : initialEa;
        }
        const isPreset = PRESET_STRATEGIES.some((p) => p.id === resolvedEa.id);
        setActiveStrategy(resolvedEa);
        setImportedMode(!isPreset);

        setUserOptimisationsMap(cloudOptimisations);
        setOptimisationSummary(cloudOptimisations[resolvedEa.id] ?? null);

        const archiveBySym = new Map(archivesList.map((a) => [a.symbol, a]));
        const savedSym = savedProject?.config?.symbol;
        const savedCloudDataset = savedSym ? cloudDatasetsList.find((d) => d.symbol === savedSym) : undefined;
        const savedUserDataset = savedSym ? entryMap[savedSym.toUpperCase()] : undefined;
        const preferredArchive =
          (savedSym ? archiveBySym.get(savedSym) : undefined) ||
          (!savedUserDataset && !savedCloudDataset
            ? archivesList.find((a) => a.published) || archivesList[0]
            : undefined) ||
          null;

        const targetDataset = savedCloudDataset
          ? savedCloudDataset
          : savedUserDataset
            ? savedUserDataset.dataset
            : preferredArchive
              ? archiveSummaryToDatasetInfo(preferredArchive)
              : mergedMarket.datasets.find((d) => d.symbol === savedSym) ||
                cloudDatasetsList[0] ||
                defaultDataset;

        let initialFrom = savedProject?.config?.dateFrom || targetDataset.dateFrom || '2026-09-01';
        let initialTo = savedProject?.config?.dateTo || targetDataset.dateTo || '2026-10-10';
        let preloadedTicks: TickRecord[] = restoredTicksMap[targetDataset.symbol] || [];

        if (!savedUserDataset && !savedCloudDataset && preferredArchive) {
          const endMs = preferredArchive.toUtc || Date.now();
          const defaultStartMs = Math.max(
            preferredArchive.fromUtc || endMs - 14 * 86_400_000,
            endMs - 30 * 86_400_000
          );
          if (!savedProject?.config?.dateFrom || !savedProject?.config?.dateTo) {
            initialFrom = new Date(defaultStartMs).toISOString().slice(0, 10);
            initialTo = new Date(endMs).toISOString().slice(0, 10);
          }
          const { fromUtc, toUtc } = parseUtcRangeBounds(initialFrom, initialTo);
          const windowRes = await fetchMarketArchiveTicksWindow({
            archive: preferredArchive,
            dateFromUtc: fromUtc,
            dateToUtc: toUtc,
            adminAccess,
          }).catch((err) => {
            loadErrors.push(
              `tick stream (${preferredArchive.symbol}): ${err instanceof Error ? err.message : 'fetch error'}`
            );
            return { ticks: [] as TickRecord[], missingChunks: [] as string[], requestedChunks: 0 };
          });
          preloadedTicks = windowRes.ticks;
          if (windowRes.missingChunks.length > 0) {
            loadErrors.push(
              `Archive ${preferredArchive.symbol} missing ${windowRes.missingChunks.length} chunk(s)`
            );
          }
          if (preloadedTicks.length > 0) {
            hydratedArchiveWindowsRef.current[preferredArchive.symbol] = {
              fromUtc,
              toUtc,
            };
            setCustomTicksMap((prev) => ({
              ...prev,
              [preferredArchive.symbol]: preloadedTicks,
            }));
          }
        }

        if (loadErrors.length > 0) {
          setStorageNotice({
            tone: 'warn',
            text: `Workspace load warning: ${loadErrors.slice(0, 3).join('; ')}${
              loadErrors.length > 3 ? ` (+${loadErrors.length - 3} more)` : ''
            }`,
          });
        }

        const restoredConfig: BacktestConfig = {
          strategyId: resolvedEa.id,
          strategyName: resolvedEa.name,
          engine: resolvedEa.engine,
          symbol: targetDataset.symbol,
          provider: targetDataset.provider,
          timeframe: savedProject?.config?.timeframe || 'H1',
          dateFrom: initialFrom,
          dateTo: initialTo,
          initialCapital: savedProject?.config?.initialCapital ?? 10_000,
          lotSize: savedProject?.config?.lotSize ?? 0.1,
          commissionPerLot: savedProject?.config?.commissionPerLot ?? 3.5,
          spreadPips: savedProject?.config?.spreadPips ?? targetDataset.avgSpreadPips,
          slippagePips: savedProject?.config?.slippagePips ?? 0.2,
          simulationMode: savedProject?.config?.simulationMode || 'precision_tick',
          modellingMode: savedProject?.config?.modellingMode || 'real_ticks',
          allowApproximateMt5Research: Boolean(savedProject?.config?.allowApproximateMt5Research),
          params: sanitizeParamsToStrategy(
            resolvedEa,
            savedProject?.config?.params ||
              Object.fromEntries((resolvedEa.params || []).map((p) => [p.key, p.value]))
          ),
        };
        setConfig(restoredConfig);
        projectHydratedRef.current = true;

        const matchingBacktests = cloudBacktests.filter(
          (item) => item.config?.strategyId === resolvedEa.id
        );
        if (matchingBacktests.length > 0) {
          setRecentResults(matchingBacktests);
          setActiveResult(matchingBacktests[0]);
          setHydratedUserResult(true);
        } else {
          const seedTicks =
            preloadedTicks.length > 0
              ? filterTicksByDateWindow(preloadedTicks, initialFrom, initialTo)
              : generateHistoricalTicks(targetDataset, initialFrom, initialTo);
          const seedRes = runBacktest(
            resolvedEa,
            targetDataset,
            seedTicks.length > 0 ? seedTicks : preloadedTicks,
            restoredConfig
          );
          setActiveResult(seedRes);
          setRecentResults([seedRes]);
          setHydratedUserResult(false);
        }
      } catch (err) {
        setAuthError(
          err instanceof Error ? err.message : 'Unable to initialize your authenticated workspace.'
        );
      } finally {
        setAuthReady(true);
      }
    });

    return () => unsubscribe();
  }, [applyCloudArchiveList, defaultDataset, initialEa, initialSection]);

  // Persist active user project settings automatically across reloads / sign-out & sign-in
  useEffect(() => {
    if (!firebaseUser?.uid || !firebaseUser.emailVerified || !projectHydratedRef.current) return;
    const uid = firebaseUser.uid;
    const timer = setTimeout(() => {
      saveUserProjectConfig(uid, activeStrategy.id, config).catch((err) => {
        reportPersistenceFailure(
          'Workspace project settings',
          err instanceof Error ? err.message : 'Firestore write error'
        );
      });
    }, 650);
    return () => clearTimeout(timer);
  }, [firebaseUser, activeStrategy.id, config, reportPersistenceFailure]);

  const handleSignOut = useCallback(async () => {
    await signOutUser();
  }, []);

  const handleUpdateConfig = (partial: Partial<BacktestConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...partial };
      if (partial.params) {
        next.params = sanitizeParamsToStrategy(activeStrategy, partial.params);
      }
      if (partial.modellingMode) {
        next.simulationMode = modellingToSimulationMode(partial.modellingMode);
      } else if (partial.simulationMode && !partial.modellingMode) {
        next.modellingMode = resolveModellingMode({ simulationMode: partial.simulationMode });
      }
      return next;
    });
  };

  const handleUpdateParam = (key: string, value: StrategyParamValue) => {
    const allowed = activeStrategy.params.some((p) => p.key === key);
    if (!allowed) return;
    setConfig((prev) => ({
      ...prev,
      params: sanitizeParamsToStrategy(activeStrategy, { ...prev.params, [key]: value }),
    }));
  };

  const handleResetParamsToDefaults = () => {
    const cleanStrat = resetStrategyParamsToDefaults(activeStrategy);
    setActiveStrategy(cleanStrat);
    setConfig((prev) => ({
      ...prev,
      params: buildDefaultParamsRecord(cleanStrat),
    }));
  };

  const persistStrategy = useCallback(
    (strat: StrategyDefinition) => {
      setSavedStrategies((prev) => [strat, ...prev.filter((s) => s.id !== strat.id)].slice(0, 30));
      if (firebaseUser?.uid) {
        saveUserStrategy(firebaseUser.uid, strat).catch((err) => {
          reportPersistenceFailure(
            `Strategy "${strat.name}"`,
            err instanceof Error ? err.message : 'Firestore write error'
          );
        });
      }
    },
    [firebaseUser, reportPersistenceFailure]
  );

  const hydrateStrategyArtifacts = useCallback(
    async (strategyId: string) => {
      if (!firebaseUser?.uid) return;
      try {
        const [allBt, allOpt] = await Promise.all([
          loadUserBacktests(firebaseUser.uid),
          loadUserOptimisations(firebaseUser.uid),
        ]);
        const matching = allBt.filter((item) => item.config?.strategyId === strategyId);
        setRecentResults(matching);
        setActiveResult(matching[0] ?? null);
        setHydratedUserResult(matching.length > 0);
        setUserOptimisationsMap(allOpt);
        setOptimisationSummary(allOpt[strategyId] ?? null);
      } catch (err) {
        setStorageNotice({
          tone: 'warn',
          text: `Failed to load saved results for strategy "${strategyId}" (${err instanceof Error ? err.message : 'Firestore read error'}).`,
        });
      }
    },
    [firebaseUser]
  );

  const activateSingleStrategy = useCallback(
    (nextStrategy: StrategyDefinition, isImported: boolean, navigateTo?: AppSection) => {
      const cleanStrat = resetStrategyParamsToDefaults(nextStrategy);
      setActiveStrategy(cleanStrat);
      setImportedMode(isImported);
      setActiveResult(null);
      setRecentResults([]);
      setHydratedUserResult(false);
      setOptimisationSummary(null);
      setOptimisationAutoRunToken(0);
      persistStrategy(cleanStrat);

      setConfig((prev) => ({
        ...prev,
        strategyId: cleanStrat.id,
        strategyName: cleanStrat.name,
        engine: cleanStrat.engine,
        params: buildDefaultParamsRecord(cleanStrat),
      }));

      if (navigateTo) {
        navigateSection(navigateTo);
      }
      return cleanStrat;
    },
    [persistStrategy, navigateSection]
  );

  const handleSelectSavedStrategy = useCallback(
    (strategyId: string) => {
      const found = savedStrategies.find((s) => s.id === strategyId);
      if (!found) return;
      const isPreset = PRESET_STRATEGIES.some((p) => p.id === found.id);
      setActiveStrategy(found);
      setImportedMode(!isPreset);
      setOptimisationAutoRunToken(0);
      persistStrategy(found);
      setConfig((prev) => ({
        ...prev,
        strategyId: found.id,
        strategyName: found.name,
        engine: found.engine,
        params: sanitizeParamsToStrategy(
          found,
          Object.fromEntries((found.params || []).map((p) => [p.key, p.value]))
        ),
      }));
      void hydrateStrategyArtifacts(found.id);
    },
    [savedStrategies, persistStrategy, hydrateStrategyArtifacts]
  );

  const handleDeleteSavedStrategy = useCallback(
    (strategyId: string) => {
      setSavedStrategies((prev) => prev.filter((s) => s.id !== strategyId));
      if (firebaseUser?.uid) {
        deleteUserStrategy(firebaseUser.uid, strategyId).catch((err) => {
          reportPersistenceFailure(
            `Delete strategy "${strategyId}"`,
            err instanceof Error ? err.message : 'Firestore delete error'
          );
        });
      }
      if (activeStrategy.id === strategyId) {
        const remaining = savedStrategies.filter((s) => s.id !== strategyId);
        const fallback = remaining[0] || resetStrategyParamsToDefaults(PRESET_STRATEGIES[0]);
        const isPreset = PRESET_STRATEGIES.some((p) => p.id === fallback.id);
        setActiveStrategy(fallback);
        setImportedMode(!isPreset);
        setConfig((prev) => ({
          ...prev,
          strategyId: fallback.id,
          strategyName: fallback.name,
          engine: fallback.engine,
          params: sanitizeParamsToStrategy(
            fallback,
            Object.fromEntries((fallback.params || []).map((p) => [p.key, p.value]))
          ),
        }));
        void hydrateStrategyArtifacts(fallback.id);
      }
    },
    [
      activeStrategy.id,
      savedStrategies,
      firebaseUser,
      reportPersistenceFailure,
      hydrateStrategyArtifacts,
    ]
  );

  const handleImportStrategyFile = useCallback(
    (fileName: string, code: string, navigateTo?: AppSection) => {
      const created = parseImportedStrategyFile(fileName, code);
      return activateSingleStrategy(created, true, navigateTo);
    },
    [activateSingleStrategy]
  );

  const handleLoadTemplateStrategy = useCallback(
    (templateId: string, navigateTo?: AppSection) => {
      const found = PRESET_STRATEGIES.find((s) => s.id === templateId);
      if (!found) return;
      const loaded = activateSingleStrategy({ ...found }, false, navigateTo);
      void hydrateStrategyArtifacts(loaded.id);
    },
    [activateSingleStrategy, hydrateStrategyArtifacts]
  );

  const handleDeleteResult = (id: string) => {
    setRecentResults((prev) => prev.filter((r) => r.id !== id));
    if (activeResult?.id === id) {
      setActiveResult((prev) => (prev?.id === id ? null : prev));
    }
    if (firebaseUser?.uid) {
      deleteUserBacktest(firebaseUser.uid, id).catch((err) => {
        reportPersistenceFailure(
          `Delete backtest "${id}"`,
          err instanceof Error ? err.message : 'Firestore delete error'
        );
      });
    }
  };

  const handleSyncLiveMarket = async (
    symbol: string
  ): Promise<{ ok: boolean; message: string }> => {
    const tfToBinance: Record<string, string> = {
      M1: '1m',
      M5: '5m',
      M15: '15m',
      M30: '30m',
      H1: '1h',
      H4: '4h',
      D1: '1d',
    };
    const interval = tfToBinance[config.timeframe] || '1h';
    try {
      const resp = await fetch(
        `/api/market/live-klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=500`
      );
      const data = await resp.json();
      if (!resp.ok || !data.live || !Array.isArray(data.ticks)) {
        return {
          ok: false,
          message:
            data.error ||
            `Live public sync unavailable for ${symbol}; using local validated tick archive.`,
        };
      }

      const ticksArr = data.ticks as TickRecord[];
      const firstTs = ticksArr[0]?.timestampUtc;
      const lastTs = ticksArr[ticksArr.length - 1]?.timestampUtc;
      const syncedFrom = firstTs ? new Date(firstTs).toISOString().slice(0, 10) : config.dateFrom;
      const syncedTo = lastTs ? new Date(lastTs).toISOString().slice(0, 10) : config.dateTo;

      setCustomTicksMap((prev) => ({ ...prev, [symbol]: ticksArr }));
      const existingDs = datasets.find((d) => d.symbol === symbol);
      const updatedDataset: DatasetInfo | null = existingDs
        ? {
            ...existingDs,
            provider: data.provider,
            provenanceType: data.provenanceType || 'downloaded',
            quoteProvenance: 'ohlc_derived_estimated',
            storageScope: firebaseUser?.uid ? 'cloud_persisted' : 'session_only',
            isSynthetic: Boolean(data.isSynthetic),
            isIncomplete: data.isIncomplete ?? true,
            tickCount: data.tickCount,
            dateFrom: syncedFrom,
            dateTo: syncedTo,
            qualityScore: data.validation?.qualityScore ?? 100,
            gapsDetected: data.validation?.gapsDetected ?? 0,
            duplicatesRemoved: data.validation?.duplicatesRemoved ?? 0,
            missingPeriods: data.validation?.missingPeriods ?? [],
            dataQualityReport:
              data.validation && typeof data.validation.recordsReceived === 'number'
                ? {
                    datasetSource: data.provider,
                    quoteProvenance: 'ohlc_derived_estimated',
                    recordsReceived: data.validation.recordsReceived,
                    recordsAccepted: data.validation.recordsAccepted,
                    recordsRejected: data.validation.recordsRejected,
                    recordsNormalized: data.validation.recordsNormalized,
                    headerSkipped: false,
                    rejectionReasons: data.validation.rejectionReasons || {
                      malformedRow: 0,
                      invalidTimestamp: 0,
                      invalidQuote: 0,
                      crossedSpread: 0,
                      duplicate: data.validation.duplicatesRemoved ?? 0,
                    },
                    validationWarnings: data.validation.validationWarnings || [],
                    fingerprint: data.validation.fingerprint || computeTicksFingerprint(ticksArr),
                    validatedAtUtc: data.validation.validatedAtUtc || new Date().toISOString(),
                  }
                : undefined,
            spreadMinPips: data.validation?.spreadMinPips,
            spreadMaxPips: data.validation?.spreadMaxPips,
            avgSpreadPips: data.validation?.avgSpreadPips ?? existingDs.avgSpreadPips,
            isLiveSynced: true,
          }
        : null;

      if (updatedDataset) {
        setDatasets((prev) => prev.map((d) => (d.symbol === symbol ? updatedDataset : d)));
        if (config.symbol === symbol) {
          setConfig((prev) => ({
            ...prev,
            provider: data.provider,
            spreadPips: data.validation?.avgSpreadPips ?? prev.spreadPips,
            dateFrom: syncedFrom,
            dateTo: syncedTo,
          }));
        }

        if (firebaseUser?.uid) {
          const uid = firebaseUser.uid;
          const cloudRes = await saveUserCloudDataset({
            uid,
            dataset: updatedDataset,
            ticks: ticksArr,
          });
          let resolvedScope: DatasetInfo['storageScope'] = 'cloud_persisted';
          let cloudErrorNote: string | null = null;
          if (cloudRes.ok && cloudRes.manifest) {
            cloudUserManifestsRef.current[symbol] = cloudRes.manifest;
            cloudUserDatasetsRef.current = [
              cloudRes.manifest.dataset,
              ...cloudUserDatasetsRef.current.filter((d) => d.symbol !== symbol),
            ];
            setCloudUserManifests({ ...cloudUserManifestsRef.current });
          } else {
            resolvedScope = 'browser_cached';
            cloudErrorNote = cloudRes.quotaExceeded
              ? `Cloud Firestore quota exceeded (${cloudRes.committedChunks}/${cloudRes.plannedChunks} chunks committed)`
              : cloudRes.error || 'Cloud write failed';
          }

          const finalDs: DatasetInfo = {
            ...updatedDataset,
            storageScope: resolvedScope,
            ...(cloudRes.manifest
              ? {
                  cloudChunkCount: cloudRes.manifest.chunkCount,
                  cloudSyncedAt: cloudRes.manifest.dataset.cloudSyncedAt,
                  cloudFingerprint: cloudRes.manifest.fingerprint,
                }
              : {}),
          };
          const entry: UserDatasetEntry = {
            symbol,
            dataset: finalDs,
            ticks: ticksArr,
            updatedAt: Date.now(),
          };
          userDatasetEntriesRef.current[symbol] = entry;
          const cacheRes = await saveUserDatasetEntry(uid, entry);
          if (!cacheRes.ok) {
            if (!cloudRes.ok) {
              resolvedScope = 'session_only';
              finalDs.storageScope = 'session_only';
              delete userDatasetEntriesRef.current[symbol];
              reportPersistenceFailure(
                `Cloud and local cache for "${symbol}"`,
                `${cloudErrorNote}; local IndexedDB: ${cacheRes.error}`
              );
            } else {
              setStorageNotice({
                tone: 'warn',
                text: `Saved ${symbol} to Cloud Firestore (${cloudRes.committedChunks} chunks), but local IndexedDB cache failed (${cacheRes.error}).`,
              });
            }
          } else if (!cloudRes.ok) {
            setStorageNotice({
              tone: 'warn',
              text: `${symbol} saved to local browser cache only (${cloudErrorNote}). Other devices will not see this feed until cloud sync succeeds.`,
            });
          }
          setDatasets((prev) => prev.map((d) => (d.symbol === symbol ? finalDs : d)));
        } else {
          void persistRequest(
            '/api/market/datasets',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                dataset: updatedDataset,
                ticks: ticksArr.slice(-5000),
              }),
            },
            `Market feed "${symbol}"`
          );
        }
      }
      return {
        ok: true,
        message: `Synced ${data.barCount} public Binance Spot ${interval} bars (${data.tickCount} OHLC-derived replay points — NOT authentic tick-level history) from ${data.provider}. Marked incomplete partial sample.`,
      };
    } catch {
      return {
        ok: false,
        message: `Public market data request failed for ${symbol}; local historical archive remains active.`,
      };
    }
  };

  const handleImportMt5Report = async (
    html: string
  ): Promise<{ ok: boolean; message: string }> => {
    try {
      const parsed = await parseMt5ReportViaServer(html);
      if (!parsed.ok) {
        return {
          ok: false,
          message: parsed.error || 'Imported MT5 HTML report failed deal pairing or reconciliation.',
        };
      }
      const setText = generateMt5SetFile(activeStrategy, config, null);
      const [eaSha256, setSha256] = await Promise.all([
        sha256Hex(activeStrategy.code),
        sha256Hex(setText),
      ]);
      const importedRes = buildMt5ResultFromNativeReport(
        activeStrategy,
        activeDataset,
        activeTicks,
        config,
        {
          status: 'executed',
          reason: 'Imported authentic MetaTrader 5 Strategy Tester HTML report.',
          terminalVersion: parsed.summary['Build'] || 'MetaTrader 5 Native Report Import',
          brokerServer: parsed.summary['Company'] || parsed.summary['Broker'] || null,
          eaSha256,
          setSha256,
          verifiedParity: Boolean(parsed.validation?.valid),
          compilation: {
            status: 'compiled',
            ex5Path: 'imported_mt5_report',
            ex5Exists: true,
            mq5Sha256: eaSha256,
            ex5Sha256: null,
            logExcerpt: 'Parsed from uploaded MT5 Strategy Tester HTML report.',
            errors: 0,
            warnings: 0,
          },
          execution: {
            status: 'executed',
            exitCode: 0,
            reportGenerated: true,
          },
          reportValidation: parsed.validation,
          trades: parsed.trades,
          summary: parsed.summary,
        }
      );
      setActiveResult(importedRes);
      setHasUserRunBacktest(true);
      setRecentResults((prev) =>
        [importedRes, ...prev.filter((r) => r.id !== importedRes.id)].slice(0, 15)
      );
      if (firebaseUser?.uid) {
        saveUserBacktest(firebaseUser.uid, importedRes).catch((err) => {
          reportPersistenceFailure(
            'Imported MT5 report',
            err instanceof Error ? err.message : 'Firestore write error'
          );
        });
      }
      return {
        ok: true,
        message: `Imported authentic MT5 report (${parsed.trades.length} paired trades, net=$${importedRes.analytics.netProfit.toFixed(2)}).`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to parse MT5 HTML report.',
      };
    }
  };

  const handleLoadCustomTicks = (
    rawSymbol: string,
    summary: TickValidationSummary,
    provider: string
  ) => {
    const symbol = sanitizeUserDatasetSymbol(rawSymbol);
    if (!symbol) return;

    setCustomTicksMap((prev) => ({ ...prev, [symbol]: summary.ticks }));
    const firstTick = summary.ticks[0];
    const defaultPipSize =
      /JPY/i.test(symbol) || /XAU|BTC|ETH|NAS|US30|SP500/i.test(symbol) ? 0.01 : 0.0001;
    const defaultContractSize = /BTC|ETH|NAS|US30|SP500/i.test(symbol)
      ? 1
      : /XAU/i.test(symbol)
        ? 100
        : 100_000;
    const basePrice = firstTick ? Number(((firstTick.bid + firstTick.ask) / 2).toFixed(5)) : 1.0;

    const existing = datasets.find((d) => d.symbol === symbol);
    const pip = existing?.pipSize || defaultPipSize;
    const avgSpreadPips = Number((summary.spreadAvgPrice / pip).toFixed(2));
    const spreadMinPips = Number((summary.spreadMinPrice / pip).toFixed(2));
    const spreadMaxPips = Number((summary.spreadMaxPrice / pip).toFixed(2));
    const baseDataset: DatasetInfo = existing || {
      symbol,
      name: `${symbol} Uploaded Broker Tick Feed`,
      assetClass: /BTC|ETH|USDT/i.test(symbol)
        ? 'Crypto'
        : /XAU|XAG/i.test(symbol)
          ? 'Commodities'
          : /NAS|US30|SP500|GER/i.test(symbol)
            ? 'Indices'
            : 'Forex',
      provenanceType: 'uploaded',
      quoteProvenance: summary.quoteProvenance || 'authentic_bid_ask',
      storageScope: firebaseUser?.uid ? 'cloud_persisted' : 'session_only',
      isSynthetic: false,
      isIncomplete: summary.isIncomplete,
      provider,
      licenseNote: 'User-uploaded historical Bid/Ask CSV tick archive.',
      tickCount: summary.ticks.length,
      dateFrom: summary.firstTimestampUtc
        ? new Date(summary.firstTimestampUtc).toISOString().slice(0, 10)
        : '2026-09-01',
      dateTo: summary.lastTimestampUtc
        ? new Date(summary.lastTimestampUtc).toISOString().slice(0, 10)
        : '2026-10-15',
      qualityScore: summary.qualityScore,
      gapsDetected: summary.gapsDetected,
      duplicatesRemoved: summary.duplicatesRemoved,
      avgSpreadPips: Number.isFinite(avgSpreadPips) && avgSpreadPips > 0 ? avgSpreadPips : 1.0,
      pipSize: pip,
      contractSize: defaultContractSize,
      basePrice,
      volatility: 0.85,
      instrumentSpec: {
        contractSize: defaultContractSize,
        tickSize: pip / 10,
        tickValue: 1.0,
        pipSize: pip,
        marginLeverage: /BTC|ETH/i.test(symbol) ? 10 : 100,
        stopOutLevelPct: 50,
        swapLongPerLot: -3.5,
        swapShortPerLot: -1.5,
        accountCurrency: 'USD',
        baseCurrency: symbol.slice(0, 3),
        quoteCurrency: symbol.slice(3, 6) || 'USD',
        tripleSwapDay: /BTC|ETH|USDT/i.test(symbol) ? null : 3,
        rolloverHourUtc: 0,
        swapType: 'usd_per_lot',
      },
    };
    const updatedDataset: DatasetInfo = {
      ...baseDataset,
      symbol,
      provider,
      provenanceType: 'uploaded',
      quoteProvenance: summary.quoteProvenance || 'authentic_bid_ask',
      storageScope: firebaseUser?.uid ? 'cloud_persisted' : 'session_only',
      isSynthetic: false,
      isIncomplete: summary.isIncomplete,
      tickCount: summary.ticks.length,
      qualityScore: summary.qualityScore,
      gapsDetected: summary.gapsDetected,
      duplicatesRemoved: summary.duplicatesRemoved,
      missingPeriods: summary.missingPeriods,
      dataQualityReport: buildDataQualitySummary(summary),
      avgSpreadPips:
        Number.isFinite(avgSpreadPips) && avgSpreadPips > 0
          ? avgSpreadPips
          : baseDataset.avgSpreadPips,
      spreadMinPips: Number.isFinite(spreadMinPips) ? spreadMinPips : undefined,
      spreadMaxPips: Number.isFinite(spreadMaxPips) ? spreadMaxPips : undefined,
      dateFrom: summary.firstTimestampUtc
        ? new Date(summary.firstTimestampUtc).toISOString().slice(0, 10)
        : baseDataset.dateFrom,
      dateTo: summary.lastTimestampUtc
        ? new Date(summary.lastTimestampUtc).toISOString().slice(0, 10)
        : baseDataset.dateTo,
    };

    hydratedArchiveWindowsRef.current[symbol] = {
      fromUtc: summary.firstTimestampUtc || 0,
      toUtc: summary.lastTimestampUtc || Date.now(),
    };

    setDatasets((prev) =>
      prev.some((d) => d.symbol === symbol)
        ? prev.map((d) => (d.symbol === symbol ? updatedDataset : d))
        : [...prev, updatedDataset]
    );

    setConfig((prev) => ({
      ...prev,
      symbol,
      provider,
      spreadPips: updatedDataset.avgSpreadPips,
      dateFrom: updatedDataset.dateFrom,
      dateTo: updatedDataset.dateTo,
    }));

    if (firebaseUser?.uid) {
      const uid = firebaseUser.uid;
      void (async () => {
        const cloudRes = await saveUserCloudDataset({
          uid,
          dataset: updatedDataset,
          ticks: summary.ticks,
        });
        let resolvedScope: DatasetInfo['storageScope'] = 'cloud_persisted';
        let cloudErrorNote: string | null = null;
        if (cloudRes.ok && cloudRes.manifest) {
          cloudUserManifestsRef.current[symbol] = cloudRes.manifest;
          cloudUserDatasetsRef.current = [
            cloudRes.manifest.dataset,
            ...cloudUserDatasetsRef.current.filter((d) => d.symbol !== symbol),
          ];
          setCloudUserManifests({ ...cloudUserManifestsRef.current });
        } else {
          resolvedScope = 'browser_cached';
          cloudErrorNote = cloudRes.quotaExceeded
            ? `Cloud Firestore quota exceeded (${cloudRes.committedChunks}/${cloudRes.plannedChunks} chunks committed)`
            : cloudRes.error || 'Cloud dataset upload failed';
        }

        const finalDs: DatasetInfo = {
          ...updatedDataset,
          storageScope: resolvedScope,
          isIncomplete: updatedDataset.isIncomplete || (!cloudRes.ok && cloudRes.committedChunks > 0),
          ...(cloudRes.manifest
            ? {
                cloudChunkCount: cloudRes.manifest.chunkCount,
                cloudSyncedAt: cloudRes.manifest.dataset.cloudSyncedAt,
                cloudFingerprint: cloudRes.manifest.fingerprint,
              }
            : {}),
        };

        const entry: UserDatasetEntry = {
          symbol,
          dataset: finalDs,
          ticks: summary.ticks,
          updatedAt: Date.now(),
        };
        userDatasetEntriesRef.current[symbol] = entry;
        const cacheRes = await saveUserDatasetEntry(uid, entry);
        if (!cacheRes.ok) {
          if (!cloudRes.ok) {
            finalDs.storageScope = 'session_only';
            delete userDatasetEntriesRef.current[symbol];
            reportPersistenceFailure(
              `Cloud and local storage for CSV "${symbol}"`,
              `${cloudErrorNote}; browser IndexedDB: ${cacheRes.error}`
            );
          } else {
            setStorageNotice({
              tone: 'warn',
              text: `Uploaded ${symbol} to Cloud Firestore (${cloudRes.committedChunks} chunks), but local IndexedDB cache failed (${cacheRes.error}).`,
            });
          }
        } else if (!cloudRes.ok) {
          setStorageNotice({
            tone: 'warn',
            text: `Saved ${symbol} to local browser cache only (${cloudErrorNote}). Re-upload after clearing space or reconnecting to sync across devices.`,
          });
        }
        setDatasets((prev) => prev.map((d) => (d.symbol === symbol ? finalDs : d)));
      })();
    } else {
      if (summary.ticks.length > 5000) {
        setStorageNotice({
          tone: 'warn',
          text: `Loaded all ${summary.ticks.length.toLocaleString()} ${symbol} ticks into the active session. Local fallback persists up to 5,000 ticks per symbol; re-upload the full CSV after a reload for complete tick depth.`,
        });
      }

      void persistRequest(
        '/api/market/datasets',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dataset: updatedDataset,
            ticks: summary.ticks.slice(0, 5000),
          }),
        },
        `Market dataset "${symbol}"`
      );
    }
  };

  const handleDeleteDatasetOverride = async (
    rawSymbol: string
  ): Promise<{ ok: boolean; message: string }> => {
    const symbol = rawSymbol.trim().toUpperCase();
    const prevEntry = userDatasetEntriesRef.current[symbol];
    const prevManifest = cloudUserManifestsRef.current[symbol];

    if (firebaseUser?.uid) {
      const [cloudDelRes, localDelRes] = await Promise.all([
        prevManifest || cloudUserManifestsRef.current[sanitizeUserDatasetSymbol(symbol)]
          ? deleteUserCloudDataset(firebaseUser.uid, symbol)
          : Promise.resolve<{ ok: boolean; deletedChunks: number; error?: string }>({
              ok: true,
              deletedChunks: 0,
            }),
        deleteUserDatasetEntry(firebaseUser.uid, symbol),
      ]);

      const localFailed = !localDelRes.ok && localDelRes.errorCode !== 'UNAVAILABLE';
      if (!cloudDelRes.ok || localFailed) {
        const reason = [
          !cloudDelRes.ok ? `cloud: ${cloudDelRes.error}` : '',
          localFailed ? `browser cache: ${localDelRes.error}` : '',
        ]
          .filter(Boolean)
          .join('; ');
        reportPersistenceFailure(`Delete private dataset "${symbol}"`, reason);
        return {
          ok: false,
          message: `Failed to completely delete ${symbol} (${reason}).`,
        };
      }
    } else {
      await persistRequest(
        `/api/market/datasets/${encodeURIComponent(symbol)}`,
        { method: 'DELETE' },
        `Reset dataset "${symbol}"`
      );
    }

    delete userDatasetEntriesRef.current[symbol];
    delete cloudUserManifestsRef.current[symbol];
    delete hydratedArchiveWindowsRef.current[symbol];
    cloudUserDatasetsRef.current = cloudUserDatasetsRef.current.filter(
      (d) => d.symbol.toUpperCase() !== symbol
    );
    setCloudUserManifests({ ...cloudUserManifestsRef.current });

    setCustomTicksMap((prev) => {
      const next = { ...prev };
      delete next[symbol];
      return next;
    });

    const arc = archiveSummaries[symbol];
    const restoreTarget = arc
      ? archiveSummaryToDatasetInfo(arc)
      : PRESET_DATASETS.find((p) => p.symbol === symbol);
    setDatasets((prev) => {
      if (restoreTarget) {
        return prev.map((d) => (d.symbol === symbol ? restoreTarget : d));
      }
      return prev.filter((d) => d.symbol !== symbol);
    });
    if (config.symbol === symbol) {
      const fallback = restoreTarget || PRESET_DATASETS[0];
      setConfig((prev) => ({
        ...prev,
        symbol: fallback.symbol,
        provider: fallback.provider,
        spreadPips: fallback.avgSpreadPips,
        dateFrom: fallback.dateFrom,
        dateTo: fallback.dateTo,
      }));
    }

    return {
      ok: true,
      message: restoreTarget
        ? `Removed private override for ${symbol} and restored baseline feed (${restoreTarget.provider}).`
        : `Deleted private dataset ${symbol}${prevManifest ? ` and all ${prevManifest.chunkCount} cloud chunk(s)` : prevEntry ? ' from local cache' : ''}.`,
    };
  };

  // Map the 3 visual panels from the reference image:
  // Panel 1 (Midnight Dark): Dashboard
  // Panel 2 (Slate-Frost Hybrid): Workspace & Optimisation
  // Panel 3 (Clean Icy-White Light): Strategy Lab, Market Data, Analytics, Admin Archive, Supervisor, Roadmap
  const shellTheme: ShellTheme =
    activeSection === 'dashboard'
      ? 'midnight'
      : activeSection === 'workspace' || activeSection === 'optimisation'
        ? 'frost'
        : 'light';

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#061322] text-slate-200 flex items-center justify-center p-6">
        <div className="text-center space-y-2">
          <div className="text-sm font-bold tracking-wider text-cyan-300">MEVO QUANT LAB</div>
          <div className="text-xs font-mono text-slate-400">Verifying authenticated workspace...</div>
        </div>
      </div>
    );
  }

  if (!firebaseUser || !firebaseUser.emailVerified) {
    return (
      <AuthGate
        authError={authError}
        signedInEmail={firebaseUser && !firebaseUser.emailVerified ? firebaseUser.email : null}
        onSignOut={() => void handleSignOut()}
      />
    );
  }

  return (
    <div
      className={`min-h-screen p-2 sm:p-4 lg:p-5 transition-colors ${
        shellTheme === 'midnight'
          ? 'bg-shell-midnight text-slate-100'
          : shellTheme === 'frost'
            ? 'bg-shell-frost text-slate-900'
            : 'bg-shell-light text-slate-900'
      }`}
    >
      <div
        className={`max-w-[1480px] mx-auto min-h-[calc(100vh-2.5rem)] rounded-2xl overflow-hidden flex flex-col border transition-colors ${
          shellTheme === 'midnight'
            ? 'bg-[#081627]/95 border-cyan-400/20 shadow-[0_24px_70px_-20px_rgba(0,0,0,0.85)]'
            : shellTheme === 'frost'
              ? 'bg-[#EAF1F8] border-white/50 shadow-[0_24px_60px_-20px_rgba(15,23,42,0.4)]'
              : 'bg-[#F5F9FE] border-white shadow-[0_20px_55px_-22px_rgba(15,23,42,0.16)]'
        }`}
      >
        <TopHeader
          theme={shellTheme}
          activeSection={activeSection}
          activeStrategyName={activeStrategy.name}
          activeSymbol={config.symbol}
          activeTimeframe={config.timeframe}
          simulationMode={config.simulationMode}
          modellingMode={config.modellingMode}
          isRunning={isRunning}
          mobileMenuOpen={mobileMenuOpen}
          userProfile={userProfile}
          isAdmin={isAdmin}
          onSelectSection={navigateSection}
          onRunBacktest={() => executeBacktest(undefined, undefined, true)}
          onToggleMobileMenu={() => setMobileMenuOpen((o) => !o)}
          onSignOut={() => void handleSignOut()}
        />

        {storageNotice && (
          <div
            role="status"
            data-testid="storage-notice-banner"
            className={`px-4 py-2 text-xs flex items-center justify-between gap-3 border-b ${
              storageNotice.tone === 'error'
                ? 'bg-rose-950/90 text-rose-100 border-rose-500/40'
                : 'bg-amber-950/90 text-amber-100 border-amber-500/40'
            }`}
          >
            <span>{storageNotice.text}</span>
            <button
              type="button"
              onClick={() => setStorageNotice(null)}
              className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-[11px] font-semibold shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <main className="flex-1 overflow-y-auto">
          <Suspense
            fallback={
              <div className="p-8 text-center text-xs font-mono opacity-70">
                Loading workspace module...
              </div>
            }
          >
          {activeSection === 'dashboard' && (
            <DashboardView
              recentResults={recentResults}
              activeStrategy={activeStrategy}
              importedMode={importedMode}
              config={config}
              datasets={datasets}
              activeResult={activeResult}
              optimisationSummary={optimisationSummary}
              onOpenSection={navigateSection}
              onRunMultiThousandTests={() => {
                setOptimisationAutoRunToken((t) => t + 1);
                navigateSection('optimisation');
              }}
              onSelectResult={(res) => {
                let targetStrat = activeStrategy;
                if (res.config.strategyId !== activeStrategy.id) {
                  const matchedSaved = savedStrategies.find((s) => s.id === res.config.strategyId);
                  const matchedPreset = PRESET_STRATEGIES.find((p) => p.id === res.config.strategyId);
                  const found = matchedSaved || (matchedPreset ? resetStrategyParamsToDefaults(matchedPreset) : null);
                  if (found) {
                    targetStrat = found;
                    setActiveStrategy(found);
                    setImportedMode(Boolean(matchedSaved && !matchedPreset));
                    setOptimisationSummary(userOptimisationsMap[found.id] ?? null);
                  }
                }
                setActiveResult(res);
                setConfig({
                  ...res.config,
                  params: sanitizeParamsToStrategy(targetStrat, res.config.params),
                });
                navigateSection('workspace');
              }}
              onDeleteResult={handleDeleteResult}
              onImportStrategyFile={(name, code) => handleImportStrategyFile(name, code)}
              onLoadTemplate={(templateId) => handleLoadTemplateStrategy(templateId)}
              onQuickLaunchActiveEa={() => {
                const cleanStrat = resetStrategyParamsToDefaults(activeStrategy);
                setActiveStrategy(cleanStrat);
                const nextCfg: BacktestConfig = {
                  ...config,
                  strategyId: cleanStrat.id,
                  strategyName: cleanStrat.name,
                  engine: cleanStrat.engine,
                  params: buildDefaultParamsRecord(cleanStrat),
                };
                setConfig(nextCfg);
                executeBacktest(nextCfg, cleanStrat, true);
              }}
            />
          )}

          {activeSection === 'strategy-lab' && (
            <StrategyLabView
              activeStrategy={activeStrategy}
              savedStrategies={savedStrategies}
              importedMode={importedMode}
              config={config}
              onUpdateStrategy={(updated) => {
                setActiveStrategy(updated);
                persistStrategy(updated);
                setConfig((prev) => ({
                  ...prev,
                  strategyId: updated.id,
                  strategyName: updated.name,
                  engine: updated.engine,
                  params: sanitizeParamsToStrategy(
                    updated,
                    Object.fromEntries(updated.params.map((p) => [p.key, p.value]))
                  ),
                }));
              }}
              onReplaceWithNewStrategy={(created) => activateSingleStrategy(created, true)}
              onImportStrategyFile={(name, code) => handleImportStrategyFile(name, code)}
              onLoadTemplate={(templateId) => handleLoadTemplateStrategy(templateId)}
              onSelectSavedStrategy={handleSelectSavedStrategy}
              onDeleteSavedStrategy={handleDeleteSavedStrategy}
              onImportMt5Report={handleImportMt5Report}
              onLoadAndRunInWorkspace={(updatedStrat) => {
                const target = updatedStrat || activeStrategy;
                setActiveStrategy(target);
                persistStrategy(target);
                const nextCfg: BacktestConfig = {
                  ...config,
                  strategyId: target.id,
                  strategyName: target.name,
                  engine: target.engine,
                  params: sanitizeParamsToStrategy(
                    target,
                    Object.fromEntries(target.params.map((p) => [p.key, p.value]))
                  ),
                };
                setConfig(nextCfg);
                executeBacktest(nextCfg, target, true);
              }}
            />
          )}

          {activeSection === 'workspace' && (
            <WorkspaceView
              activeStrategy={activeStrategy}
              datasets={datasets}
              config={config}
              result={activeResult}
              isRunning={isRunning}
              onUpdateConfig={handleUpdateConfig}
              onUpdateParam={handleUpdateParam}
              onResetParamsToDefaults={handleResetParamsToDefaults}
              onImportStrategyFile={(name, code) =>
                handleImportStrategyFile(name, code, 'workspace')
              }
              onImportMt5Report={handleImportMt5Report}
              onOpenOptimisation={() => {
                setOptimisationAutoRunToken((t) => t + 1);
                navigateSection('optimisation');
              }}
              onRunBacktest={() => executeBacktest()}
            />
          )}

          {activeSection === 'market-data' && (
            <MarketDataView
              datasets={datasets}
              selectedSymbol={config.symbol}
              activeTicks={activeTicks}
              totalLoadedTicks={(customTicksMap[config.symbol] || activeTicks).length}
              activeDateFrom={config.dateFrom}
              activeDateTo={config.dateTo}
              activeTimeframe={config.timeframe}
              archiveSummaries={archiveSummaries}
              cloudUserManifests={cloudUserManifests}
              onSelectSymbol={(symbol) => {
                const ds = datasets.find((d) => d.symbol === symbol);
                const arc = archiveSummaries[symbol];
                const cloudMan = cloudUserManifestsRef.current[symbol];
                const nextFrom = arc
                  ? new Date(Math.max(arc.fromUtc, arc.toUtc - 30 * 86_400_000)).toISOString().slice(0, 10)
                  : ds?.dateFrom || config.dateFrom;
                const nextTo = arc ? new Date(arc.toUtc).toISOString().slice(0, 10) : ds?.dateTo || config.dateTo;

                setConfig((prev) => ({
                  ...prev,
                  symbol,
                  provider: ds?.provider || prev.provider,
                  spreadPips: ds?.avgSpreadPips ?? prev.spreadPips,
                  dateFrom: nextFrom,
                  dateTo: nextTo,
                }));

                if (cloudMan && (!customTicksMap[symbol] || customTicksMap[symbol].length === 0)) {
                  void ensureArchiveTicksForRange(symbol, nextFrom, nextTo);
                }
              }}
              onUpdateDateWindow={(dateFrom, dateTo) => {
                setConfig((prev) => ({ ...prev, dateFrom, dateTo }));
              }}
              onSyncLiveMarket={handleSyncLiveMarket}
              onHydrateArchiveWindow={handleHydrateArchiveWindow}
              onLoadCustomTicks={handleLoadCustomTicks}
              onDeleteDatasetOverride={handleDeleteDatasetOverride}
              onOpenSection={navigateSection}
            />
          )}

          {activeSection === 'optimisation' && (
            <OptimisationView
              strategy={activeStrategy}
              datasets={datasets}
              customTicksMap={customTicksMap}
              config={config}
              savedSummary={optimisationSummary}
              autoRunTrigger={optimisationAutoRunToken}
              onEnsureTicksForRange={ensureArchiveTicksForRange}
              onOptimisationComplete={(optRes) => {
                setOptimisationSummary(optRes);
                setUserOptimisationsMap((prev) => ({ ...prev, [activeStrategy.id]: optRes }));
                if (firebaseUser?.uid) {
                  saveUserOptimisation(firebaseUser.uid, activeStrategy.id, optRes).catch((err) => {
                    reportPersistenceFailure(
                      'Cloud optimisation summary',
                      err instanceof Error ? err.message : 'Firestore write error'
                    );
                  });
                }
              }}
              onUpdateConfig={handleUpdateConfig}
              onApplyParamsToWorkspace={(params, periodOverride) => {
                const ds = periodOverride
                  ? datasets.find((d) => d.symbol === periodOverride.symbol) || activeDataset
                  : activeDataset;
                const cleanParams = sanitizeParamsToStrategy(activeStrategy, params);
                const nextCfg: BacktestConfig = {
                  ...config,
                  ...(periodOverride || {}),
                  provider: ds.provider,
                  spreadPips: ds.avgSpreadPips,
                  params: cleanParams,
                };
                setConfig(nextCfg);
                executeBacktest(nextCfg, activeStrategy, true);
              }}
            />
          )}

          {activeSection === 'analytics' && (
            <AnalyticsView
              result={activeResult}
              strategy={activeStrategy}
              dataset={activeDataset}
              activeTicks={activeTicks}
              preferBenchmarkReport={!hasUserRunBacktest && !hydratedUserResult}
              onImportMt5Report={handleImportMt5Report}
              onGoToWorkspace={() => navigateSection('workspace')}
            />
          )}

          {activeSection === 'admin-archive' && isAdmin && (
            <AdminArchiveView
              adminUid={firebaseUser.uid}
              archives={Object.values(archiveSummaries)}
              onRefreshArchives={refreshCloudArchives}
            />
          )}

          {activeSection === 'supervisor' && isAdmin && (
            <SupervisorView
              activeStrategy={activeStrategy}
              latestBacktest={activeResult}
              optimisationSummary={optimisationSummary}
            />
          )}

          {activeSection === 'roadmap' && isAdmin && (
            <RoadmapView adminUid={firebaseUser.uid} />
          )}
          </Suspense>
        </main>
      </div>
    </div>
  );
}
