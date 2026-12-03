import React, { useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Download,
  FileCode2,
  Lock,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import {
  BacktestResult,
  OptimisationSearchSummary,
  StrategyDefinition,
  SupervisorReviewPackage,
  SupervisorSeverity,
  SupervisorVerdict,
} from '../types/quant';
import {
  buildSupervisorReviewPackage,
  hasBlockingFindings,
  parseSupervisorVerdictInput,
  renderReviewPackageMarkdown,
} from '../engine/supervisor';
import type { IntegrationSystemStatus } from '../engine/providerContracts';
import { getFreshIdToken } from '../firebase';

interface SupervisorViewProps {
  activeStrategy: StrategyDefinition;
  latestBacktest: BacktestResult | null;
  optimisationSummary: OptimisationSearchSummary | null;
}

interface SupervisorServerStatus {
  configured: boolean;
  defaultModel: string;
  allowedModels: string[];
  dailyUsdCap: number;
  spentUsdToday: number;
  recentLogCount: number;
}

interface SupervisorServerLogItem {
  id: string;
  timestamp: string;
  packageId: string;
  model: string;
  verdict: string | null;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  status: 'ok' | 'error';
  error?: string;
}

interface SupervisorGitContext {
  available: boolean;
  branch?: string | null;
  commitSha: string;
  diffAvailable: boolean;
  changedFiles: string[];
  codeDiffs: string;
  note?: string;
}

const SEVERITY_BADGE: Record<SupervisorSeverity, string> = {
  CRITICAL: 'bg-rose-600 text-white border-rose-700',
  HIGH: 'bg-rose-100 text-rose-800 border-rose-300',
  MEDIUM: 'bg-amber-100 text-amber-800 border-amber-300',
  LOW: 'bg-sky-100 text-sky-800 border-sky-300',
};

export const SupervisorView: React.FC<SupervisorViewProps> = ({
  activeStrategy,
  latestBacktest,
  optimisationSummary,
}) => {
  const [phase, setPhase] = useState<string>('Phases 2-10 — Quantitative Foundation & Dual-AI Governance');
  const [taskCriteria, setTaskCriteria] = useState<string>(
    'Verify historical data provenance separation, honest MT5/Pine execution gates, Agent 6 bar-level statistical metrics, 7-mode Monte Carlo, chronological Walk-Forward zero-leakage validation, and Dual-AI supervision release gating.'
  );
  const [limitationsText, setLimitationsText] = useState<string>(
    [
      'Linux container lacks Windows MetaTrader 5 terminal64.exe; MT5 EAs return TEST NOT PERFORMED unless user explicitly enables TypeScript Research Approximation.',
      'Default preset datasets are labelled Synthetic Sandbox (non-historical) until user uploads a broker CSV or syncs direct spot crypto bars.',
    ].join('\n')
  );
  const [questionsText, setQuestionsText] = useState<string>(
    [
      'Are there any remaining look-ahead leakage paths in statistics.ts, regimes.ts, or walkForward.ts?',
      'Does executionModel.ts correctly charge overnight triple-Wednesday swaps and bar-open gap fills?',
      'Are any security or upload boundaries missing in server.ts?',
    ].join('\n')
  );
  const [testCommandsText, setTestCommandsText] = useState<string>(
    'npx --yes tsx --test src/engine/engine.test.ts src/engine/quantFoundation.test.ts\nnpm run lint && npm run build'
  );

  const [reviewPkg, setReviewPkg] = useState<SupervisorReviewPackage | null>(null);
  const [copiedMd, setCopiedMd] = useState<boolean>(false);
  const [manualVerdictInput, setManualVerdictInput] = useState<string>('');
  const [verdictError, setVerdictError] = useState<string | null>(null);
  const [activeVerdict, setActiveVerdict] = useState<SupervisorVerdict | null>(null);

  const [serverStatus, setServerStatus] = useState<SupervisorServerStatus | null>(null);
  const [gitContext, setGitContext] = useState<SupervisorGitContext | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationSystemStatus | null>(null);
  const [logs, setLogs] = useState<SupervisorServerLogItem[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>('gpt-4.1');
  const [maxTokens, setMaxTokens] = useState<number>(1800);
  const [isRunningOpenAi, setIsRunningOpenAi] = useState<boolean>(false);
  const [openAiError, setOpenAiError] = useState<string | null>(null);

  const verdictFileRef = useRef<HTMLInputElement>(null);

  const refreshServerSupervisor = async () => {
    try {
      const idToken = await getFreshIdToken();
      const authHeaders: Record<string, string> = idToken
        ? { Authorization: `Bearer ${idToken}` }
        : {};
      const [statusResp, logsResp, gitResp, intResp] = await Promise.all([
        fetch('/api/supervisor/status', { headers: authHeaders }),
        fetch('/api/supervisor/logs', { headers: authHeaders }),
        fetch('/api/supervisor/git-context', { headers: authHeaders }),
        fetch('/api/integrations/status'),
      ]);
      if (statusResp.ok) {
        const st = (await statusResp.json()) as SupervisorServerStatus;
        setServerStatus(st);
        if (st.defaultModel) setSelectedModel(st.defaultModel);
      }
      if (logsResp.ok) {
        const lg = (await logsResp.json()) as { items?: SupervisorServerLogItem[] };
        if (Array.isArray(lg.items)) setLogs(lg.items);
      }
      if (gitResp.ok) {
        const gc = (await gitResp.json()) as SupervisorGitContext;
        setGitContext(gc);
      }
      if (intResp.ok) {
        const is = (await intResp.json()) as IntegrationSystemStatus;
        setIntegrations(is);
      }
    } catch {
      // Leave null when server unreachable
    }
  };

  useEffect(() => {
    void refreshServerSupervisor();
  }, []);

  const handleBuildPackage = (): SupervisorReviewPackage => {
    const hasGit = Boolean(gitContext?.available);
    const pkg = buildSupervisorReviewPackage({
      phase,
      gitCommitSha: hasGit ? gitContext!.commitSha : 'UNAVAILABLE',
      diffAvailable: Boolean(gitContext?.diffAvailable),
      taskAndAcceptanceCriteria: taskCriteria,
      changedFiles: hasGit ? gitContext!.changedFiles : [],
      relevantFiles: [
        {
          path: `active_strategy/${activeStrategy.name.replace(/\s+/g, '_')}.${
            activeStrategy.engine === 'pine' ? 'pine' : 'mq5'
          }`,
          excerpt: activeStrategy.code.slice(0, 4500),
        },
      ],
      codeDiffs: hasGit
        ? gitContext!.codeDiffs
        : 'UNAVAILABLE: Real git diff unavailable in current hosted runtime.',
      testCommandsAndOutput: testCommandsText,
      knownLimitationsAndDefects: limitationsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      questionsForSupervisor: questionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
      activeStrategy,
      latestBacktest,
      optimisationSummary,
    });
    setReviewPkg(pkg);
    return pkg;
  };

  const triggerDownload = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleCopyMarkdown = async () => {
    const pkg = reviewPkg || handleBuildPackage();
    const md = renderReviewPackageMarkdown(pkg);
    try {
      await navigator.clipboard.writeText(md);
      setCopiedMd(true);
      setTimeout(() => setCopiedMd(false), 2000);
    } catch {
      triggerDownload(md, `${pkg.packageId}_review_package.md`, 'text/markdown');
    }
  };

  const handleImportManualVerdict = (raw?: string) => {
    setVerdictError(null);
    const payload = raw ?? manualVerdictInput;
    if (!payload.trim()) {
      setVerdictError('Paste the JSON verdict returned by ChatGPT Free before importing.');
      return;
    }
    try {
      const parsed = parseSupervisorVerdictInput(payload, {
        fallbackPackageId: reviewPkg?.packageId || 'REV-MANUAL',
        expectedCommitSha: reviewPkg?.gitCommitSha,
        expectedReviewPackageHash: reviewPkg?.reviewPackageHash,
        mode: 'manual_chatgpt_free',
        model: 'ChatGPT Free (Manual)',
      });
      setActiveVerdict(parsed);
    } catch (err) {
      setVerdictError(err instanceof Error ? err.message : 'Invalid Supervisor Verdict JSON.');
    }
  };

  const handleRunOpenAiReview = async () => {
    setOpenAiError(null);
    const pkg = reviewPkg || handleBuildPackage();
    setIsRunningOpenAi(true);
    try {
      const idToken = await getFreshIdToken();
      if (!idToken) {
        setOpenAiError('Admin authentication token missing. Sign in as administrator.');
        return;
      }
      const resp = await fetch('/api/supervisor/review', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          model: selectedModel,
          maxTokens,
          reviewPackage: pkg,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setOpenAiError(data?.error || `OpenAI Supervisor returned HTTP ${resp.status}.`);
      } else {
        setActiveVerdict(data as SupervisorVerdict);
      }
      await refreshServerSupervisor();
    } catch (err) {
      setOpenAiError(
        err instanceof Error
          ? err.message
          : 'Failed to connect to server OpenAI Supervisor endpoint.'
      );
    } finally {
      setIsRunningOpenAi(false);
    }
  };

  const toggleFindingResolved = (id: string) => {
    setActiveVerdict((prev) => {
      if (!prev) return prev;
      const nextFindings = prev.findings.map((f) =>
        f.id === id ? { ...f, resolved: !f.resolved } : f
      );
      const stillBlocked = hasBlockingFindings(nextFindings);
      return {
        ...prev,
        findings: nextFindings,
        verdict:
          stillBlocked && prev.verdict === 'APPROVE'
            ? 'BLOCKED'
            : prev.verdict,
      };
    });
  };

  const blockingCount = activeVerdict
    ? activeVerdict.findings.filter(
        (f) => !f.resolved && (f.severity === 'CRITICAL' || f.severity === 'HIGH')
      ).length
    : 0;

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Dark Spotlight Governance Banner */}
      <section className="card-spotlight-navy rounded-2xl p-5 text-white flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-cyan-300">
            <ShieldCheck className="w-4 h-4" />
            <span>Dual-AI Supervision Architecture · Read-Only Independent Audit</span>
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white">
            ChatGPT Independent Quantitative &amp; Code Supervisor
          </h2>
          <p className="text-xs text-slate-300 leading-relaxed">
            Primary Builder: <strong className="text-white">Gemini</strong> · Independent Supervisor:{' '}
            <strong className="text-cyan-300">ChatGPT</strong>. Any unresolved{' '}
            <strong className="text-rose-300">CRITICAL</strong> or{' '}
            <strong className="text-rose-300">HIGH</strong> finding automatically blocks release
            approval. Neither AI can approve its own work or silently substitute providers.
          </p>
        </div>

        <div className="flex flex-col items-end gap-2 shrink-0 text-xs">
          <div
            className={`px-3.5 py-2 rounded-xl border font-mono ${
              serverStatus?.configured
                ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200'
                : 'bg-amber-500/15 border-amber-400/40 text-amber-200'
            }`}
          >
            <div>
              OpenAI API (Mode B):{' '}
              <strong>{serverStatus?.configured ? 'CONFIGURED' : 'NOT CONFIGURED'}</strong>
            </div>
            <div className="text-[11px] opacity-80">
              Mode A (ChatGPT Free Package): READY
            </div>
          </div>
          {integrations && (
            <div className="text-[10px] font-mono text-amber-200">
              {integrations.mt5NativeBanner}
            </div>
          )}
        </div>
      </section>

      {/* Two-Column Mode A + Mode B Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* MODE A — ChatGPT Free Manual Supervision */}
        <section className="card-white-bento rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
            <div>
              <span className="text-[11px] font-mono uppercase tracking-wider text-sky-700 font-semibold">
                Mode A · Zero Cost · Manual Review
              </span>
              <h3 className="text-sm font-bold text-slate-900">
                ChatGPT Free Review Package &amp; Verdict Importer
              </h3>
            </div>
            <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 border border-slate-300 text-slate-700">
              Not Automatically Supervised
            </span>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label htmlFor="sup-phase" className="block font-medium text-slate-700 mb-1">
                Development Phase / Scope
              </label>
              <input
                id="sup-phase"
                type="text"
                value={phase}
                onChange={(e) => setPhase(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-900"
              />
            </div>

            <div>
              <label htmlFor="sup-criteria" className="block font-medium text-slate-700 mb-1">
                Task &amp; Acceptance Criteria
              </label>
              <textarea
                id="sup-criteria"
                rows={3}
                value={taskCriteria}
                onChange={(e) => setTaskCriteria(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-900"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="sup-limits" className="block font-medium text-slate-700 mb-1">
                  Known Limitations / Defects
                </label>
                <textarea
                  id="sup-limits"
                  rows={4}
                  value={limitationsText}
                  onChange={(e) => setLimitationsText(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-2 text-slate-800 text-[11px]"
                />
              </div>
              <div>
                <label htmlFor="sup-questions" className="block font-medium text-slate-700 mb-1">
                  Questions for Supervisor
                </label>
                <textarea
                  id="sup-questions"
                  rows={4}
                  value={questionsText}
                  onChange={(e) => setQuestionsText(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-2 text-slate-800 text-[11px]"
                />
              </div>
            </div>

            <div>
              <label htmlFor="sup-tests" className="block font-medium text-slate-700 mb-1">
                Test Commands &amp; Verification Scope
              </label>
              <textarea
                id="sup-tests"
                rows={2}
                value={testCommandsText}
                onChange={(e) => setTestCommandsText(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-1.5 font-mono text-[11px] text-slate-800"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={handleBuildPackage}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-[#17365B] rounded-full cursor-pointer"
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>Generate Review Package</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyMarkdown()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-sky-800 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-full cursor-pointer"
              >
                {copiedMd ? <Check className="w-3.5 h-3.5" /> : <ClipboardCopy className="w-3.5 h-3.5" />}
                <span>{copiedMd ? 'Copied Markdown' : 'Copy Markdown'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const pkg = reviewPkg || handleBuildPackage();
                  triggerDownload(
                    renderReviewPackageMarkdown(pkg),
                    `${pkg.packageId}_review_package.md`,
                    'text/markdown'
                  );
                }}
                className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-full cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>.md</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const pkg = reviewPkg || handleBuildPackage();
                  triggerDownload(
                    JSON.stringify(pkg, null, 2),
                    `${pkg.packageId}_review_package.json`,
                    'application/json'
                  );
                }}
                className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-full cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>.json</span>
              </button>
            </div>

            {reviewPkg && (
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-[11px] font-mono text-slate-700 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Package: <strong>{reviewPkg.packageId}</strong> · SHA:{' '}
                  <strong>
                    {reviewPkg.gitCommitSha === 'UNAVAILABLE'
                      ? 'UNAVAILABLE'
                      : reviewPkg.gitCommitSha.slice(0, 10)}
                  </strong>{' '}
                  · Hash: <strong>{reviewPkg.reviewPackageHash.slice(0, 12)}</strong> ·{' '}
                  {reviewPkg.changedFiles.length} changed files
                </span>
                <span className="text-emerald-700 font-semibold">8/8 Audit Sections Included</span>
              </div>
            )}

            <div className="pt-3 border-t border-slate-200 space-y-2">
              <div className="flex items-center justify-between">
                <label htmlFor="sup-verdict-json" className="font-semibold text-slate-800">
                  Import Returned ChatGPT Verdict (JSON)
                </label>
                <input
                  ref={verdictFileRef}
                  type="file"
                  accept=".json,.txt"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const text = await file.text();
                    setManualVerdictInput(text);
                    handleImportManualVerdict(text);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => verdictFileRef.current?.click()}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 hover:text-sky-900 cursor-pointer"
                >
                  <Upload className="w-3 h-3" />
                  <span>Upload .json</span>
                </button>
              </div>
              <textarea
                id="sup-verdict-json"
                rows={4}
                placeholder='Paste ChatGPT JSON verdict here (e.g. {"packageId":"REV-...","verdict":"REQUEST_CHANGES","summary":"...","findings":[...]})'
                value={manualVerdictInput}
                onChange={(e) => setManualVerdictInput(e.target.value)}
                className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 font-mono text-[11px] text-slate-800"
              />
              {verdictError && (
                <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                  {verdictError}
                </div>
              )}
              <button
                type="button"
                onClick={() => handleImportManualVerdict()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Parse &amp; Enforce Verdict</span>
              </button>
            </div>
          </div>
        </section>

        {/* MODE B — OpenAI API Automated Supervision */}
        <section className="card-white-bento rounded-2xl p-5 space-y-4 flex flex-col justify-between">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
              <div>
                <span className="text-[11px] font-mono uppercase tracking-wider text-emerald-700 font-semibold">
                  Mode B · Server-Side OpenAI Adapter
                </span>
                <h3 className="text-sm font-bold text-slate-900">
                  Automated OpenAI Supervisor (Strict Server Secrets)
                </h3>
              </div>
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                  serverStatus?.configured
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-rose-50 border-rose-300 text-rose-800'
                }`}
              >
                <Lock className="w-3 h-3" />
                <span>
                  {serverStatus?.configured ? 'Active (Server Key Set)' : 'Inactive (No API Key)'}
                </span>
              </span>
            </div>

            {!serverStatus?.configured && (
              <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>Automated OpenAI Supervisor is Inactive</span>
                </div>
                <p className="text-amber-800 leading-relaxed">
                  <code>OPENAI_API_KEY</code> is not set on the server. Keys are never stored in React or
                  browser storage, and failed or unconfigured reviews never silently fall back to Gemini.
                  Use Mode A on the left or configure <code>OPENAI_API_KEY</code> in server secrets.
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <label htmlFor="sup-openai-model" className="block font-medium text-slate-700 mb-1">
                  OpenAI Model
                </label>
                <select
                  id="sup-openai-model"
                  value={selectedModel}
                  onChange={(e) => setSelectedModel(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-2 font-mono text-slate-900"
                >
                  {(serverStatus?.allowedModels || ['gpt-4.1', 'gpt-4o', 'o4-mini', 'o3']).map(
                    (m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    )
                  )}
                </select>
              </div>
              <div>
                <label htmlFor="sup-max-tokens" className="block font-medium text-slate-700 mb-1">
                  Max Completion Tokens
                </label>
                <input
                  id="sup-max-tokens"
                  type="number"
                  min={400}
                  max={4000}
                  step={200}
                  value={maxTokens}
                  onChange={(e) =>
                    setMaxTokens(Math.min(4000, Math.max(400, Number(e.target.value) || 1800)))
                  }
                  className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-2 font-mono tabular-nums text-slate-900"
                />
              </div>
              <div>
                <div className="font-medium text-slate-700 mb-1">Daily Spend Guard</div>
                <div className="bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 font-mono tabular-nums text-slate-800">
                  ${(serverStatus?.spentUsdToday ?? 0).toFixed(4)} / $
                  {(serverStatus?.dailyUsdCap ?? 2.0).toFixed(2)}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!serverStatus?.configured || isRunningOpenAi}
                onClick={() => void handleRunOpenAiReview()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-[#17365B] disabled:opacity-45 rounded-full cursor-pointer"
              >
                <Bot className="w-3.5 h-3.5 text-cyan-300" />
                <span>
                  {isRunningOpenAi
                    ? `Reviewing with ${selectedModel}...`
                    : 'Run Automated OpenAI Review'}
                </span>
              </button>
              <span className="text-[11px] text-slate-500">
                Timeout: 35s · Max Retries: 1 · Zero silent Gemini fallback
              </span>
            </div>

            {openAiError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                <AlertOctagon className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{openAiError}</span>
              </div>
            )}
          </div>

          {/* Supervisor API Request Audit Log */}
          <div className="pt-4 border-t border-slate-200 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <h4 className="font-bold text-slate-900">Supervisor Audit Log ({logs.length})</h4>
              <span className="text-[11px] text-slate-500">Server-persisted · No secrets logged</span>
            </div>
            {logs.length === 0 ? (
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-center text-xs text-slate-500">
                No automated OpenAI supervisor requests recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-48 border border-slate-200 rounded-xl">
                <table className="w-full text-left text-[11px] font-mono tabular-nums">
                  <thead className="bg-slate-100 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-2.5">UTC</th>
                      <th className="py-2 px-2.5">Model</th>
                      <th className="py-2 px-2.5">Verdict</th>
                      <th className="py-2 px-2.5 text-right">Tokens</th>
                      <th className="py-2 px-2.5 text-right">Est. USD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {logs.slice(0, 12).map((item) => (
                      <tr key={item.id}>
                        <td className="py-1.5 px-2.5 text-slate-600">
                          {item.timestamp.slice(5, 19).replace('T', ' ')}
                        </td>
                        <td className="py-1.5 px-2.5 text-slate-900">{item.model}</td>
                        <td className="py-1.5 px-2.5">
                          {item.status === 'ok' ? item.verdict : 'ERROR'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right text-slate-700">
                          {item.promptTokens + item.completionTokens}
                        </td>
                        <td className="py-1.5 px-2.5 text-right text-slate-700">
                          ${item.estimatedCostUsd.toFixed(4)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Verdict & Findings Release Gate Panel */}
      {activeVerdict && (
        <section
          data-testid="supervisor-verdict-panel"
          className="card-white-bento rounded-2xl overflow-hidden"
        >
          <div
            className={`px-5 py-4 text-white flex flex-wrap items-center justify-between gap-3 ${
              activeVerdict.verdict === 'APPROVE' && blockingCount === 0
                ? 'bg-emerald-800'
                : activeVerdict.verdict === 'BLOCKED' || blockingCount > 0
                  ? 'bg-rose-900'
                  : 'bg-[#0F233C]'
            }`}
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                <span className="px-2.5 py-0.5 rounded-full bg-white/15 font-bold">
                  VERDICT: {blockingCount > 0 ? 'BLOCKED' : activeVerdict.verdict}
                </span>
                <span>Package: {activeVerdict.packageId}</span>
                {activeVerdict.bindingStatus && (
                  <>
                    <span>·</span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-bold ${
                        activeVerdict.bindingStatus === 'MATCHED'
                          ? 'bg-emerald-500/30 text-emerald-100'
                          : activeVerdict.bindingStatus === 'MISMATCH'
                            ? 'bg-rose-500/40 text-rose-100'
                            : 'bg-white/10 text-slate-200'
                      }`}
                    >
                      Binding: {activeVerdict.bindingStatus}
                    </span>
                  </>
                )}
                <span>·</span>
                <span>Model: {activeVerdict.model}</span>
                <span>·</span>
                <span>
                  {activeVerdict.isAutomaticallySupervised
                    ? 'Automatically Supervised (OpenAI API)'
                    : 'Manual Review (Not Automatically Supervised)'}
                </span>
              </div>
              <p className="text-sm font-medium text-white">{activeVerdict.summary}</p>
            </div>

            {blockingCount > 0 && (
              <div className="px-3 py-1.5 rounded-xl bg-rose-950/80 border border-rose-400/50 text-xs font-semibold text-rose-100">
                Release Gate Blocked: {blockingCount} Unresolved Critical/High Finding(s)
              </div>
            )}
          </div>

          <div className="p-5 space-y-3">
            {activeVerdict.findings.length === 0 ? (
              <div className="text-xs text-slate-600">
                Supervisor reported zero findings for package {activeVerdict.packageId}.
              </div>
            ) : (
              activeVerdict.findings.map((f) => (
                <div
                  key={f.id}
                  className={`p-4 rounded-xl border text-xs space-y-2 ${
                    f.resolved
                      ? 'bg-slate-50 border-slate-200 opacity-75'
                      : 'bg-white border-slate-300'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          SEVERITY_BADGE[f.severity]
                        }`}
                      >
                        {f.severity}
                      </span>
                      <span className="font-mono font-bold text-slate-900">
                        {f.id} · {f.file}:{f.lines}
                      </span>
                      {f.importedResolvedClaimed && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-300">
                          Imported resolved=true forced unresolved
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleFindingResolved(f.id)}
                      className={`px-3 py-1 rounded-full text-[11px] font-semibold border cursor-pointer ${
                        f.resolved
                          ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                          : 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {f.resolved ? 'Marked Addressed (Re-review Pending)' : 'Mark Addressed'}
                    </button>
                  </div>
                  <div className="text-slate-900 font-medium">{f.description}</div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] text-slate-600 pt-1">
                    <div>
                      <strong className="text-slate-800">Why it matters:</strong> {f.whyItMatters}
                    </div>
                    <div>
                      <strong className="text-slate-800">Reproduction:</strong>{' '}
                      {f.reproductionSteps}
                    </div>
                    <div>
                      <strong className="text-slate-800">Recommended Fix:</strong>{' '}
                      {f.recommendedCorrection}
                    </div>
                    <div>
                      <strong className="text-slate-800">Verification Test:</strong>{' '}
                      {f.requiredVerificationTest}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
};
