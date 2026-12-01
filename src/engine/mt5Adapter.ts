import {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  EquityPoint,
  Mt5ExecutionResponse,
  Mt5TerminalStatus,
  StrategyDefinition,
  TickRecord,
} from '../types/quant';
import { TIMEFRAME_MS, aggregateTicksToBars } from './marketData';
import { computeBacktestAnalytics } from './backtestEngine';
import {
  Mt5PairingStatus,
  buildNotConnectedMt5PairingStatus,
  validateMt5BridgeResponseEnvelope,
} from './mt5BridgeContract';

export async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
}

export async function fetchMt5TerminalStatus(): Promise<
  Mt5TerminalStatus & { pairing?: Mt5PairingStatus }
> {
  try {
    const resp = await fetch('/api/mt5/status');
    if (!resp.ok) {
      return {
        available: false,
        platform: 'unknown',
        terminalPath: null,
        metaEditorPath: null,
        terminalVersion: null,
        reason: `MT5 status endpoint returned HTTP ${resp.status}.`,
        pairing: buildNotConnectedMt5PairingStatus({
          platform: 'linux',
          localPathConfigured: false,
          pairingSecretConfigured: false,
        }),
      };
    }
    return (await resp.json()) as Mt5TerminalStatus & { pairing?: Mt5PairingStatus };
  } catch {
    return {
      available: false,
      platform: 'browser',
      terminalPath: null,
      metaEditorPath: null,
      terminalVersion: null,
      reason: 'Unable to query server MT5 execution adapter.',
      pairing: buildNotConnectedMt5PairingStatus({
        platform: 'linux',
        localPathConfigured: false,
        pairingSecretConfigured: false,
      }),
    };
  }
}

export async function executeMt5ViaAdapter(
  strategy: StrategyDefinition,
  config: BacktestConfig,
  setFileText: string
): Promise<Mt5ExecutionResponse> {
  const eaSha256 = await sha256Hex(strategy.code);
  const setSha256 = await sha256Hex(setFileText);

  try {
    const resp = await fetch('/api/mt5/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategyId: strategy.id,
        strategyName: strategy.name,
        code: strategy.code,
        setFileText,
        eaSha256,
        setSha256,
        config,
      }),
    });
    const data = (await resp.json()) as Mt5ExecutionResponse;
    const normalized: Mt5ExecutionResponse = {
      ...data,
      eaSha256: data.eaSha256 || eaSha256,
      setSha256: data.setSha256 || setSha256,
    };

    if (normalized.status === 'executed') {
      const envelopeCheck = validateMt5BridgeResponseEnvelope(normalized);
      if (!envelopeCheck.valid || !normalized.verifiedParity) {
        const parityErrors = !normalized.verifiedParity
          ? ['EX5/MQ5 parity verification failed or was not confirmed.']
          : [];
        return {
          ...normalized,
          status: 'failed',
          verifiedParity: false,
          reason: `MT5 verification rejected: ${[...envelopeCheck.errors, ...parityErrors].join(' ')}`,
          trades: [],
        };
      }
    }

    return normalized;
  } catch (err) {
    return {
      status: 'not_performed',
      reason:
        err instanceof Error
          ? err.message
          : 'Failed to reach local MT5 Strategy Tester execution adapter.',
      terminalVersion: null,
      brokerServer: null,
      eaSha256,
      setSha256,
      verifiedParity: false,
      compilation: {
        status: 'not_run',
        ex5Path: null,
        ex5Exists: false,
        mq5Sha256: eaSha256,
        ex5Sha256: null,
        logExcerpt: '',
        errors: 0,
        warnings: 0,
      },
      execution: {
        status: 'not_performed',
        exitCode: null,
        reportGenerated: false,
      },
      trades: [],
      summary: {},
    };
  }
}

export async function parseMt5ReportViaServer(reportHtml: string): Promise<{
  ok: boolean;
  error?: string;
  trades: Mt5ExecutionResponse['trades'];
  summary: Record<string, string>;
  validation?: Mt5ExecutionResponse['reportValidation'];
}> {
  const resp = await fetch('/api/mt5/parse-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reportHtml }),
  });
  const payload = (await resp.json()) as {
    error?: string;
    trades?: Mt5ExecutionResponse['trades'];
    summary?: Record<string, string>;
    validation?: Mt5ExecutionResponse['reportValidation'];
  };
  if (!resp.ok) {
    return {
      ok: false,
      error: payload.error || `Report parsing failed (HTTP ${resp.status}).`,
      trades: [],
      summary: {},
    };
  }
  return {
    ok: Boolean(payload.validation?.valid),
    error: payload.validation?.valid
      ? undefined
      : payload.validation?.errors?.join(' ') || 'Imported MT5 report failed validation.',
    trades: payload.trades || [],
    summary: payload.summary || {},
    validation: payload.validation,
  };
}

