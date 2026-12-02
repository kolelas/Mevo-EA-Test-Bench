import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Play,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { BacktestConfig, StrategyDefinition } from '../types/quant';
import { PRESET_STRATEGIES } from '../engine/presets';
import { generateMt5TesterIni, parseMql5Source } from '../engine/mt5Bridge';
import { parsePineScript } from '../engine/pineRuntime';
import { generateMt5SetFile } from '../engine/strategyImport';

interface StrategyLabViewProps {
  activeStrategy: StrategyDefinition;
  savedStrategies?: StrategyDefinition[];
  importedMode: boolean;
  config: BacktestConfig;
  onUpdateStrategy: (updated: StrategyDefinition) => void;
  onReplaceWithNewStrategy: (created: StrategyDefinition) => void;
  onImportStrategyFile: (fileName: string, code: string) => StrategyDefinition;
  onLoadTemplate: (templateId: string) => void;
  onSelectSavedStrategy?: (strategyId: string) => void;
  onDeleteSavedStrategy?: (strategyId: string) => void;
  onLoadAndRunInWorkspace: (updatedStrategy?: StrategyDefinition) => void;
  onImportMt5Report?: (html: string) => Promise<{ ok: boolean; message: string }>;
}

export const StrategyLabView: React.FC<StrategyLabViewProps> = ({
  activeStrategy,
  savedStrategies = [],
  config,
  onUpdateStrategy,
  onReplaceWithNewStrategy,
  onImportStrategyFile,
  onLoadTemplate,
  onSelectSavedStrategy,
  onDeleteSavedStrategy,
  onLoadAndRunInWorkspace,
  onImportMt5Report,
}) => {
  const [codeDraft, setCodeDraft] = useState<string>(activeStrategy.code);
  const [mt5ReportMsg, setMt5ReportMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const reportInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCodeDraft(activeStrategy.code);
    setMt5ReportMsg(null);
  }, [activeStrategy.id, activeStrategy.code]);

  const buildUpdatedStrategyFromDraft = (): StrategyDefinition => {
    if (activeStrategy.engine === 'pine') {
      const parsed = parsePineScript(codeDraft);
      const mergedParams = parsed.params.map((np) => {
        const old = activeStrategy.params.find((op) => op.key === np.key && op.type === np.type);
        return old ? { ...np, value: old.value } : np;
      });
      return {
        ...activeStrategy,
        name: parsed.name,
        version: parsed.version,
        code: codeDraft,
        params: mergedParams,
        compiledValid: parsed.valid,
        diagnostics: parsed.diagnostics,
      };
    }

    const parsed = parseMql5Source(codeDraft, activeStrategy.name);
    const mergedParams = parsed.params.map((np) => {
      const old = activeStrategy.params.find((op) => op.key === np.key && op.type === np.type);
      return old ? { ...np, value: old.value } : np;
    });
    return {
      ...activeStrategy,
      name: parsed.name,
      version: parsed.version,
      code: codeDraft,
      params: mergedParams,
      compiledValid: parsed.valid,
      diagnostics: parsed.diagnostics,
      usesDll: parsed.usesDll,
    };
  };

  const handleCompileAndSave = () => {
    const updated = buildUpdatedStrategyFromDraft();
    onUpdateStrategy(updated);
  };

  const handleCreateNew = (engine: 'pine' | 'mt5') => {
    const id = `${engine}-custom-${Date.now().toString(36)}`;
    const defaultCode =
      engine === 'pine'
        ? `//@version=5
strategy("Custom EMA Momentum", overlay=true)
fastLen = input.int(9, "Fast EMA Period", minval=2, maxval=100)
slowLen = input.int(21, "Slow EMA Period", minval=5, maxval=250)
rsiLen = input.int(14, "RSI Length", minval=2, maxval=50)
slAtrMult = input.float(1.6, "Stop Loss ATR Mult", minval=0.5, maxval=5.0)
tpAtrMult = input.float(2.4, "Take Profit ATR Mult", minval=0.5, maxval=8.0)

fastEma = ta.ema(close, fastLen)
slowEma = ta.ema(close, slowLen)
if ta.crossover(fastEma, slowEma)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fastEma, slowEma)
    strategy.entry("Short", strategy.short)`
        : `//+------------------------------------------------------------------+
//| Custom Institutional Expert Advisor                              |
//+------------------------------------------------------------------+
#property version "1.00"
#property description "Custom MQL5 EMA EA"

input int    InpFastEMA     = 9;    // Fast EMA Period
input int    InpSlowEMA     = 24;   // Slow EMA Period
input int    InpRSIPeriod   = 14;   // RSI Filter Period
input double InpSL_ATR_Mult = 1.6;  // Stop Loss ATR Mult
input double InpTP_ATR_Mult = 2.4;  // Take Profit ATR Mult

int OnInit() { return(INIT_SUCCEEDED); }
void OnTick() { }`;

    const parsed = engine === 'pine' ? parsePineScript(defaultCode) : parseMql5Source(defaultCode);
    const created: StrategyDefinition = {
      id,
      name: parsed.name,
      engine,
      version: parsed.version,
      description: `User-created ${engine === 'pine' ? 'Pine Script' : 'MQL5 Expert Advisor'} strategy.`,
      code: defaultCode,
      params: parsed.params,
      compiledValid: parsed.valid,
      diagnostics: parsed.diagnostics,
      usesDll: engine === 'mt5' ? (parsed as ReturnType<typeof parseMql5Source>).usesDll : false,
    };
    onReplaceWithNewStrategy(created);
    setCodeDraft(defaultCode);
  };

  const handleUploadScript = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    onImportStrategyFile(file.name, text);
    setCodeDraft(text);
    setMt5ReportMsg(null);
    e.target.value = '';
  };

  const handleUploadMt5Report = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const html = await file.text();
    try {
      if (onImportMt5Report) {
        const res = await onImportMt5Report(html);
        setMt5ReportMsg(`${file.name}: ${res.message}`);
      } else {
        const resp = await fetch('/api/mt5/parse-report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ html }),
        });
        const data = await resp.json();
        setMt5ReportMsg(
          `Parsed MT5 HTML Report (${file.name}): ${data.trades?.length || 0} deal pairs extracted, ${
            Object.keys(data.summary || {}).length
          } summary fields.`
        );
      }
    } catch {
      setMt5ReportMsg('Failed to parse MT5 HTML report.');
    }
    e.target.value = '';
  };

  const mt5IniPreview =
    activeStrategy.engine === 'mt5'
      ? generateMt5TesterIni({
          ...config,
          strategyId: activeStrategy.id,
          strategyName: activeStrategy.name,
          engine: 'mt5',
          params: Object.fromEntries(activeStrategy.params.map((p) => [p.key, p.value])),
        })
      : null;

  const handleDownloadSet = () => {
    const setText = generateMt5SetFile(activeStrategy, {
      ...config,
      strategyId: activeStrategy.id,
      strategyName: activeStrategy.name,
      engine: activeStrategy.engine,
      params: Object.fromEntries(activeStrategy.params.map((p) => [p.key, p.value])),
    });
    const safeName = activeStrategy.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const blob = new Blob([setText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}_${config.symbol}.set`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Panel 3 Light Bento Header Toolbar */}
      <div className="card-white-bento rounded-2xl p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="px-3.5 py-1.5 bg-[#0F233C] text-cyan-200 rounded-full text-xs font-semibold">
            [{activeStrategy.engine === 'pine' ? 'Pine' : 'MT5'}] {activeStrategy.name}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".pine,.txt,.mq5,.mqh"
            onChange={handleUploadScript}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-50 border border-slate-300 hover:border-sky-500 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5 text-sky-600" />
            <span>Import .mq5 / .pine</span>
          </button>

          <button
            type="button"
            onClick={() => handleCreateNew('mt5')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New MQL5 EA</span>
          </button>

          <button
            type="button"
            onClick={() => handleCreateNew('pine')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Pine Script</span>
          </button>

          <select
            aria-label="Replace EA with built-in template"
            value=""
            onChange={(e) => {
              if (e.target.value) onLoadTemplate(e.target.value);
            }}
            className="bg-slate-50 border border-slate-300 text-slate-800 text-xs rounded-full px-3 py-2 focus:outline-none focus:border-sky-500"
          >
            <option value="">Load Template...</option>
            {PRESET_STRATEGIES.map((s) => (
              <option key={s.id} value={s.id}>
                [{s.engine === 'pine' ? 'Pine' : 'MT5'}] {s.name}
              </option>
            ))}
          </select>

          {savedStrategies.length > 0 && onSelectSavedStrategy && (
            <div className="inline-flex items-center gap-1">
              <select
                aria-label="Saved strategy library"
                value={savedStrategies.some((s) => s.id === activeStrategy.id) ? activeStrategy.id : ''}
                onChange={(e) => {
                  if (e.target.value) onSelectSavedStrategy(e.target.value);
                }}
                className="bg-sky-50 border border-sky-200 text-sky-900 text-xs font-medium rounded-full px-3 py-2 focus:outline-none focus:border-sky-500 max-w-[220px]"
              >
                <option value="">Saved Library ({savedStrategies.length})...</option>
                {savedStrategies.map((s) => (
                  <option key={s.id} value={s.id}>
                    [{s.engine === 'pine' ? 'Pine' : 'MT5'}] {s.name}
                  </option>
                ))}
              </select>
              {onDeleteSavedStrategy && savedStrategies.some((s) => s.id === activeStrategy.id) && (
                <button
                  type="button"
                  title="Delete active strategy from saved library"
                  aria-label="Delete active strategy from saved library"
                  onClick={() => onDeleteSavedStrategy(activeStrategy.id)}
                  className="p-2 text-slate-500 hover:text-rose-600 hover:bg-rose-50 border border-slate-200 rounded-full cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleDownloadSet}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export .set</span>
          </button>
          <button
            type="button"
            onClick={handleCompileAndSave}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            <span>Validate &amp; Save</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const updated = buildUpdatedStrategyFromDraft();
              onUpdateStrategy(updated);
              onLoadAndRunInWorkspace(updated);
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#0F233C] hover:bg-sky-700 rounded-full whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>Load &amp; Backtest</span>
          </button>
        </div>
      </div>

      {/* Main Split: Dark Spotlight Source Editor (like Panel 3 Dark Card) + White Inputs Bento */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 card-spotlight-navy rounded-2xl overflow-hidden flex flex-col text-white">
          <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2 text-slate-200">
              <span className="font-semibold text-white">{activeStrategy.name}</span>
              <span aria-hidden="true" className="opacity-40">·</span>
              <span className="text-cyan-300">
                {activeStrategy.engine === 'pine'
                  ? `Pine Script ${activeStrategy.version}`
                  : `MQL5 Expert Advisor v${activeStrategy.version}`}
              </span>
            </div>
            <div className="text-[11px] font-mono text-slate-400 tabular-nums">
              {codeDraft.split('\n').length} lines
            </div>
          </div>
          <label htmlFor="strategy-source-editor" className="sr-only">
            Strategy Source Code Editor
          </label>
          <textarea
            id="strategy-source-editor"
            value={codeDraft}
            onChange={(e) => setCodeDraft(e.target.value)}
            spellCheck={false}
            rows={20}
            className="w-full flex-1 bg-[#081525] text-slate-100 font-mono text-xs leading-6 p-4 focus:outline-none resize-y"
          />

          <div className="border-t border-white/10 bg-[#0A1A2D] p-4 space-y-1.5">
            <div className="text-xs font-semibold text-cyan-300">Compiler &amp; Sandbox Diagnostics</div>
            {activeStrategy.diagnostics.map((d, i) => (
              <div key={i} className="flex items-start gap-2 text-xs">
                {d.severity === 'error' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                ) : d.severity === 'warning' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-300 shrink-0 mt-0.5" />
                )}
                <span className="font-mono text-slate-400 tabular-nums">L{d.line}:</span>
                <span
                  className={
                    d.severity === 'error'
                      ? 'text-rose-300'
                      : d.severity === 'warning'
                        ? 'text-amber-200'
                        : 'text-slate-200'
                  }
                >
                  {d.message}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* White Bento Cards: Extracted Inputs & MT5 CLI Config */}
        <div className="space-y-5">
          <div className="card-white-bento rounded-2xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Extracted EA Inputs ({activeStrategy.params.length})
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Parsed strictly from this EA&apos;s source declarations.
              </p>
            </div>

            {activeStrategy.params.length === 0 ? (
              <p className="text-xs text-slate-500">
                No input parameters declared. Add input declarations and click Validate &amp; Save.
              </p>
            ) : (
              <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                {activeStrategy.params.map((p) => (
                  <div key={p.key} className="flex items-center justify-between gap-3">
                    <label
                      htmlFor={`lab-param-${p.key}`}
                      className="text-xs text-slate-700 truncate"
                      title={p.key}
                    >
                      {p.label}
                    </label>
                    {p.type === 'bool' ? (
                      <input
                        id={`lab-param-${p.key}`}
                        type="checkbox"
                        checked={Boolean(p.value)}
                        onChange={(e) => {
                          const updatedParams = activeStrategy.params.map((item) =>
                            item.key === p.key ? { ...item, value: e.target.checked } : item
                          );
                          onUpdateStrategy({ ...activeStrategy, params: updatedParams });
                        }}
                        className="h-4 w-4 accent-sky-600 rounded"
                      />
                    ) : p.type === 'string' ? (
                      <input
                        id={`lab-param-${p.key}`}
                        type="text"
                        value={String(p.value)}
                        onChange={(e) => {
                          const updatedParams = activeStrategy.params.map((item) =>
                            item.key === p.key ? { ...item, value: e.target.value } : item
                          );
                          onUpdateStrategy({ ...activeStrategy, params: updatedParams });
                        }}
                        className="w-28 bg-slate-50 border border-slate-300 rounded-md px-2.5 py-1 text-xs font-mono text-slate-900"
                      />
                    ) : (
                      <input
                        id={`lab-param-${p.key}`}
                        type="number"
                        value={Number(p.value)}
                        step={p.step ?? 1}
                        min={p.min}
                        max={p.max}
                        onChange={(e) => {
                          const num = parseFloat(e.target.value);
                          if (!Number.isFinite(num)) return;
                          const updatedParams = activeStrategy.params.map((item) =>
                            item.key === p.key ? { ...item, value: num } : item
                          );
                          onUpdateStrategy({ ...activeStrategy, params: updatedParams });
                        }}
                        className="w-24 bg-slate-50 border border-slate-300 rounded-md px-2.5 py-1 text-xs font-mono tabular-nums text-right text-slate-900"
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {activeStrategy.engine === 'mt5' && mt5IniPreview && (
            <div className="card-white-bento rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900">
                  MT5 Native Worker CLI Config
                </h3>
                <span className="text-[11px] font-mono text-sky-700 font-semibold">
                  {activeStrategy.usesDll ? 'DLL Blocked' : 'Sandbox Safe'}
                </span>
              </div>
              <p className="text-xs text-slate-600">
                Generated <code className="text-slate-900 font-semibold">tester.ini</code> for isolated Windows MT5 agent execution.
              </p>
              <pre className="bg-slate-900 text-cyan-100 rounded-xl p-3 text-[11px] font-mono whitespace-pre-wrap break-words overflow-x-auto max-h-48">
                {mt5IniPreview}
              </pre>

              <div className="pt-2 border-t border-slate-200 space-y-2">
                <input
                  ref={reportInputRef}
                  type="file"
                  accept=".htm,.html"
                  onChange={handleUploadMt5Report}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => reportInputRef.current?.click()}
                  className="w-full px-3 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full cursor-pointer"
                >
                  Import Native MT5 HTML Report
                </button>
                {mt5ReportMsg && <p className="text-xs text-emerald-700 font-medium">{mt5ReportMsg}</p>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
