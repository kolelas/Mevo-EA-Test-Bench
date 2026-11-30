import {
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  Mt5ExecutionResponse,
  Mt5TerminalStatus,
  StrategyDefinition,
  TickRecord,
} from '../types/quant';
import { aggregateTicksToBars } from './marketData';
import { computeBacktestAnalytics } from './backtestEngine';

export async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder().encode(text);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic fallback hash in restricted environments without WebCrypto
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)).padStart(16, '0');
}

export async function fetchMt5TerminalStatus(): Promise<Mt5TerminalStatus> {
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
      };
    }
    return (await resp.json()) as Mt5TerminalStatus;
  } catch {
    return {
      available: false,
      platform: 'browser',
      terminalPath: null,
      metaEditorPath: null,
      terminalVersion: null,
      reason: 'Unable to query server MT5 execution adapter.',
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
    return {
      ...data,
      eaSha256: data.eaSha256 || eaSha256,
      setSha256: data.setSha256 || setSha256,
    };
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
      trades: [],
      summary: {},
    };
  }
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
      drawdownPct: 0,
      drawdownAbs: 0,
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
