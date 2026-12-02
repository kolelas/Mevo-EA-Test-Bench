import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppSection,
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  OptimisationSearchSummary,
  StrategyDefinition,
  StrategyParamValue,
  TickRecord,
} from './types/quant';
import { PRESET_DATASETS, PRESET_STRATEGIES } from './engine/presets';
import { buildDataQualitySummary, generateHistoricalTicks, TickValidationSummary } from './engine/marketData';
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
import { TopHeader, ShellTheme } from './components/TopHeader';
import { DashboardView } from './components/DashboardView';
import { StrategyLabView } from './components/StrategyLabView';
import { WorkspaceView } from './components/WorkspaceView';
import { MarketDataView } from './components/MarketDataView';
import { OptimisationView } from './components/OptimisationView';
import { AnalyticsView } from './components/AnalyticsView';
import { SupervisorView } from './components/SupervisorView';
import { RoadmapView } from './components/RoadmapView';

export default function App() {
  const initialSection: AppSection = useMemo(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('autostart') === '1') return 'workspace';
      const sec = params.get('section') as AppSection | null;
      if (sec) return sec;
    }
    return 'dashboard';
  }, []);

  const [activeSection, setActiveSection] = useState<AppSection>(initialSection);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Strictly ONE active EA in the workbench; no other active scripts exist alongside it
  const initialEa = useMemo(() => resetStrategyParamsToDefaults(PRESET_STRATEGIES[0]), []);
  const [activeStrategy, setActiveStrategy] = useState<StrategyDefinition>(initialEa);
  const [importedMode, setImportedMode] = useState(false);

  const [datasets, setDatasets] = useState<DatasetInfo[]>(PRESET_DATASETS);
  const [customTicksMap, setCustomTicksMap] = useState<Record<string, TickRecord[]>>({});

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
  const [optimisationSummary, setOptimisationSummary] =
    useState<OptimisationSearchSummary | null>(null);
  const [optimisationAutoRunToken, setOptimisationAutoRunToken] = useState(0);
  const [hasUserRunBacktest, setHasUserRunBacktest] = useState(false);
  const [isRunning, setIsRunning] = useState(false);

  const activeDataset = useMemo(
    () => datasets.find((d) => d.symbol === config.symbol) || datasets[0],
    [datasets, config.symbol]
  );

  const activeTicks = useMemo(() => {
    const custom = customTicksMap[activeDataset.symbol];
    if (custom && custom.length > 0) return custom;
    return generateHistoricalTicks(activeDataset, config.dateFrom, config.dateTo);
  }, [customTicksMap, activeDataset, config.dateFrom, config.dateTo]);

  const executeBacktest = useCallback(
    async (
      overrideConfig?: BacktestConfig,
      overrideStrategy?: StrategyDefinition,
      navigateToWorkspace = false
    ) => {
      const targetStrat = overrideStrategy || activeStrategy;
      const baseCfg = overrideConfig || config;
      const targetConfig: BacktestConfig = {
        ...baseCfg,
        strategyId: targetStrat.id,
        strategyName: targetStrat.name,
        engine: targetStrat.engine,
        params: sanitizeParamsToStrategy(targetStrat, baseCfg.params),
      };
      const targetDataset =
        datasets.find((d) => d.symbol === targetConfig.symbol) || activeDataset;
      const targetTicks =
        customTicksMap[targetDataset.symbol] ||
        generateHistoricalTicks(targetDataset, targetConfig.dateFrom, targetConfig.dateTo);

      setIsRunning(true);
      try {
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
              setActiveSection('workspace');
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
          setActiveSection('workspace');
        }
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
        fetch('/api/backtests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(persistPayload),
        }).catch(() => {});
      } finally {
        setIsRunning(false);
      }
    },
    [config, activeStrategy, datasets, activeDataset, customTicksMap]
  );

  // Bootstrap active strategy, custom market datasets, optimisation summaries, and backtest ledger
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let resolvedEa = initialEa;
      try {
        const stratResp = await fetch('/api/strategies');
        if (stratResp.ok) {
          const stratData = (await stratResp.json()) as {
            activeStrategyId?: string | null;
            items?: StrategyDefinition[];
          };
          if (!cancelled && Array.isArray(stratData.items) && stratData.items.length > 0) {
            const match =
              (stratData.activeStrategyId &&
                stratData.items.find((s) => s.id === stratData.activeStrategyId)) ||
              stratData.items[0];
            if (match && match.code) {
              resolvedEa = match;
              const isPreset = PRESET_STRATEGIES.some((p) => p.id === match.id);
              setActiveStrategy(match);
              setImportedMode(!isPreset);
              setConfig((prev) => ({
                ...prev,
                strategyId: match.id,
                strategyName: match.name,
                engine: match.engine,
                params: sanitizeParamsToStrategy(
                  match,
                  Object.fromEntries((match.params || []).map((p) => [p.key, p.value]))
                ),
              }));
            }
          }
        }
      } catch {
        // Ignore non-fatal strategy hydration failure
      }

      try {
        const dsResp = await fetch('/api/market/datasets');
        if (dsResp.ok) {
          const dsData = (await dsResp.json()) as {
            items?: { dataset: DatasetInfo; ticks: TickRecord[] }[];
          };
          if (!cancelled && Array.isArray(dsData.items) && dsData.items.length > 0) {
            const nextTickMap: Record<string, TickRecord[]> = {};
            const restoredBySymbol = new Map<string, DatasetInfo>();
            for (const entry of dsData.items) {
              if (entry?.dataset?.symbol) {
                restoredBySymbol.set(entry.dataset.symbol, entry.dataset);
                if (Array.isArray(entry.ticks) && entry.ticks.length > 0) {
                  nextTickMap[entry.dataset.symbol] = entry.ticks;
                }
              }
            }
            if (Object.keys(nextTickMap).length > 0) {
              setCustomTicksMap((prev) => ({ ...prev, ...nextTickMap }));
            }
            if (restoredBySymbol.size > 0) {
              setDatasets((prev) =>
                prev.map((d) => restoredBySymbol.get(d.symbol) ?? d)
              );
            }
          }
        }
      } catch {
        // Ignore non-fatal dataset hydration failure
      }

      try {
        const optResp = await fetch('/api/optimisations');
        if (optResp.ok) {
          const optData = (await optResp.json()) as {
            byStrategy?: Record<string, OptimisationSearchSummary>;
          };
          const savedOpt = optData?.byStrategy?.[resolvedEa.id];
          if (!cancelled && savedOpt) {
            setOptimisationSummary(savedOpt);
          }
        }
      } catch {
        // Ignore non-fatal optimisation hydration failure
      }

      try {
        const resp = await fetch('/api/backtests');
        if (resp.ok) {
          const data = await resp.json();
          if (!cancelled && Array.isArray(data.items)) {
            const matching = (data.items as BacktestResult[]).filter(
              (item) => item.config?.strategyId === resolvedEa.id
            );
            if (matching.length > 0) {
              setRecentResults(matching);
              setActiveResult(matching[0]);
              return;
            }
          }
        }
      } catch {
        // Fallback to local seed backtest for the active EA
      }
      if (!cancelled) {
        const initialTicks = generateHistoricalTicks(
          defaultDataset,
          '2026-09-01',
          '2026-10-10'
        );
        const initialRes = runBacktest(resolvedEa, defaultDataset, initialTicks, {
          strategyId: resolvedEa.id,
          strategyName: resolvedEa.name,
          engine: resolvedEa.engine,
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
          params: buildDefaultParamsRecord(resolvedEa),
        });
        setActiveResult(initialRes);
        setRecentResults([initialRes]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [defaultDataset, initialEa]);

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

  const persistStrategy = useCallback((strat: StrategyDefinition) => {
    fetch('/api/strategies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: strat, setActive: true }),
    }).catch(() => {});
  }, []);

  const activateSingleStrategy = useCallback(
    (nextStrategy: StrategyDefinition, isImported: boolean, navigateTo?: AppSection) => {
      const cleanStrat = resetStrategyParamsToDefaults(nextStrategy);
      // Immediately replace the single active EA and forget all prior tests/scripts
      setActiveStrategy(cleanStrat);
      setImportedMode(isImported);
      setActiveResult(null);
      setRecentResults([]);
      setOptimisationSummary(null);
      setOptimisationAutoRunToken(0);
      persistStrategy(cleanStrat);
      fetch('/api/backtests', {
        method: 'DELETE',
        headers: { 'X-Confirm-Destructive': 'true' },
      }).catch(() => {});

      setConfig((prev) => ({
        ...prev,
        strategyId: cleanStrat.id,
        strategyName: cleanStrat.name,
        engine: cleanStrat.engine,
        params: buildDefaultParamsRecord(cleanStrat),
      }));

      if (navigateTo) {
        setActiveSection(navigateTo);
      }
      return cleanStrat;
    },
    [persistStrategy]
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
      activateSingleStrategy({ ...found }, false, navigateTo);
    },
    [activateSingleStrategy]
  );

  const handleDeleteResult = (id: string) => {
    setRecentResults((prev) => prev.filter((r) => r.id !== id));
    if (activeResult?.id === id) {
      setActiveResult((prev) => (prev?.id === id ? null : prev));
    }
    fetch(`/api/backtests/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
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

      setCustomTicksMap((prev) => ({ ...prev, [symbol]: data.ticks }));
      let persistedDataset: DatasetInfo | null = null;
      setDatasets((prev) =>
        prev.map((d) => {
          if (d.symbol !== symbol) return d;
          const updated: DatasetInfo = {
            ...d,
            provider: data.provider,
            provenanceType: data.provenanceType || 'downloaded',
            isSynthetic: Boolean(data.isSynthetic),
            isIncomplete: data.isIncomplete ?? true,
            tickCount: data.tickCount,
            qualityScore: data.validation?.qualityScore ?? 100,
            gapsDetected: data.validation?.gapsDetected ?? 0,
            duplicatesRemoved: data.validation?.duplicatesRemoved ?? 0,
            missingPeriods: data.validation?.missingPeriods ?? [],
            dataQualityReport:
              data.validation && typeof data.validation.recordsReceived === 'number'
                ? {
                    datasetSource: data.provider,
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
                    fingerprint: data.validation.fingerprint || 'LIVE',
                    validatedAtUtc: data.validation.validatedAtUtc || new Date().toISOString(),
                  }
                : undefined,
            spreadMinPips: data.validation?.spreadMinPips,
            spreadMaxPips: data.validation?.spreadMaxPips,
            avgSpreadPips: data.validation?.avgSpreadPips ?? d.avgSpreadPips,
            isLiveSynced: true,
          };
          persistedDataset = updated;
          return updated;
        })
      );
      if (persistedDataset) {
        fetch('/api/market/datasets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dataset: persistedDataset,
            ticks: (data.ticks as TickRecord[]).slice(-5000),
          }),
        }).catch(() => {});
      }
      if (config.symbol === symbol) {
        setConfig((prev) => ({
          ...prev,
          provider: data.provider,
          spreadPips: data.validation?.avgSpreadPips ?? prev.spreadPips,
        }));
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
      const persistCopy: BacktestResult =
        importedRes.bars.length > 1500
          ? {
              ...importedRes,
              bars: importedRes.bars.slice(-1500),
              equityCurve: importedRes.equityCurve.slice(-1500),
            }
          : importedRes;
      fetch('/api/backtests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(persistCopy),
      }).catch(() => {});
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
    symbol: string,
    summary: TickValidationSummary,
    provider: string
  ) => {
    setCustomTicksMap((prev) => ({ ...prev, [symbol]: summary.ticks }));
    let persistedDataset: DatasetInfo | null = null;
    setDatasets((prev) =>
      prev.map((d) => {
        if (d.symbol !== symbol) return d;
        const pip = d.pipSize || 0.0001;
        const avgSpreadPips = Number((summary.spreadAvgPrice / pip).toFixed(2));
        const spreadMinPips = Number((summary.spreadMinPrice / pip).toFixed(2));
        const spreadMaxPips = Number((summary.spreadMaxPrice / pip).toFixed(2));
        const updated: DatasetInfo = {
          ...d,
          provider,
          provenanceType: 'uploaded',
          isSynthetic: false,
          isIncomplete: summary.isIncomplete,
          tickCount: summary.ticks.length,
          qualityScore: summary.qualityScore,
          gapsDetected: summary.gapsDetected,
          duplicatesRemoved: summary.duplicatesRemoved,
          missingPeriods: summary.missingPeriods,
          dataQualityReport: buildDataQualitySummary(summary),
          avgSpreadPips: Number.isFinite(avgSpreadPips) && avgSpreadPips > 0 ? avgSpreadPips : d.avgSpreadPips,
          spreadMinPips: Number.isFinite(spreadMinPips) ? spreadMinPips : undefined,
          spreadMaxPips: Number.isFinite(spreadMaxPips) ? spreadMaxPips : undefined,
          dateFrom: summary.firstTimestampUtc
            ? new Date(summary.firstTimestampUtc).toISOString().slice(0, 10)
            : d.dateFrom,
          dateTo: summary.lastTimestampUtc
            ? new Date(summary.lastTimestampUtc).toISOString().slice(0, 10)
            : d.dateTo,
        };
        persistedDataset = updated;
        return updated;
      })
    );
    if (persistedDataset) {
      fetch('/api/market/datasets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dataset: persistedDataset,
          ticks: summary.ticks.slice(0, 5000),
        }),
      }).catch(() => {});
    }
    if (config.symbol === symbol) {
      setConfig((prev) => ({ ...prev, provider }));
    }
  };

  // Map the 3 visual panels from the reference image:
  // Panel 1 (Midnight Dark): Dashboard
  // Panel 2 (Slate-Frost Hybrid): Workspace & Optimisation
  // Panel 3 (Clean Icy-White Light): Strategy Lab, Market Data, Analytics, Roadmap
  const shellTheme: ShellTheme =
    activeSection === 'dashboard'
      ? 'midnight'
      : activeSection === 'workspace' || activeSection === 'optimisation'
        ? 'frost'
        : 'light';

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
          onSelectSection={setActiveSection}
          onRunBacktest={() => executeBacktest(undefined, undefined, true)}
          onToggleMobileMenu={() => setMobileMenuOpen((o) => !o)}
        />

        <main className="flex-1 overflow-y-auto">
          {activeSection === 'dashboard' && (
            <DashboardView
              recentResults={recentResults}
              activeStrategy={activeStrategy}
              importedMode={importedMode}
              config={config}
              datasets={datasets}
              activeResult={activeResult}
              optimisationSummary={optimisationSummary}
              onOpenSection={setActiveSection}
              onRunMultiThousandTests={() => {
                setOptimisationAutoRunToken((t) => t + 1);
                setActiveSection('optimisation');
              }}
              onSelectResult={(res) => {
                setActiveResult(res);
                setConfig({
                  ...res.config,
                  params: sanitizeParamsToStrategy(activeStrategy, res.config.params),
                });
                setActiveSection('workspace');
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
                setActiveSection('optimisation');
              }}
              onRunBacktest={() => executeBacktest()}
            />
          )}

          {activeSection === 'market-data' && (
            <MarketDataView
              datasets={datasets}
              selectedSymbol={config.symbol}
              activeTicks={activeTicks}
              onSelectSymbol={(symbol) => {
                const ds = datasets.find((d) => d.symbol === symbol);
                setConfig((prev) => ({
                  ...prev,
                  symbol,
                  provider: ds?.provider || prev.provider,
                  spreadPips: ds?.avgSpreadPips ?? prev.spreadPips,
                }));
              }}
              onSyncLiveMarket={handleSyncLiveMarket}
              onLoadCustomTicks={handleLoadCustomTicks}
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
              onOptimisationComplete={(optRes) => {
                setOptimisationSummary(optRes);
                fetch('/api/optimisations', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    strategyId: activeStrategy.id,
                    summary: {
                      ...optRes,
                      runs: optRes.runs.slice(0, 150),
                    },
                  }),
                }).catch(() => {});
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
              preferBenchmarkReport={!hasUserRunBacktest}
              onGoToWorkspace={() => setActiveSection('workspace')}
            />
          )}

          {activeSection === 'supervisor' && (
            <SupervisorView
              activeStrategy={activeStrategy}
              latestBacktest={activeResult}
              optimisationSummary={optimisationSummary}
            />
          )}

          {activeSection === 'roadmap' && <RoadmapView />}
        </main>
      </div>
    </div>
  );
}
