import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckSquare,
  Download,
  RefreshCw,
  Square,
  Terminal,
} from 'lucide-react';
import {
  INITIAL_MVP_CHECKLIST,
  MvpRequirement,
  ROADMAP_PHASES,
  TECH_STACK_MATRIX,
} from '../engine/presets';
import type {
  ExternalProviderId,
  IntegrationSystemStatus,
} from '../engine/providerContracts';
import type { Mt5PairingStatus } from '../engine/mt5BridgeContract';
import {
  getFreshIdToken,
  loadAdminRoadmapChecklist,
  saveAdminRoadmapChecklist,
} from '../firebase';

interface IntegrationsWithPairing extends IntegrationSystemStatus {
  mt5Pairing?: Mt5PairingStatus;
}

interface ProbeOutcome {
  ok: boolean;
  state: string;
  latencyMs: number;
  message: string;
}

interface RoadmapViewProps {
  adminUid?: string;
}

export const RoadmapView: React.FC<RoadmapViewProps> = ({ adminUid }) => {
  const [mvpItems, setMvpItems] = useState<MvpRequirement[]>(INITIAL_MVP_CHECKLIST);
  const [integrations, setIntegrations] = useState<IntegrationsWithPairing | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [probingId, setProbingId] = useState<ExternalProviderId | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, ProbeOutcome>>({});
  const [checklistSaveError, setChecklistSaveError] = useState<string | null>(null);

  const refreshIntegrations = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const resp = await fetch('/api/integrations/status');
      if (resp.ok) {
        const data = (await resp.json()) as IntegrationsWithPairing;
        setIntegrations(data);
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    void refreshIntegrations();
    (async () => {
      try {
        const cloudItems = await loadAdminRoadmapChecklist().catch(() => null);
        if (cloudItems && cloudItems.length > 0) {
          setMvpItems(cloudItems);
          return;
        }
        const idToken = await getFreshIdToken();
        if (!idToken) return;
        const resp = await fetch('/api/roadmap/checklist', {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as { items?: MvpRequirement[] | null };
        if (data?.items && Array.isArray(data.items) && data.items.length > 0) {
          setMvpItems(data.items);
        }
      } catch {
        // Non-fatal initial checklist hydration
      }
    })();
  }, [refreshIntegrations]);

  const toggleMvp = (id: string) => {
    setChecklistSaveError(null);
    setMvpItems((prev) => {
      const updated = prev.map((item) =>
        item.id === id ? { ...item, done: !item.done } : item
      );
      void (async () => {
        try {
          if (adminUid) {
            await saveAdminRoadmapChecklist(adminUid, updated);
          }
          const idToken = await getFreshIdToken();
          if (idToken) {
            const resp = await fetch('/api/roadmap/checklist', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
              },
              body: JSON.stringify({ items: updated }),
            });
            if (!resp.ok && !adminUid) {
              const payload = (await resp.json().catch(() => ({}))) as { error?: string };
              setChecklistSaveError(payload.error || `Failed to persist checklist (HTTP ${resp.status}).`);
            }
          }
        } catch (err) {
          setChecklistSaveError(
            err instanceof Error
              ? err.message
              : 'Failed to persist checklist due to network or server error.'
          );
        }
      })();
      return updated;
    });
  };

  const handleTestProvider = async (providerId: ExternalProviderId) => {
    setProbingId(providerId);
    try {
      const resp = await fetch('/api/integrations/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId }),
      });
      if (resp.ok) {
        const result = (await resp.json()) as ProbeOutcome;
        setProbeResults((prev) => ({ ...prev, [providerId]: result }));
        await refreshIntegrations();
      }
    } catch {
      setProbeResults((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          state: 'UNAVAILABLE',
          latencyMs: 0,
          message: 'Unable to reach /api/integrations/test.',
        },
      }));
    } finally {
      setProbingId(null);
    }
  };

  const handleDownloadWindowsAgent = () => {
    const a = document.createElement('a');
    a.href = '/api/mt5/agent/script';
    a.download = 'mevo-mt5-agent.mjs';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const completedCount = mvpItems.filter((i) => i.done).length;

  return (
    <div className="p-4 sm:p-6 space-y-6 text-slate-900">
      {/* Dark Spotlight Architecture Header */}
      <section className="card-spotlight-navy rounded-2xl p-6 text-white space-y-4">
        <div className="space-y-1.5">
          <div className="text-[11px] font-mono uppercase tracking-wider text-cyan-300">
            Multi-Engine Platform Architecture
          </div>
          <h2 className="text-xl font-bold text-white">
            Institutional Architecture, Integrations &amp; Development Roadmap
          </h2>
          <p className="text-xs text-slate-300 max-w-3xl">
            Unified cloud workbench backed by persistent research storage and separated execution runtimes: deterministic JS/TS engine for Pine Script v5/v6 and an authenticated outbound Windows 10 MT5 Agent protocol for native MetaTrader 5 compilation and Strategy Tester reports.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-cyan-300">1. Web Application</div>
            <div className="text-slate-100">React · TypeScript · D3 Canvas</div>
            <p className="text-slate-400 leading-relaxed">
              Submits jobs, renders candlesticks &amp; trade markers, and explores standardised reports.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-cyan-300">2. API &amp; Job Orchestrator</div>
            <div className="text-slate-100">Express · Persistent Store · Bridge Queue</div>
            <p className="text-slate-400 leading-relaxed">
              Validates scripts, persists strategies/datasets/backtests, and queues outbound Windows MT5 runs.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-teal-300">3A. Pine Engine</div>
            <div className="text-slate-100">Deterministic Subset Runtime</div>
            <p className="text-slate-400 leading-relaxed">
              Runs Quick OHLC &amp; Precision Tick simulations across EMA, SMA, Bollinger, MACD, SuperTrend, Stochastic &amp; DMI.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-amber-300">3B. MT5 Native Engine</div>
            <div className="text-slate-100">Outbound Windows Agent · terminal64.exe</div>
            <p className="text-slate-400 leading-relaxed">
              Executes native Strategy Tester via CLI .ini configs with .ex5 SHA-256 parity and zero DLL imports.
            </p>
          </div>
        </div>
      </section>

      {/* External Integrations & Windows 10 MT5 Agent Hub */}
      <section className="card-white-bento rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              External Integration Readiness &amp; Windows MT5 Agent Pairing
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Live server-side adapter readiness checks. Disconnected integrations never fabricate results or expose keys to browser state.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadWindowsAgent}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-full cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-cyan-300" />
              <span>Download Windows MT5 Agent</span>
            </button>
            <button
              type="button"
              onClick={() => void refreshIntegrations()}
              disabled={loadingStatus}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
              <span>Refresh Status</span>
            </button>
          </div>
        </div>

        {integrations?.mt5Pairing && (
          <div
            className={`rounded-xl p-3.5 text-xs border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              integrations.mt5Pairing.canExecuteNatively
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <div className="space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 shrink-0" />
                <span>{integrations.mt5Pairing.statusBanner}</span>
              </div>
              <p className="opacity-90 leading-relaxed">{integrations.mt5Pairing.detailReason}</p>
            </div>
            <div className="font-mono text-[11px] bg-white/80 border border-slate-200 rounded-lg px-3 py-2 text-slate-800 shrink-0">
              <div>Protocol: v{integrations.mt5Pairing.protocolVersion}</div>
              <div>State: {integrations.mt5Pairing.connectionState}</div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {(integrations?.providers || []).map((provider) => {
            const probe = probeResults[provider.id];
            const stateBadge =
              provider.state === 'READY'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : provider.state === 'DISABLED'
                  ? 'bg-slate-100 text-slate-600 border-slate-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200';

            return (
              <div
                key={provider.id}
                className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col justify-between gap-3"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-xs font-bold text-slate-900">{provider.label}</div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold border shrink-0 ${stateBadge}`}
                    >
                      {provider.state}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 leading-relaxed">{provider.statusNote}</p>
                  <div className="text-[10px] font-mono text-slate-500 truncate" title={provider.endpointOrProtocol}>
                    {provider.endpointOrProtocol}
                  </div>
                  {probe && (
                    <div
                      className={`text-[11px] rounded-lg px-2.5 py-1.5 border ${
                        probe.ok
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-white border-amber-200 text-amber-800'
                      }`}
                    >
                      {probe.message}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void handleTestProvider(provider.id)}
                  disabled={probingId === provider.id}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  <Activity className="w-3 h-3 text-sky-600" />
                  <span>{probingId === provider.id ? 'Testing...' : 'Test Connection'}</span>
                </button>
              </div>
            );
          })}
        </div>

        <details className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs">
          <summary className="font-semibold text-slate-800 cursor-pointer">
            Windows 10 Companion Agent Setup Steps (when pairing local MetaTrader 5)
          </summary>
          <pre className="mt-2.5 bg-slate-900 text-cyan-100 rounded-lg p-3 text-[11px] font-mono overflow-x-auto">
{`# 1. Configure MT5_AGENT_PAIRING_SECRET in your server Secrets
# 2. Download mevo-mt5-agent.mjs onto your Windows 10 PC (Node.js 18+)
$env:MEVO_SERVER_URL = "${typeof window !== 'undefined' ? window.location.origin : 'https://your-mevo-url'}"
$env:MT5_AGENT_PAIRING_SECRET = "<same-secret-as-server>"
$env:MT5_TERMINAL_PATH = "C:\\Program Files\\MetaTrader 5\\terminal64.exe"
node mevo-mt5-agent.mjs`}
          </pre>
        </details>
      </section>

      {/* White Bento Cards: Development Roadmap */}
      <section className="space-y-3">
        <h3 className="text-sm font-bold text-slate-900">
          Seven-Phase Development Programme
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {ROADMAP_PHASES.map((p) => (
            <div
              key={p.phase}
              className="card-white-bento rounded-2xl p-5 space-y-3"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-mono font-bold text-sky-700">{p.phase}</span>
                <span
                  className={
                    p.status === 'implemented'
                      ? 'text-emerald-700 font-semibold'
                      : p.status === 'in_progress'
                        ? 'text-amber-600 font-semibold'
                        : 'text-slate-500'
                  }
                >
                  {p.status === 'implemented'
                    ? 'Active in Workbench'
                    : p.status === 'in_progress'
                      ? 'Bridge Active / Worker Ready'
                      : 'Production Target'}
                </span>
              </div>
              <div className="text-sm font-bold text-slate-900">{p.title}</div>
              <p className="text-xs text-slate-600 leading-relaxed">{p.deliverable}</p>
              <ul className="space-y-1 text-xs text-slate-700 pt-2 border-t border-slate-200">
                {p.tasks.map((t, idx) => (
                  <li key={idx} className="leading-snug">
                    - {t}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {/* Tech Stack + MVP Tracker */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <section className="lg:col-span-2 card-white-bento rounded-2xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
            <h3 className="text-sm font-bold text-slate-900">
              Recommended Production Technology Stack
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-600 bg-slate-50">
                  <th className="py-2.5 px-4 font-semibold">Layer</th>
                  <th className="py-2.5 px-3 font-semibold">Technology</th>
                  <th className="py-2.5 px-4 font-semibold">Architectural Role</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {TECH_STACK_MATRIX.map((row) => (
                  <tr key={row.layer} className="hover:bg-sky-50/40">
                    <td className="py-2.5 px-4 font-semibold text-slate-900 whitespace-nowrap">
                      {row.layer}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-sky-700 whitespace-nowrap">
                      {row.tech}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600">{row.role}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card-white-bento rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">MEVO QUANT LAB — MVP</h3>
            <span className="font-mono text-xs tabular-nums font-semibold text-emerald-700">
              {completedCount}/{mvpItems.length} completed
            </span>
          </div>
          {checklistSaveError && (
            <div className="rounded-lg px-3 py-2 text-[11px] bg-rose-50 border border-rose-200 text-rose-800">
              {checklistSaveError}
            </div>
          )}
          <div className="space-y-2">
            {mvpItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => toggleMvp(item.id)}
                className="w-full flex items-start gap-2.5 text-left text-xs py-1 text-slate-700 hover:text-slate-950 cursor-pointer"
              >
                {item.done ? (
                  <CheckSquare className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <Square className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                )}
                <span className={item.done ? 'text-slate-900 font-medium' : 'text-slate-500'}>
                  {item.label}
                </span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