function parseDepositFromSummary(summary: Record<string, string>, fallback: number): number {
  const raw = summary['Initial Deposit'] || summary['Deposit'] || '';
  const cleaned = raw.replace(/\u00A0/g, '').replace(/\s+/g, '').replace(/,/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Builds a BacktestResult strictly from authentic native MT5 Strategy Tester report output.
 * Never runs or substitutes the TypeScript indicator/strategy simulator.
 */
export function buildMt5ResultFromNativeReport(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  config: BacktestConfig,
  adapterResp: Mt5ExecutionResponse
): BacktestResult {
  const nowIso = new Date().toISOString();
  const initialDeposit = parseDepositFromSummary(adapterResp.summary || {}, config.initialCapital);
  const trades = [...(adapterResp.trades || [])].sort((a, b) => a.exitTime - b.exitTime);
  const bars = aggregateTicksToBars(ticks, config.timeframe);
  const tfMs = TIMEFRAME_MS[config.timeframe];

  // Reconstruct realized equity curve strictly from MT5 native trade exits
  const equityCurve: EquityPoint[] = [];
  let runningBalance = initialDeposit;
  let peak = initialDeposit;

  if (bars.length > 0) {
    let tIdx = 0;
    for (const bar of bars) {
      while (tIdx < trades.length && trades[tIdx].exitTime <= bar.time + tfMs) {
        runningBalance += trades[tIdx].netPnl;
        tIdx++;
      }
      if (runningBalance > peak) peak = runningBalance;
      const ddAbs = Math.max(0, peak - runningBalance);
      const ddPct = peak > 0 ? (ddAbs / peak) * 100 : 0;
      equityCurve.push({
        time: bar.time,
        balance: Number(runningBalance.toFixed(2)),
        equity: Number(runningBalance.toFixed(2)),
        drawdownAbs: Number(ddAbs.toFixed(2)),
        drawdownPct: Number(ddPct.toFixed(4)),
      });
    }
    // Include any trailing trades past last bar timestamp
    while (tIdx < trades.length) {
      runningBalance += trades[tIdx].netPnl;
      if (runningBalance > peak) peak = runningBalance;
      const ddAbs = Math.max(0, peak - runningBalance);
      const ddPct = peak > 0 ? (ddAbs / peak) * 100 : 0;
      equityCurve.push({
        time: trades[tIdx].exitTime,
        balance: Number(runningBalance.toFixed(2)),
        equity: Number(runningBalance.toFixed(2)),
        drawdownAbs: Number(ddAbs.toFixed(2)),
        drawdownPct: Number(ddPct.toFixed(4)),
      });
      tIdx++;
    }
  } else {
    const startTs = trades[0]?.entryTime || Date.parse(config.dateFrom) || Date.now();
    equityCurve.push({
      time: startTs,
      balance: initialDeposit,
      equity: initialDeposit,
      drawdownAbs: 0,
      drawdownPct: 0,
    });
    for (const t of trades) {
      runningBalance += t.netPnl;
      if (runningBalance > peak) peak = runningBalance;
      const ddAbs = Math.max(0, peak - runningBalance);
      const ddPct = peak > 0 ? (ddAbs / peak) * 100 : 0;
      equityCurve.push({
        time: t.exitTime,
        balance: Number(runningBalance.toFixed(2)),
        equity: Number(runningBalance.toFixed(2)),
        drawdownAbs: Number(ddAbs.toFixed(2)),
        drawdownPct: Number(ddPct.toFixed(4)),
      });
    }
  }

  // Normalize per-trade returnPct against initialCapital when missing
  let balTracker = initialDeposit;
  const normalizedTrades = trades.map((t) => {
    const retPct = balTracker > 0 ? (t.netPnl / balTracker) * 100 : 0;
    balTracker += t.netPnl;
    return {
      ...t,
      returnPct: t.returnPct || Number(retPct.toFixed(3)),
    };
  });

  const is24x7 = dataset.assetClass === 'Crypto';
  const analytics = computeBacktestAnalytics(
    normalizedTrades,
    equityCurve,
    initialDeposit,
    bars,
    strategy.code,
    config.timeframe,
    is24x7
  );

  const compilationInfo = adapterResp.compilation;
  const validationInfo = adapterResp.reportValidation;

  return {
    id: `MT5-NATIVE-${Date.now().toString(36).toUpperCase()}`,
    createdAt: nowIso,
    config: { ...config, initialCapital: initialDeposit },
    engineVersion: adapterResp.terminalVersion || 'Windows MT5 Strategy Tester (Native)',
    executionBackend: 'mt5_terminal',
    executed: true,
    provenanceType: 'downloaded',
    isSyntheticData: false,
    dataQuality: {
      provider: adapterResp.brokerServer || 'MetaTrader 5 Native Terminal History',
      totalTicksProcessed: Number(String(adapterResp.summary?.['Ticks'] || '0').replace(/\s+/g, '')) || ticks.length,
      validTicksPct: Number(String(adapterResp.summary?.['History Quality'] || '100').replace(/[^0-9.]/g, '')) || 100,
      gapsDetected: 0,
      duplicatesRemoved: 0,
      isIncomplete: false,
    },
    bars,
    trades: normalizedTrades,
    equityCurve,
    indicators: [],
    analytics,
    executionTimeMs: 1,
    logs: [
      {
        timestamp: nowIso,
        level: 'info',
        message: `Executed natively via Windows MetaTrader 5 terminal (MQ5 SHA-256=${adapterResp.eaSha256.slice(0, 12)}..., EX5=${compilationInfo?.ex5Exists ? 'VERIFIED' : 'UNKNOWN'}, SET SHA-256=${adapterResp.setSha256.slice(0, 12)}...).`,
      },
      {
        timestamp: nowIso,
        level: validationInfo?.warnings?.length ? 'warn' : 'info',
        message: `MT5 Report Validation: ${validationInfo?.pairedTrades ?? normalizedTrades.length} paired trades, reconciled net=$${(validationInfo?.reconciledNetProfit ?? analytics.netProfit).toFixed(2)}${validationInfo?.reportedNetProfit !== null && validationInfo?.reportedNetProfit !== undefined ? ` vs summary=$${validationInfo.reportedNetProfit.toFixed(2)}` : ''}.`,
      },
    ],
  };
}

export function buildMt5FailedResult(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  config: BacktestConfig,
  reason: string,
  adapterResp?: Mt5ExecutionResponse
): BacktestResult {
  const bars = aggregateTicksToBars(ticks, config.timeframe);
  const emptyAnalytics = computeBacktestAnalytics([], [], config.initialCapital, bars, strategy.code);
  const nowIso = new Date().toISOString();

  return {
    id: `mt5-failed-${Date.now().toString(36)}`,
    createdAt: nowIso,
    config,
    engineVersion: adapterResp?.terminalVersion || 'MT5 Execution Adapter (TEST FAILED)',
    executionBackend: 'mt5_failed',
    executed: false,
    nonExecutionReason: reason,
    provenanceType: dataset.provenanceType,
    isSyntheticData: dataset.isSynthetic,
    dataQuality: {
      provider: dataset.provider,
      totalTicksProcessed: ticks.length,
      validTicksPct: dataset.qualityScore,
      gapsDetected: dataset.gapsDetected,
      duplicatesRemoved: dataset.duplicatesRemoved,
      isIncomplete: dataset.isIncomplete,
    },
    bars,
    trades: [],
    equityCurve: bars.map((b) => ({
      time: b.time,
      balance: config.initialCapital,
      equity: config.initialCapital,
      drawdownAbs: 0,
      drawdownPct: 0,
    })),
    indicators: [],
    analytics: emptyAnalytics,
    executionTimeMs: 1,
    logs: [
      {
        timestamp: nowIso,
        level: 'error',
        message: `MT5 Test FAILED: ${reason}`,
      },
      ...(adapterResp?.compilation?.logExcerpt
        ? [
            {
              timestamp: nowIso,
              level: 'error' as const,
              message: `MetaEditor Compile Log: ${adapterResp.compilation.logExcerpt.slice(0, 400)}`,
            },
          ]
        : []),
    ],
  };
}

export function buildMt5NotPerformedResult(
  strategy: StrategyDefinition,
  dataset: DatasetInfo,
  ticks: TickRecord[],
  config: BacktestConfig,
  reason: string
): BacktestResult {
  const bars = aggregateTicksToBars(ticks, config.timeframe);
  const emptyAnalytics = computeBacktestAnalytics([], [], config.initialCapital, bars, strategy.code);
  const nowIso = new Date().toISOString();

  return {
    id: `mt5-not-run-${Date.now().toString(36)}`,
    createdAt: nowIso,
    config,
    engineVersion: 'MT5 Execution Adapter (TEST NOT PERFORMED)',
    executionBackend: 'mt5_not_performed',
    executed: false,
    nonExecutionReason: reason,
    provenanceType: dataset.provenanceType,
    isSyntheticData: dataset.isSynthetic,
    dataQuality: {
      provider: dataset.provider,
      totalTicksProcessed: ticks.length,
      validTicksPct: dataset.qualityScore,
      gapsDetected: dataset.gapsDetected,
      duplicatesRemoved: dataset.duplicatesRemoved,
      isIncomplete: dataset.isIncomplete,
    },
    bars,
    trades: [],
    equityCurve: bars.map((b) => ({
      time: b.time,
      balance: config.initialCapital,
      equity: config.initialCapital,
      drawdownAbs: 0,
      drawdownPct: 0,
    })),
    indicators: [],
    analytics: emptyAnalytics,
    executionTimeMs: 1,
    logs: [
      {
        timestamp: nowIso,
        level: 'error',
        message: `MT5 Test NOT Performed: ${reason}`,
      },
      {
        timestamp: nowIso,
        level: 'info',
        message:
          'Silent fallback to TypeScript indicator approximations is disabled by default. Install/configure Windows MetaTrader 5 (MT5_TERMINAL_PATH), import an authentic MT5 HTML report, or explicitly enable Research Approximation mode.',
      },
    ],
  };
}
