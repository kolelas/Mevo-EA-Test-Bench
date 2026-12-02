/**
 * Future External Provider Adapter Contracts
 *
 * Isolates optional external providers (OpenAI Supervisor, Gemini Combination Director,
 * Broker Market Data, Tick History Providers, Quantitative Sources) behind typed
 * server-side contracts with explicit readiness states and zero browser-side secret exposure.
 */

export type ProviderLifecycleState =
  | 'NOT_CONFIGURED'
  | 'NOT_CONNECTED'
  | 'READY'
  | 'DISABLED'
  | 'UNAVAILABLE';

export type ExternalProviderId =
  | 'mt5_local_agent'
  | 'openai_supervisor'
  | 'gemini_director'
  | 'broker_market_data'
  | 'historical_tick_provider'
  | 'external_quant_source';

export interface ProviderTimeoutRetryPolicy {
  timeoutMs: number;
  maxRetries: number;
  backoffMs: number;
}

export interface ProviderUsageMetadata {
  requestsToday?: number;
  estimatedCostUsdToday?: number;
  dailyUsdCap?: number | null;
  lastError?: string | null;
}

export interface ExternalProviderStatus {
  id: ExternalProviderId;
  label: string;
  category: 'execution' | 'ai_supervisor' | 'ai_research' | 'market_data' | 'quant_feed';
  state: ProviderLifecycleState;
  configuredServerSecret: boolean;
  requiresLocalAgent: boolean;
  endpointOrProtocol: string;
  capabilities: string[];
  policy: ProviderTimeoutRetryPolicy;
  usage?: ProviderUsageMetadata;
  statusNote: string;
}

export interface ExternalProviderAdapter<TReq, TRes> {
  id: ExternalProviderId;
  checkStatus(): Promise<ExternalProviderStatus>;
  execute(request: TReq): Promise<TRes>;
}

export interface IntegrationSystemStatus {
  environment: 'cloud_hosted_linux' | 'local_windows' | 'other';
  checkedAtUtc: string;
  mt5NativeBanner: string;
  providers: ExternalProviderStatus[];
}

export interface PairedMt5AgentMetadata {
  agentId: string;
  machineName: string;
  lastHeartbeatUtc: string;
  terminalBuild: string | null;
  brokerServer: string | null;
}

