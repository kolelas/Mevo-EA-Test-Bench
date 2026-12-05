import type {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  OptimisationRun,
  OptimisationSearchSummary,
  StrategyDefinition,
  TickRecord,
} from '../types/quant';
import { validateDateWindow } from './archiveManagement';

/**
 * Triggers a clean browser download with deferred ObjectURL revocation so large exports
 * do not fail in browsers that resolve anchor clicks asynchronously.
 */
export function downloadTextFile(
  content: string,
  filename: string,
  mime = 'text/plain;charset=utf-8'
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked object URLs
    }
  }, 1000);
}

function escapeCsvFormulaSafe(value: unknown, isNumeric = false): string {
  if (value === null || value === undefined) return '';
  if (isNumeric && typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let s = String(value);
  if (!isNumeric && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function safeIsoTimestamp(ms: number | undefined | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

export function exportReportJson(result: BacktestResult): string {
  const payload = {
    schemaVersion: '1.0',
    exportedAtUtc: new Date().toISOString(),
    backtestId: result.id,
    createdAtUtc: result.createdAt,
    engineVersion: result.engineVersion,
    executionBackend: result.executionBackend,
    executed: result.executed,
    nonExecutionReason: result.nonExecutionReason ?? null,
    datasetProvenance: {
      symbol: result.config.symbol,
      timeframe: result.config.timeframe,
      dateFrom: result.config.dateFrom,
      dateTo: result.config.dateTo,
      provider: result.dataQuality.provider || result.config.provider,
      provenanceType: result.provenanceType,
      quoteProvenance: result.dataQuality.summary?.quoteProvenance ?? null,
      isSyntheticData: result.isSyntheticData,
      fingerprint: result.dataQuality.summary?.fingerprint ?? null,
      totalTicksProcessed: result.dataQuality.totalTicksProcessed,
      validTicksPct: result.dataQuality.validTicksPct,
      gapsDetected: result.dataQuality.gapsDetected,
      duplicatesRemoved: result.dataQuality.duplicatesRemoved,
      isIncomplete: result.dataQuality.isIncomplete,
    },
    config: result.config,
    analytics: {
      netProfit: result.analytics.netProfit,
      netProfitPct: result.analytics.netProfitPct,
      grossProfit: result.analytics.grossProfit,
      grossLoss: result.analytics.grossLoss,
      maxDrawdown: result.analytics.maxDrawdown,
      maxDrawdownPct: result.analytics.maxDrawdownPct,
      winRate: result.analytics.winRate,
      profitFactor: result.analytics.profitFactor,
      totalTrades: result.analytics.totalTrades,
      winningTrades: result.analytics.winningTrades,
      losingTrades: result.analytics.losingTrades,
      expectancy: result.analytics.expectancy,
      sharpeRatio: result.analytics.sharpeRatio,
      sortinoRatio: result.analytics.sortinoRatio,
      totalCommission: result.analytics.totalCommission,
      totalSlippage: result.analytics.totalSlippage,
      totalSpreadCost: result.analytics.totalSpreadCost,
      totalSwapCost: result.analytics.totalSwapCost,
      metricValidity: result.analytics.metricValidity ?? null,
      monthlyReturns: result.analytics.monthlyReturns,
      longPerformance: result.analytics.longPerformance,
      shortPerformance: result.analytics.shortPerformance,
    },
    trades: result.trades.map((t) => ({
      ...t,
      entryTimeUtc: safeIsoTimestamp(t.entryTime),
      exitTimeUtc: safeIsoTimestamp(t.exitTime),
    })),
  };
  return JSON.stringify(payload, null, 2);
}

export function exportOptimisationCsv(
  summary: OptimisationSearchSummary,
  runs: OptimisationRun[],
  sweptKeys: string[],
  fallbackContext?: {
    strategyName?: string;
    symbol?: string;
    timeframe?: string;
    dateFrom?: string;
    dateTo?: string;
    provider?: string;
    provenanceType?: string;
    isSyntheticData?: boolean;
    datasetFingerprint?: string;
  }
): string {
  const strategyName = summary.strategyName ?? fallbackContext?.strategyName ?? '';
  const symbol = summary.symbol ?? fallbackContext?.symbol ?? '';
  const timeframe = summary.timeframe ?? fallbackContext?.timeframe ?? '';
  const dateFrom = summary.dateFrom ?? fallbackContext?.dateFrom ?? '';
  const dateTo = summary.dateTo ?? fallbackContext?.dateTo ?? '';
  const provider = summary.provider ?? fallbackContext?.provider ?? '';
  const provenanceType = summary.provenanceType ?? fallbackContext?.provenanceType ?? '';
  const isSynthetic =
    summary.isSyntheticData ?? fallbackContext?.isSyntheticData ?? false;
  const fingerprint =
    summary.datasetFingerprint ?? fallbackContext?.datasetFingerprint ?? '';

  const testRunId = summary.testRunId ?? '';
  const loopStatus = summary.loopStatus ?? '';
  const appVersion = summary.appVersion ?? '';
  const datasetId =
    summary.datasetId ?? (symbol && provider ? `${symbol.toUpperCase()}::${provider}` : '');
  const datasetVersion = summary.datasetVersion ?? fingerprint;

  const headers = [
    'rank',
    'pass_number',
    'profit_to_dd',
    ...sweptKeys,
    'trades',
    'win_rate_pct',
    'profit_factor',
    'sharpe_ratio',
    'dsr',
    'max_dd_usd',
    'max_dd_pct',
    'net_profit_usd',
    'config_id',
    'config_fingerprint',
    'test_run_id',
    'loop_status',
    'run_status',
    'app_version',
    'dataset_id',
    'dataset_version',
    'strategy',
    'symbol',
    'timeframe',
    'date_from',
    'date_to',
    'algorithm',
    'criterion',
    'provider',
    'provenance',
    'is_synthetic',
    'dataset_fingerprint',
    'executed_at_utc',
  ];

  const rows = runs.map((r, i) =>
    [
      i + 1,
      r.passNumber,
      Number.isFinite(r.profitToDrawdownRatio) ? r.profitToDrawdownRatio.toFixed(3) : '0.000',
      ...sweptKeys.map((k) => r.params[k] ?? ''),
      r.totalTrades,
      Number.isFinite(r.winRate) ? r.winRate.toFixed(2) : '0.00',
      Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(3) : '0.000',
      Number.isFinite(r.sharpeRatio) ? r.sharpeRatio.toFixed(3) : '0.000',
      r.deflatedSharpeRatio !== undefined && Number.isFinite(r.deflatedSharpeRatio)
        ? r.deflatedSharpeRatio.toFixed(3)
        : '',
      Number.isFinite(r.maxDrawdown) ? r.maxDrawdown.toFixed(2) : '0.00',
      Number.isFinite(r.maxDrawdownPct) ? r.maxDrawdownPct.toFixed(2) : '0.00',
      Number.isFinite(r.netProfit) ? r.netProfit.toFixed(2) : '0.00',
      r.configId ?? r.configFingerprint ?? '',
      r.configFingerprint ?? '',
      r.testRunId ?? testRunId,
      loopStatus,
      r.status ?? 'completed',
      r.appVersion ?? appVersion,
      r.datasetId ?? datasetId,
      r.datasetVersion ?? datasetVersion,
      strategyName,
      symbol,
      timeframe,
      dateFrom,
      dateTo,
      summary.algorithm,
      summary.criterion,
      provider,
      provenanceType,
      isSynthetic ? 'true' : 'false',
      fingerprint,
      r.executedAtUtc ?? summary.createdAt ?? '',
    ]
      .map((cell, colIdx) => {
        const isNumeric =
          colIdx <= 2 ||
          (colIdx >= 3 + sweptKeys.length && colIdx <= 10 + sweptKeys.length);
        return escapeCsvFormulaSafe(cell, isNumeric);
      })
      .join(',')
  );

  return [headers.join(','), ...rows].join('\n');
}

export function exportOptimisationJson(
  summary: OptimisationSearchSummary,
  runs?: OptimisationRun[]
): string {
  const payload = {
    schemaVersion: '1.1',
    exportedAtUtc: new Date().toISOString(),
    traceability: {
      testRunId: summary.testRunId ?? null,
      loopStatus: summary.loopStatus ?? null,
      terminationReason: summary.terminationReason ?? null,
      appVersion: summary.appVersion ?? null,
      strategyId: summary.strategyId ?? null,
      strategyName: summary.strategyName ?? null,
      symbol: summary.symbol ?? null,
      timeframe: summary.timeframe ?? null,
      dateFrom: summary.dateFrom ?? null,
      dateTo: summary.dateTo ?? null,
      initialCapital: summary.initialCapital ?? null,
      modellingMode: summary.modellingMode ?? null,
      datasetId: summary.datasetId ?? null,
      datasetVersion: summary.datasetVersion ?? null,
      provider: summary.provider ?? null,
      provenanceType: summary.provenanceType ?? null,
      quoteProvenance: summary.quoteProvenance ?? null,
      isSyntheticData: summary.isSyntheticData ?? null,
      datasetFingerprint: summary.datasetFingerprint ?? null,
      createdAtUtc: summary.createdAt ?? null,
    },
    algorithm: summary.algorithm,
    criterion: summary.criterion,
    totalConfigurationSpace: summary.totalConfigurationSpace ?? summary.totalPlanned,
    remainingCombinations: summary.remainingCombinations ?? 0,
    totalPlanned: summary.totalPlanned,
    totalExecuted: summary.totalExecuted,
    profitableCount: summary.profitableCount,
    stoppedEarly: summary.stoppedEarly,
    foundProfitable: summary.foundProfitable,
    pboEstimatePct: summary.pboEstimatePct ?? null,
    elapsedMs: summary.elapsedMs,
    top10ByProfitToDrawdown: summary.top10ByProfitToDrawdown,
    runs: runs ?? summary.runs,
  };
  return JSON.stringify(payload, null, 2);
}

export interface BacktestInputValidation {
  valid: boolean;
  error?: string;
  warnings: string[];
}

export function validateBacktestInputs(
  strategy: StrategyDefinition | null | undefined,
  dataset: DatasetInfo | null | undefined,
  ticks: TickRecord[],
  config: BacktestConfig
): BacktestInputValidation {
  const warnings: string[] = [];

  if (!strategy) {
    return { valid: false, error: 'No strategy selected for backtesting.', warnings };
  }
  if (!strategy.code || strategy.code.trim().length === 0) {
    return { valid: false, error: `Strategy "${strategy.name}" has empty source code.`, warnings };
  }
  if (!strategy.compiledValid) {
    const firstErr = strategy.diagnostics.find((d) => d.severity === 'error');
    return {
      valid: false,
      error: firstErr
        ? `Strategy "${strategy.name}" has compile errors (line ${firstErr.line}: ${firstErr.message}). Fix and recompile in Strategy Lab before testing.`
        : `Strategy "${strategy.name}" has unresolved compilation errors.`,
      warnings,
    };
  }
  if (!dataset) {
    return { valid: false, error: `Dataset "${config.symbol}" was not found.`, warnings };
  }

  const dateCheck = validateDateWindow(config.dateFrom, config.dateTo);
  if (!dateCheck.valid) {
    return { valid: false, error: dateCheck.error || 'Invalid backtest date window.', warnings };
  }

  if (!Number.isFinite(config.initialCapital) || config.initialCapital < 100) {
    return {
      valid: false,
      error: 'Initial capital must be at least $100.',
      warnings,
    };
  }
  if (!Number.isFinite(config.lotSize) || config.lotSize <= 0 || config.lotSize > 1000) {
    return {
      valid: false,
      error: 'Lot size must be greater than 0 and at most 1,000 lots.',
      warnings,
    };
  }
  if (!Number.isFinite(config.spreadPips) || config.spreadPips < 0) {
    return { valid: false, error: 'Spread (pips) cannot be negative.', warnings };
  }
  if (!Number.isFinite(config.commissionPerLot) || config.commissionPerLot < 0) {
    return { valid: false, error: 'Commission per lot cannot be negative.', warnings };
  }
  if (!Number.isFinite(config.slippagePips) || config.slippagePips < 0) {
    return { valid: false, error: 'Slippage (pips) cannot be negative.', warnings };
  }

  if (!dataset.isSynthetic && ticks.length === 0) {
    return {
      valid: false,
      error: `No real or uploaded ticks found for ${dataset.symbol} (${dataset.provider}) inside ${config.dateFrom} → ${config.dateTo}. Adjust the date range, hydrate the cloud archive window, or upload a CSV dataset.`,
      warnings,
    };
  }

  if (dataset.isSynthetic) {
    warnings.push('Synthetic simulator dataset selected.');
  }

  return { valid: true, warnings };
}

export function doesOptimisationMatchContext(
  summary: OptimisationSearchSummary | null | undefined,
  strategyId?: string,
  symbol?: string,
  timeframe?: string
): boolean {
  if (!summary) return false;
  if (summary.strategyId && strategyId && summary.strategyId !== strategyId) return false;
  if (summary.symbol && symbol && summary.symbol.toUpperCase() !== symbol.toUpperCase()) return false;
  if (summary.timeframe && timeframe && summary.timeframe !== timeframe) return false;
  return true;
}
