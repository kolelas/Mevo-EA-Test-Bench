import { BacktestConfig, Mt5ExecutionResponse, Mt5ReportValidation, TradeRecord } from '../types/quant';

/**
 * Future Local Windows MT5 Bridge & Agent Integration Contract (v1.0.0)
 *
 * Architectural boundary:
 * MEVO QUANT LAB runs in a Linux cloud environment. It cannot directly spawn
 * terminal64.exe or access local Windows files on a trader's PC.
 * When a paired outbound Windows MT5 Agent is connected in a future phase, all
 * native compilation and Strategy Tester execution will flow strictly through
 * this versioned, idempotent, auditable contract.
 */
export const MT5_BRIDGE_PROTOCOL_VERSION = '1.0.0';

export type Mt5AgentConnectionState =
  | 'NOT_INSTALLED'
  | 'NOT_PAIRED'
  | 'NOT_CONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'FAILED';

export interface Mt5AgentRegistration {
  agentId: string;
  protocolVersion: string;
  machineName: string;
  osPlatform: 'win32';
  terminalPath: string;
  metaEditorPath: string | null;
  terminalBuild: string | null;
  brokerServer: string | null;
  registeredAtUtc: string;
}

export interface Mt5PairingStatus {
  protocolVersion: string;
  connectionState: Mt5AgentConnectionState;
  hostedEnvironment: string;
  isCloudHosted: boolean;
  pairedAgentId: string | null;
  lastHeartbeatUtc: string | null;
  canExecuteNatively: boolean;
  statusBanner: string;
  detailReason: string;
}

export interface Mt5BridgeRunRequest {
  protocolVersion: string;
  idempotencyKey: string;
  runId: string;
  submittedAtUtc: string;
  strategyName: string;
  mq5Source: string;
  mq5Sha256: string;
  setFileText: string;
  setSha256: string;
  config: BacktestConfig;
  timeoutMs: {
    compile: number;
    execute: number;
  };
  constraints: {
    allowDllImports: false;
    requireEx5HashParity: true;
    requireReportReconciliation: true;
  };
}

export interface Mt5CancellationRequest {
  protocolVersion: string;
  runId: string;
  idempotencyKey: string;
  requestedAtUtc: string;
  reason: string;
}

export interface Mt5BridgeAuditMetadata {
  protocolVersion: string;
  agentId: string | null;
  idempotencyKey: string;
  mq5Sha256: string;
  ex5Sha256: string | null;
  setSha256: string;
  terminalVersion: string | null;
  brokerServer: string | null;
  startedAtUtc: string;
  completedAtUtc: string | null;
}

export interface Mt5BridgeRunResult {
  connectionState: Mt5AgentConnectionState;
  execution: Mt5ExecutionResponse;
  audit: Mt5BridgeAuditMetadata;
}

export const MT5_NATIVE_NOT_CONNECTED_BANNER =
  'MT5 Native Execution: NOT CONNECTED — Local Agent Required.';

export function buildNotConnectedMt5PairingStatus(params: {
  platform: string;
  localPathConfigured: boolean;
  pairingSecretConfigured: boolean;
}): Mt5PairingStatus {
  const isCloudHosted = params.platform !== 'win32';
  const connectionState: Mt5AgentConnectionState = params.pairingSecretConfigured
    ? 'NOT_CONNECTED'
    : isCloudHosted
      ? 'NOT_PAIRED'
      : 'NOT_INSTALLED';

  return {
    protocolVersion: MT5_BRIDGE_PROTOCOL_VERSION,
    connectionState,
    hostedEnvironment: `${params.platform} (cloud/hosted backend)`,
    isCloudHosted,
    pairedAgentId: null,
    lastHeartbeatUtc: null,
    canExecuteNatively: false,
    statusBanner: MT5_NATIVE_NOT_CONNECTED_BANNER,
    detailReason: isCloudHosted
      ? 'Hosted application cannot access a local Windows MetaTrader 5 installation directly. Pair an outbound-connecting Windows MT5 Agent using MT5_AGENT_PAIRING_SECRET, import an exported MT5 HTML report, or explicitly opt into TypeScript Research Approximation.'
      : params.localPathConfigured
        ? 'Local Windows host configured, awaiting active MT5 terminal worker.'
        : 'Windows MT5 terminal64.exe is not installed or paired.',
  };
}

export function buildConnectedMt5PairingStatus(params: {
  platform: string;
  agentId: string;
  machineName: string;
  lastHeartbeatUtc: string;
  isLocalWindows?: boolean;
}): Mt5PairingStatus {
  const isCloudHosted = params.platform !== 'win32';
  return {
    protocolVersion: MT5_BRIDGE_PROTOCOL_VERSION,
    connectionState: 'CONNECTED',
    hostedEnvironment: isCloudHosted
      ? `${params.platform} (cloud host + paired Windows MT5 agent)`
      : `${params.platform} (local Windows host)`,
    isCloudHosted,
    pairedAgentId: params.agentId,
    lastHeartbeatUtc: params.lastHeartbeatUtc,
    canExecuteNatively: true,
    statusBanner: `MT5 Native Execution: CONNECTED (${params.machineName})`,
    detailReason: params.isLocalWindows
      ? `Local Windows MetaTrader 5 worker (${params.machineName}) is active.`
      : `Outbound Windows MT5 Agent "${params.machineName}" (${params.agentId}) is paired and online (last heartbeat ${params.lastHeartbeatUtc}).`,
  };
}

export function createIdempotencyKey(mq5Sha256: string, setSha256: string, symbol: string, timeframe: string): string {
  return `mt5_${mq5Sha256.slice(0, 12)}_${setSha256.slice(0, 12)}_${symbol}_${timeframe}`.toUpperCase();
}

export function validateMt5BridgeResponseEnvelope(resp: {
  trades: TradeRecord[];
  reportValidation?: Mt5ReportValidation;
  compilation?: Mt5ExecutionResponse['compilation'];
  execution?: Mt5ExecutionResponse['execution'];
}): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (
    !resp.compilation ||
    resp.compilation.status !== 'compiled' ||
    !resp.compilation.ex5Exists ||
    !resp.compilation.ex5Sha256 ||
    resp.compilation.errors > 0
  ) {
    errors.push(
      'MetaEditor compilation success (0 errors) and verified .ex5 artifact with SHA-256 parity are required for native MT5 results.'
    );
  }
  if (!resp.execution || resp.execution.status !== 'executed' || !resp.execution.reportGenerated) {
    errors.push('MT5 terminal execution did not produce a verified Strategy Tester report.');
  }
  if (!resp.reportValidation || !resp.reportValidation.valid) {
    errors.push(
      ...(resp.reportValidation?.errors?.length
        ? resp.reportValidation.errors
        : ['MT5 HTML Strategy Tester report failed deal-pair or net-profit reconciliation.'])
    );
  }
  return {
    valid: errors.length === 0,
    errors,
  };
}