export function buildServerIntegrationsStatus(params: {
  platform: string;
  openAiConfigured: boolean;
  openAiSpentToday: number;
  openAiDailyCap: number;
  geminiConfigured: boolean;
  mt5AgentConnected: boolean;
  pairingSecretConfigured?: boolean;
  pairedAgent?: PairedMt5AgentMetadata | null;
}): IntegrationSystemStatus {
  const environment: IntegrationSystemStatus['environment'] =
    params.platform === 'win32' ? 'local_windows' : 'cloud_hosted_linux';

  const providers: ExternalProviderStatus[] = [
    {
      id: 'mt5_local_agent',
      label: 'Local Windows MT5 Agent',
      category: 'execution',
      state: params.mt5AgentConnected ? 'READY' : 'NOT_CONNECTED',
      configuredServerSecret: Boolean(params.pairingSecretConfigured),
      requiresLocalAgent: true,
      endpointOrProtocol: 'MT5 Bridge Contract v1.0.0 (Outbound Pairing)',
      capabilities: ['metaeditor_compile', 'terminal64_strategy_tester', 'report_reconciliation'],
      policy: { timeoutMs: 90_000, maxRetries: 0, backoffMs: 0 },
      statusNote: params.mt5AgentConnected
        ? params.pairedAgent
          ? `Paired Windows MT5 agent online (${params.pairedAgent.machineName}${params.pairedAgent.brokerServer ? ` · ${params.pairedAgent.brokerServer}` : ''}).`
          : 'Local Windows MetaTrader 5 terminal detected.'
        : params.pairingSecretConfigured
          ? 'MT5_AGENT_PAIRING_SECRET is configured. Waiting for outbound Windows agent heartbeat from terminal PC.'
          : 'MT5 Native Execution: NOT CONNECTED — Local Agent Required. Set MT5_AGENT_PAIRING_SECRET and run the Windows companion agent.',
    },
    {
      id: 'openai_supervisor',
      label: 'OpenAI Supervisor API (Mode B)',
      category: 'ai_supervisor',
      state: params.openAiConfigured ? 'READY' : 'NOT_CONFIGURED',
      configuredServerSecret: params.openAiConfigured,
      requiresLocalAgent: false,
      endpointOrProtocol: '/api/supervisor/review (Server-only OPENAI_API_KEY)',
      capabilities: ['independent_code_audit', 'verdict_json_enforcement', 'spend_cap_guard'],
      policy: { timeoutMs: 35_000, maxRetries: 1, backoffMs: 500 },
      usage: {
        estimatedCostUsdToday: params.openAiSpentToday,
        dailyUsdCap: params.openAiDailyCap,
      },
      statusNote: params.openAiConfigured
        ? 'Server OPENAI_API_KEY configured. Mode B available alongside zero-cost Mode A.'
        : 'OPENAI_API_KEY not configured on server. Mode A (ChatGPT Free Manual Review Package) remains fully active at zero cost.',
    },
    {
      id: 'gemini_director',
      label: 'Gemini Combination Director API',
      category: 'ai_research',
      state: params.geminiConfigured ? 'READY' : 'NOT_CONFIGURED',
      configuredServerSecret: params.geminiConfigured,
      requiresLocalAgent: false,
      endpointOrProtocol: '/api/gemini/generate-combinations (Server-only GEMINI_API_KEY)',
      capabilities: ['parameter_axis_directives', 'priority_combination_hypotheses'],
      policy: { timeoutMs: 35_000, maxRetries: 1, backoffMs: 600 },
      statusNote: params.geminiConfigured
        ? 'Server GEMINI_API_KEY configured. Output remains research hypotheses until deterministically swept.'
        : 'GEMINI_API_KEY not configured on server (hosting in Google AI Studio does not auto-enable app API keys). Deterministic & Monte Carlo sweeps work with zero keys.',
    },
    {
      id: 'broker_market_data',
      label: 'Public Crypto Bar Sync (Binance Spot)',
      category: 'market_data',
      state: 'READY',
      configuredServerSecret: false,
      requiresLocalAgent: false,
      endpointOrProtocol: '/api/market/live-klines (OHLC bars for BTCUSDT/ETHUSDT only)',
      capabilities: ['spot_ohlc_klines'],
      policy: { timeoutMs: 4_500, maxRetries: 0, backoffMs: 0 },
      statusNote: 'Supports BTCUSDT & ETHUSDT public OHLC bars (explicitly marked OHLC-derived, NOT authentic tick-level history). FX/Metals proxies disabled.',
    },
    {
      id: 'historical_tick_provider',
      label: 'Institutional Broker Tick Provider',
      category: 'market_data',
      state: 'NOT_CONNECTED',
      configuredServerSecret: false,
      requiresLocalAgent: false,
      endpointOrProtocol: 'Contract Ready (CSV Upload active now)',
      capabilities: ['csv_bid_ask_upload', 'gap_duplicate_audit'],
      policy: { timeoutMs: 15_000, maxRetries: 1, backoffMs: 500 },
      statusNote: 'No paid external broker tick API connected. Authentic CSV Bid/Ask tick upload works now.',
    },
    {
      id: 'external_quant_source',
      label: 'External Quantitative Macro Feed',
      category: 'quant_feed',
      state: 'DISABLED',
      configuredServerSecret: false,
      requiresLocalAgent: false,
      endpointOrProtocol: 'Contract Ready (Disconnected)',
      capabilities: ['calendar_events', 'funding_rates'],
      policy: { timeoutMs: 10_000, maxRetries: 1, backoffMs: 500 },
      statusNote: 'Optional future macro/calendar adapter disabled until configured.',
    },
  ];

  return {
    environment,
    checkedAtUtc: new Date().toISOString(),
    mt5NativeBanner: params.mt5AgentConnected
      ? 'MT5 Native Execution: CONNECTED'
      : 'MT5 Native Execution: NOT CONNECTED — Local Agent Required.',
    providers,
  };
}
