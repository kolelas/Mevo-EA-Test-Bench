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
import { generateHistoricalTicks } from './engine/marketData';
import { runBacktest } from './engine/backtestEngine';
import { sanitizeParamsToStrategy } from './engine/genericOptimiser';
import {
  buildDefaultParamsRecord,
  parseImportedStrategyFile,
  resetStrategyParamsToDefaults,
} from './engine/strategyImport';
import { modellingToSimulationMode, resolveModellingMode } from './engine/mt5Bridge';
import { TopHeader, ShellTheme } from './components/TopHeader';
import { DashboardView } from './components/DashboardView';
import { StrategyLabView } from './components/StrategyLabView';
import { WorkspaceView } from './components/WorkspaceView';
import { MarketDataView } from './components/MarketDataView';
import { OptimisationView } from './components/OptimisationView';
import { AnalyticsView } from './components/AnalyticsView';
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
        const res = runBacktest(targetStrat, targetDataset, targetTicks, targetConfig);
        setActiveResult(res);
        setHasUserRunBacktest(true);
        setRecentResults((prev) => [res, ...prev.filter((r) => r.id !== res.id)].slice(0, 15));
        if (navigateToWorkspace) {
          setActiveSection('workspace');
        }
        fetch('/api/backtests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(res),
        }).catch(() => {});
      } finally {
        setIsRunning(false);
      }
    },
    [config, activeStrategy, datasets, activeDataset, customTicksMap]
  );

  // Bootstrap initial ledger strictly for the active EA
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const resp = await fetch('/api/backtests');
        if (resp.ok) {
          const data = await resp.json();
          if (!cancelled && Array.isArray(data.items)) {
            const matching = (data.items as BacktestResult[]).filter(
              (item) => item.config?.strategyId === initialEa.id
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
        const initialRes = runBacktest(initialEa, defaultDataset, initialTicks, {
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
          params: buildDefaultParamsRecord(initialEa),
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
      fetch('/api/backtests', { method: 'DELETE' }).catch(() => {});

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
    []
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
    try {
      const resp = await fetch(
        `/api/market/live-klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=300`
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
      setDatasets((prev) =>
        prev.map((d) =>
          d.symbol === symbol
            ? {
                ...d,
                provider: data.provider,
                tickCount: data.tickCount,
                isLiveSynced: true,
              }
            : d
        )
      );
      if (config.symbol === symbol) {
        setConfig((prev) => ({ ...prev, provider: data.provider }));
      }
      return {
        ok: true,
        message: `Synced ${data.barCount} real public bars (${data.tickCount} normalized Bid/Ask ticks) from ${data.provider}.`,
      };
    } catch {
      return {
        ok: false,
        message: `Public market data request failed for ${symbol}; local historical archive remains active.`,
      };
    }
  };

  const handleLoadCustomTicks = (
    symbol: string,
    ticks: TickRecord[],
    provider: string,
    qualityScore: number
  ) => {
    setCustomTicksMap((prev) => ({ ...prev, [symbol]: ticks }));
    setDatasets((prev) =>
      prev.map((d) =>
        d.symbol === symbol
          ? {
              ...d,
              provider,
              tickCount: ticks.length,
              qualityScore,
            }
          : d
      )
    );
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
              onLoadAndRunInWorkspace={(updatedStrat) => {
                const target = updatedStrat || activeStrategy;
                setActiveStrategy(target);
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
              onOptimisationComplete={setOptimisationSummary}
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
              preferBenchmarkReport={!hasUserRunBacktest}
              onGoToWorkspace={() => setActiveSection('workspace')}
            />
          )}

          {activeSection === 'roadmap' && <RoadmapView />}
        </main>
      </div>
    </div>
  );
}
