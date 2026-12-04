import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CloudDownload,
  Download,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AppSection,
  DatasetInfo,
  DatasetStorageScope,
  MarketArchiveSummary,
  TickQuoteProvenance,
  TickRecord,
  Timeframe,
  UserDatasetCloudManifest,
} from '../types/quant';
import { sanitizeUserDatasetSymbol } from '../firebase';
import { inferTickQuoteProvenance, parseCsvTicks, TickValidationSummary } from '../engine/marketData';
import {
  buildNormalizedTicksCsv,
  buildNormalizedTicksJsonPayload,
  buildOhlcBarsCsv,
  filterMarketDatasets,
  filterTicksByDateWindow,
  validateDateWindow,
} from '../engine/archiveManagement';
import { downloadTextFile } from '../engine/reportExports';
import type { IntegrationSystemStatus } from '../engine/providerContracts';

function describeQuoteProvenance(qp: TickQuoteProvenance): { label: string; style: string } {
  switch (qp) {
    case 'authentic_bid_ask':
      return {
        label: 'Authentic Bid/Ask Quotes',
        style: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'executed_trade_estimated_spread':
      return {
        label: 'Executed Trades (Est. Spread)',
        style: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'ohlc_derived_estimated':
      return {
        label: 'OHLC-Derived (Est. Spread)',
        style: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      };
    case 'synthetic_simulator':
    default:
      return {
        label: 'Synthetic Sandbox',
        style: 'bg-amber-50 text-amber-800 border-amber-200',
      };
  }
}

function describeStorageScope(
  scope: DatasetStorageScope | undefined,
  manifest?: UserDatasetCloudManifest
): { label: string; style: string } {
  if (scope === 'cloud_persisted' || manifest) {
    if (manifest && !manifest.uploadComplete) {
      return {
        label: `Cloud Partial (${manifest.committedChunks}/${manifest.plannedChunks})`,
        style: 'bg-amber-50 text-amber-800 border-amber-300',
      };
    }
    const chunkCount = manifest?.chunkCount;
    return {
      label: chunkCount ? `Cloud Persisted (${chunkCount} chunks)` : 'Cloud Persisted',
      style: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    };
  }
  switch (scope) {
    case 'browser_cached':
      return {
        label: 'Browser Cached (Local)',
        style: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'shared_archive':
      return {
        label: 'Shared Archive',
        style: 'bg-cyan-50 text-cyan-800 border-cyan-200',
      };
    case 'session_only':
      return {
        label: 'Session Only (Unsaved)',
        style: 'bg-amber-50 text-amber-800 border-amber-300',
      };
    case 'synthetic_preset':
    default:
      return {
        label: 'Synthetic Preset',
        style: 'bg-slate-100 text-slate-700 border-slate-200',
      };
  }
}

interface MarketDataViewProps {
  datasets: DatasetInfo[];
  selectedSymbol: string;
  activeTicks: TickRecord[];
  totalLoadedTicks?: number;
  activeDateFrom?: string;
  activeDateTo?: string;
  activeTimeframe?: Timeframe;
  archiveSummaries?: Record<string, MarketArchiveSummary>;
  cloudUserManifests?: Record<string, UserDatasetCloudManifest>;
  onSelectSymbol: (symbol: string) => void;
  onUpdateDateWindow?: (dateFrom: string, dateTo: string) => void;
  onSyncLiveMarket: (symbol: string) => Promise<{ ok: boolean; message: string }>;
  onHydrateArchiveWindow?: (
    symbol: string,
    dateFrom: string,
    dateTo: string
  ) => Promise<{ ok: boolean; message: string }>;
  onLoadCustomTicks: (symbol: string, summary: TickValidationSummary, provider: string) => void;
  onDeleteDatasetOverride?: (symbol: string) => Promise<{ ok: boolean; message: string }>;
  onOpenSection?: (section: AppSection) => void;
}

const TICK_SCHEMA_FIELDS = [
  { field: 'Timestamp UTC', purpose: 'Exact event time (millisecond precision)' },
  { field: 'Symbol', purpose: 'Canonical instrument identifier' },
  { field: 'Bid', purpose: 'Buying-side market quote' },
  { field: 'Ask', purpose: 'Selling-side market quote' },
  { field: 'Last', purpose: 'Last traded price, where available' },
  { field: 'Volume', purpose: 'Tick / trade volume information' },
  { field: 'Flags', purpose: 'Tick event provenance flags' },
  { field: 'Data source', purpose: 'Single broker or institutional provider' },
  { field: 'Quality status', purpose: 'Validation audit result (valid / gap / filtered)' },
];

export const MarketDataView: React.FC<MarketDataViewProps> = ({
  datasets,
  selectedSymbol,
  activeTicks,
  totalLoadedTicks,
  activeDateFrom = '2025-01-01',
  activeDateTo = '2025-01-14',
  activeTimeframe = 'H1',
  archiveSummaries = {},
  cloudUserManifests = {},
  onSelectSymbol,
  onUpdateDateWindow,
  onHydrateArchiveWindow,
  onLoadCustomTicks,
  onDeleteDatasetOverride,
  onOpenSection,
}) => {
  const [hydratingArchive, setHydratingArchive] = useState(false);
  const [deletingSymbol, setDeletingSymbol] = useState<string | null>(null);
  const [windowFrom, setWindowFrom] = useState(activeDateFrom);
  const [windowTo, setWindowTo] = useState(activeDateTo);
  const [customUploadSymbol, setCustomUploadSymbol] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [assetFilter, setAssetFilter] = useState<string>('all');
  const [provenanceFilter, setProvenanceFilter] = useState<
    'all' | 'shared_archive' | TickQuoteProvenance
  >('all');
  const [statusMessage, setStatusMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationSystemStatus | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setWindowFrom(activeDateFrom);
    setWindowTo(activeDateTo);
  }, [activeDateFrom, activeDateTo]);

  useEffect(() => {
    fetch('/api/integrations/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: IntegrationSystemStatus | null) => {
        if (d) setIntegrations(d);
      })
      .catch(() => {});
  }, []);

  const filteredDatasets = useMemo(
    () =>
      filterMarketDatasets(datasets, archiveSummaries, {
        search: searchQuery,
        assetClass: assetFilter,
        provenance: provenanceFilter,
      }),
    [datasets, archiveSummaries, searchQuery, assetFilter, provenanceFilter]
  );

  const selectedDataset =
    datasets.find((d) => d.symbol === selectedSymbol) || datasets[0];
  const selectedArchive = archiveSummaries[selectedSymbol];
  const selectedCloudManifest = cloudUserManifests[selectedSymbol];
  const decimals = selectedDataset.pipSize < 0.001 ? 5 : 2;
  const totalArchiveTicks = datasets.reduce((sum, d) => sum + d.tickCount, 0);

  const windowValidation = useMemo(
    () => validateDateWindow(windowFrom, windowTo),
    [windowFrom, windowTo]
  );

  const windowedTicks = useMemo(
    () =>
      activeTicks.length > 0 && validateDateWindow(activeDateFrom, activeDateTo).valid
        ? filterTicksByDateWindow(activeTicks, activeDateFrom, activeDateTo)
        : activeTicks,
    [activeTicks, activeDateFrom, activeDateTo]
  );
  const displayTicks = windowedTicks.length > 0 ? windowedTicks : [];

  const handleApplyWindow = () => {
    if (!windowValidation.valid) {
      setStatusMessage({
        ok: false,
        text: windowValidation.error || 'Invalid date range selected.',
      });
      return;
    }
    onUpdateDateWindow?.(windowFrom, windowTo);
    setStatusMessage({
      ok: true,
      text: `Updated active analysis date window for ${selectedSymbol} to ${windowFrom} → ${windowTo}.`,
    });
  };

  const handleResetBounds = () => {
    const boundFrom = selectedDataset.dateFrom || activeDateFrom;
    const boundTo = selectedDataset.dateTo || activeDateTo;
    setWindowFrom(boundFrom);
    setWindowTo(boundTo);
    onUpdateDateWindow?.(boundFrom, boundTo);
    setStatusMessage({
      ok: true,
      text: `Reset active date window to ${selectedSymbol} bounds (${boundFrom} → ${boundTo}).`,
    });
  };

  const handleHydrateWindow = async () => {
    if (!onHydrateArchiveWindow) return;
    if (!windowValidation.valid) {
      setStatusMessage({
        ok: false,
        text: windowValidation.error || 'Invalid date range selected.',
      });
      return;
    }
    setHydratingArchive(true);
    setStatusMessage(null);
    const res = await onHydrateArchiveWindow(selectedSymbol, windowFrom, windowTo);
    setStatusMessage({ text: res.message, ok: res.ok });
    setHydratingArchive(false);
  };

  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size === 0) {
      setStatusMessage({
        ok: false,
        text: `${file.name}: CSV file is empty.`,
      });
      e.target.value = '';
      return;
    }
    const rawTarget = customUploadSymbol.trim() || selectedSymbol;
    const targetSymbol = sanitizeUserDatasetSymbol(rawTarget);
    try {
      const text = await file.text();
      const summary = parseCsvTicks(text, targetSymbol, `CSV: ${file.name}`);
      const warningSuffix =
        summary.validationWarnings.length > 0
          ? ` Warnings: ${summary.validationWarnings.slice(0, 3).join(' ')}`
          : '';

      if (summary.ticks.length === 0) {
        setStatusMessage({
          ok: false,
          text: `No valid tick rows parsed from ${file.name} for ${targetSymbol} (${summary.recordsReceived} rows inspected, ${summary.recordsRejected} rejected). Expected CSV columns: timestamp,bid,ask,last,volume.${warningSuffix}`,
        });
      } else {
        onLoadCustomTicks(targetSymbol, summary, `Uploaded CSV: ${file.name}`);
        setCustomUploadSymbol('');
        setStatusMessage({
          ok: true,
          text: `Ingested ${summary.recordsAccepted}/${summary.recordsReceived} rows into ${targetSymbol} (${summary.recordsRejected} rejected, ${summary.recordsNormalized} normalized, ${summary.gapsDetected} gaps; fingerprint ${summary.fingerprint}). Cloud/browser persistence runs in the background.${warningSuffix}`,
        });
      }
    } catch {
      setStatusMessage({
        ok: false,
        text: `Unable to read file ${file.name}.`,
      });
    }
    e.target.value = '';
  };

  const triggerDownload = (content: string, mime: string, filename: string) => {
    downloadTextFile(content, filename, mime);
  };

  const handleExportNormalizedCsv = () => {
    if (displayTicks.length === 0) {
      setStatusMessage({
        ok: false,
        text: `No ticks available inside ${activeDateFrom} → ${activeDateTo} for ${selectedSymbol} to export.`,
      });
      return;
    }
    const csv = buildNormalizedTicksCsv(displayTicks, decimals, selectedDataset.quoteProvenance);
    triggerDownload(
      csv,
      'text/csv;charset=utf-8',
      `${selectedSymbol}_${activeDateFrom}_to_${activeDateTo}_ticks.csv`
    );
    setStatusMessage({
      ok: true,
      text: `Exported ${displayTicks.length.toLocaleString()} normalized ticks for ${selectedSymbol} (${activeDateFrom} → ${activeDateTo}).`,
    });
  };

  const handleExportOhlcBarsCsv = () => {
    if (displayTicks.length === 0) {
      setStatusMessage({
        ok: false,
        text: `No ticks available inside ${activeDateFrom} → ${activeDateTo} to aggregate into ${activeTimeframe} bars.`,
      });
      return;
    }
    const { csv, barCount } = buildOhlcBarsCsv(
      displayTicks,
      selectedSymbol,
      activeTimeframe,
      decimals
    );
    if (barCount === 0) {
      setStatusMessage({
        ok: false,
        text: `Unable to aggregate ${activeTimeframe} OHLC bars from ${displayTicks.length} ticks.`,
      });
      return;
    }
    triggerDownload(
      csv,
      'text/csv;charset=utf-8',
      `${selectedSymbol}_${activeTimeframe}_${activeDateFrom}_to_${activeDateTo}_bars.csv`
    );
    setStatusMessage({
      ok: true,
      text: `Exported ${barCount.toLocaleString()} ${activeTimeframe} OHLC bars for ${selectedSymbol} (${activeDateFrom} → ${activeDateTo}).`,
    });
  };

  const handleExportNormalizedJson = () => {
    if (displayTicks.length === 0) {
      setStatusMessage({
        ok: false,
        text: `No ticks available inside ${activeDateFrom} → ${activeDateTo} for ${selectedSymbol} JSON export.`,
      });
      return;
    }
    const payload = buildNormalizedTicksJsonPayload({
      dataset: selectedDataset,
      ticks: displayTicks,
      dateFrom: activeDateFrom,
      dateTo: activeDateTo,
    });
    triggerDownload(
      JSON.stringify(payload, null, 2),
      'application/json',
      `${selectedSymbol}_${activeDateFrom}_to_${activeDateTo}_ticks.json`
    );
    setStatusMessage({
      ok: true,
      text: `Exported ${payload.tickCount.toLocaleString()} JSON ticks with provenance "${payload.quoteProvenance}" (${payload.storageScope}).`,
    });
  };

  const selectedScopeBadge = describeStorageScope(
    selectedCloudManifest ? 'cloud_persisted' : selectedDataset.storageScope,
    selectedCloudManifest
  );
  const canStreamCloudWindow = Boolean((selectedArchive || selectedCloudManifest) && onHydrateArchiveWindow);

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Dark Spotlight Summary Hero Card (Panel 3 Accent) */}
      <section className="card-spotlight-navy rounded-2xl p-5 text-white flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-[11px] font-mono uppercase tracking-wider text-cyan-300">
            {totalArchiveTicks > 0
              ? `Tick Lakehouse · ${totalArchiveTicks.toLocaleString()} Verified Historical / Downloaded Ticks`
              : 'Synthetic Sandbox Mode · Upload Broker CSV or Sync BTCUSDT / ETHUSDT'}
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white">
            Historical Market Data &amp; Tick Provenance Centre
          </h2>
          <p className="text-xs text-slate-300 max-w-2xl">
            Synthetic, OHLC-derived Spot bars, shared multi-year archives, and personal cloud/cached CSV tick feeds are strictly separated with full provenance tracking.
          </p>
          {integrations && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-[10px] font-mono">
              {integrations.providers
                .filter((p) => p.category === 'market_data')
                .map((p) => (
                  <span
                    key={p.id}
                    className={`px-2 py-0.5 rounded-full border ${
                      p.state === 'READY'
                        ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                        : 'bg-amber-500/15 border-amber-400/35 text-amber-200'
                    }`}
                  >
                    {p.label}: {p.state}
                  </span>
                ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              setStatusMessage({
                ok: false,
                text: 'Live market feeds are disconnected in this workflow. Select a Synthetic Sandbox preset or upload a historical Broker Tick CSV.',
              });
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-300 bg-white/5 border border-white/15 rounded-full whitespace-nowrap cursor-pointer"
            title="Live external market feeds remain disconnected; use synthetic presets or uploaded CSVs"
          >
            <RefreshCw className="w-3.5 h-3.5 opacity-60" />
            <span>Live Feeds Disconnected</span>
          </button>

          <input
            type="text"
            aria-label="Custom CSV upload symbol override"
            placeholder={`Symbol (${selectedSymbol})`}
            value={customUploadSymbol}
            onChange={(e) => setCustomUploadSymbol(e.target.value.toUpperCase())}
            className="w-36 bg-white/10 border border-cyan-400/30 text-white placeholder:text-slate-300/80 rounded-full px-3 py-2 text-xs font-mono focus:outline-none focus:border-cyan-300"
          />

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,.txt"
            onChange={handleCsvUpload}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 rounded-full whitespace-nowrap cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Upload Tick CSV</span>
          </button>

          {onOpenSection && (
            <>
              <button
                type="button"
                onClick={() => onOpenSection('workspace')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-sky-600/80 hover:bg-sky-500 border border-sky-300/30 rounded-full whitespace-nowrap cursor-pointer"
              >
                <span>Backtest {selectedSymbol}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onOpenSection('optimisation')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-cyan-100 bg-white/10 hover:bg-white/15 border border-white/20 rounded-full whitespace-nowrap cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Optimise</span>
              </button>
            </>
          )}
        </div>
      </section>

      {statusMessage && (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-xs flex items-center gap-2 border ${
            statusMessage.ok
              ? 'card-white-bento text-slate-800 border-emerald-200'
              : 'bg-amber-50 text-amber-900 border-amber-300'
          }`}
        >
          {statusMessage.ok ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* White Bento Card: Instruments Table */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-slate-900">Available Tick Datasets</h3>
              <span className="text-[11px] font-mono text-slate-500">
                ({filteredDatasets.length} of {datasets.length})
              </span>
            </div>
            <span className="text-xs text-slate-500">
              Select an instrument to inspect storage scope, tick provenance, spread bounds, and gaps
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter tick datasets"
                placeholder="Search symbol or provider..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-white border border-slate-300 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900"
              />
            </div>

            <select
              aria-label="Filter dataset asset class"
              value={assetFilter}
              onChange={(e) => setAssetFilter(e.target.value)}
              className="bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800"
            >
              <option value="all">All Asset Classes</option>
              <option value="Forex">Forex</option>
              <option value="Commodities">Commodities</option>
              <option value="Crypto">Crypto</option>
              <option value="Indices">Indices</option>
            </select>

            <select
              aria-label="Filter dataset provenance"
              value={provenanceFilter}
              onChange={(e) =>
                setProvenanceFilter(
                  e.target.value as 'all' | 'shared_archive' | TickQuoteProvenance
                )
              }
              className="bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800"
            >
              <option value="all">All Provenance Tiers</option>
              <option value="shared_archive">Shared Multi-Year Archives</option>
              <option value="authentic_bid_ask">Authentic Bid/Ask Quotes</option>
              <option value="executed_trade_estimated_spread">
                Executed Trades (Est. Spread)
              </option>
              <option value="ohlc_derived_estimated">OHLC-Derived (Est. Spread)</option>
              <option value="synthetic_simulator">Synthetic Sandbox</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-600 bg-slate-50">
                <th className="py-2.5 px-4 font-semibold">Symbol</th>
                <th className="py-2.5 px-3 font-semibold">Provenance &amp; Storage</th>
                <th className="py-2.5 px-3 font-semibold">Data Provider &amp; Notes</th>
                <th className="py-2.5 px-3 font-semibold">Coverage</th>
                <th className="py-2.5 px-3 font-semibold text-right">Real Ticks</th>
                <th className="py-2.5 px-3 font-semibold text-right">Spread (Min/Avg/Max)</th>
                <th className="py-2.5 px-3 font-semibold text-right">Gaps / Dups</th>
                <th className="py-2.5 px-4 font-semibold text-right">Quality</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredDatasets.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-6 px-4 text-center text-slate-500">
                    No datasets match the active search or filter settings.
                  </td>
                </tr>
              ) : (
                filteredDatasets.map((ds) => {
                  const isSelected = ds.symbol === selectedSymbol;
                  const sharedArchive = archiveSummaries[ds.symbol];
                  const userCloudManifest = cloudUserManifests[ds.symbol];
                  const resolvedQuoteProv: TickQuoteProvenance =
                    sharedArchive?.quoteProvenance ||
                    ds.quoteProvenance ||
                    (ds.isSynthetic
                      ? 'synthetic_simulator'
                      : ds.provenanceType === 'uploaded'
                        ? 'authentic_bid_ask'
                        : ds.provenanceType === 'downloaded'
                          ? inferTickQuoteProvenance(undefined, ds.provider)
                          : 'synthetic_simulator');
                  const qpInfo = describeQuoteProvenance(resolvedQuoteProv);
                  const provenanceBadge =
                    sharedArchive && resolvedQuoteProv === 'authentic_bid_ask'
                      ? 'bg-cyan-50 text-cyan-800 border-cyan-300'
                      : qpInfo.style;
                  const provenanceText = sharedArchive
                    ? `${qpInfo.label} (${sharedArchive.chunkCount} chunks)`
                    : qpInfo.label;

                  const scopeBadge = describeStorageScope(
                    userCloudManifest
                      ? 'cloud_persisted'
                      : ds.storageScope || (sharedArchive ? 'shared_archive' : ds.isSynthetic ? 'synthetic_preset' : 'session_only'),
                    userCloudManifest
                  );

                  const canDeletePrivate =
                    Boolean(onDeleteDatasetOverride) &&
                    !ds.isSynthetic &&
                    (Boolean(userCloudManifest) ||
                      ds.storageScope === 'cloud_persisted' ||
                      ds.storageScope === 'browser_cached' ||
                      ds.storageScope === 'session_only' ||
                      !sharedArchive);

                  return (
                    <tr
                      key={ds.symbol}
                      onClick={() => onSelectSymbol(ds.symbol)}
                      className={`cursor-pointer transition-colors ${
                        isSelected ? 'bg-sky-100/70' : 'hover:bg-sky-50/50'
                      }`}
                    >
                      <td className="py-2.5 px-4 font-mono font-bold text-slate-900">
                        {ds.symbol}
                        <div className="font-sans font-normal text-[11px] text-slate-500">
                          {ds.assetClass}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap space-y-1">
                        <div>
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold border ${provenanceBadge}`}
                          >
                            {provenanceText}
                          </span>
                        </div>
                        <div>
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-medium border ${scopeBadge.style}`}
                          >
                            {scopeBadge.label}
                          </span>
                        </div>
                        {ds.isIncomplete && (
                          <div className="text-[10px] text-amber-700 font-medium">
                            Incomplete Archive
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        <div className="font-medium">{ds.provider}</div>
                        <div className="text-[11px] text-slate-500">{ds.licenseNote}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {ds.dateFrom} → {ds.dateTo}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-900">
                        {ds.tickCount > 0 ? ds.tickCount.toLocaleString() : '0 (Sim)'}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-700 whitespace-nowrap">
                        {ds.spreadMinPips !== undefined && ds.spreadMaxPips !== undefined
                          ? `${ds.spreadMinPips} / ${ds.avgSpreadPips} / ${ds.spreadMaxPips}p`
                          : `${ds.avgSpreadPips}p nominal`}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-500">
                        {ds.gapsDetected} / {ds.duplicatesRemoved}
                      </td>
                      <td
                        className={`py-2.5 px-4 font-mono tabular-nums text-right font-bold ${
                          ds.isSynthetic ? 'text-amber-700' : 'text-emerald-700'
                        }`}
                      >
                        <div className="inline-flex items-center justify-end gap-2">
                          <span>{ds.isSynthetic ? 'SYNTH' : `${ds.qualityScore.toFixed(1)}%`}</span>
                          {canDeletePrivate && (
                            <button
                              type="button"
                              disabled={deletingSymbol === ds.symbol}
                              title={`Delete saved private dataset & cloud chunks for ${ds.symbol}`}
                              aria-label={`Delete saved dataset ${ds.symbol}`}
                              onClick={async (ev) => {
                                ev.stopPropagation();
                                if (!onDeleteDatasetOverride) return;
                                setDeletingSymbol(ds.symbol);
                                try {
                                  const res = await onDeleteDatasetOverride(ds.symbol);
                                  setStatusMessage({
                                    ok: res.ok,
                                    text: res.message,
                                  });
                                } finally {
                                  setDeletingSymbol(null);
                                }
                              }}
                              className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-40"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Date Window Selection, Cloud Streaming & Bounds Reset Bar */}
      <section className="card-white-bento rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs border border-cyan-200">
        <div className="space-y-0.5">
          <div className="font-bold text-slate-900 flex items-center gap-1.5">
            <CloudDownload className="w-4 h-4 text-cyan-700" />
            <span>
              {selectedArchive
                ? `Shared Multi-Year Tick Archive — ${selectedArchive.symbol} (${selectedArchive.totalTicks.toLocaleString()} ticks · ${new Date(selectedArchive.fromUtc).toISOString().slice(0, 10)} → ${new Date(selectedArchive.toUtc).toISOString().slice(0, 10)})`
                : selectedCloudManifest
                  ? `Private Cloud Dataset — ${selectedCloudManifest.symbol} (${selectedCloudManifest.totalTicks.toLocaleString()} ticks · ${new Date(selectedCloudManifest.fromUtc).toISOString().slice(0, 10)} → ${new Date(selectedCloudManifest.toUtc).toISOString().slice(0, 10)})`
                  : `Active Analysis Date Window — ${selectedDataset.symbol} (${selectedDataset.dateFrom} → ${selectedDataset.dateTo})`}
            </span>
          </div>
          <p className="text-slate-600">
            {canStreamCloudWindow
              ? 'Select an active date window for backtests/exports, or stream specific chunks from Firestore into workspace memory.'
              : 'Filter active preview, exports, and workspace simulation date bounds.'}
          </p>
          {!windowValidation.valid && (
            <p className="text-rose-700 font-medium">{windowValidation.error}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <input
            type="date"
            aria-label="Archive window start date"
            value={windowFrom}
            onChange={(e) => setWindowFrom(e.target.value)}
            className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 font-mono text-slate-800"
          />
          <span className="text-slate-400">→</span>
          <input
            type="date"
            aria-label="Archive window end date"
            value={windowTo}
            onChange={(e) => setWindowTo(e.target.value)}
            className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 font-mono text-slate-800"
          />
          {onUpdateDateWindow && (
            <button
              type="button"
              onClick={handleApplyWindow}
              disabled={!windowValidation.valid}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 disabled:opacity-40 cursor-pointer"
            >
              <span>Apply Window</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleResetBounds}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 cursor-pointer"
          >
            <span>Reset Bounds</span>
          </button>
          {canStreamCloudWindow && (
            <button
              type="button"
              onClick={() => void handleHydrateWindow()}
              disabled={hydratingArchive || !windowValidation.valid}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full font-semibold text-white bg-[#0F233C] hover:bg-[#17365B] disabled:opacity-50 cursor-pointer"
            >
              <CloudDownload className="w-3.5 h-3.5 text-cyan-300" />
              <span>{hydratingArchive ? 'Streaming...' : 'Load Date Window'}</span>
            </button>
          )}
        </div>
      </section>

      {selectedDataset.missingPeriods && selectedDataset.missingPeriods.length > 0 && (
        <section className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-2 text-xs">
          <div className="font-bold text-amber-900 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              Missing Trading Periods Detected in {selectedDataset.symbol} (
              {selectedDataset.missingPeriods.length} gaps)
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 font-mono text-[11px] text-amber-900">
            {selectedDataset.missingPeriods.slice(0, 6).map((gap, i) => (
              <div key={i} className="bg-white/70 border border-amber-200 rounded-lg px-2.5 py-1.5">
                {new Date(gap.fromUtc).toISOString().slice(0, 16).replace('T', ' ')} →{' '}
                {new Date(gap.toUtc).toISOString().slice(0, 16).replace('T', ' ')} ({gap.durationMinutes}m)
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Dataset Data Quality Report */}
      {(() => {
        const dq = selectedDataset.dataQualityReport;
        const accepted = dq ? dq.recordsAccepted : activeTicks.length;
        const rejected = dq ? dq.recordsRejected : selectedDataset.duplicatesRemoved;
        const normalized = dq ? dq.recordsNormalized : 0;
        const received = dq ? dq.recordsReceived : accepted + rejected;
        const reasons = dq?.rejectionReasons ?? {
          malformedRow: 0,
          invalidTimestamp: 0,
          invalidQuote: 0,
          crossedSpread: 0,
          duplicate: selectedDataset.duplicatesRemoved,
        };
        const warnings =
          dq?.validationWarnings ??
          (selectedDataset.isSynthetic
            ? [
                'Active feed is generated by the deterministic synthetic test simulator (non-historical development mode).',
              ]
            : []);

        return (
          <section className="card-white-bento rounded-2xl p-5 space-y-3" aria-label="Dataset Data Quality Report">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Data Quality &amp; Integrity Report — {selectedDataset.symbol}
                </h3>
                <p className="text-xs text-slate-500">
                  Source: <span className="font-medium text-slate-700">{dq?.datasetSource ?? selectedDataset.provider}</span>
                  {dq?.fingerprint && (
                    <>
                      {' · '}Fingerprint: <span className="font-mono text-slate-700">{dq.fingerprint}</span>
                    </>
                  )}
                  {dq?.validatedAtUtc && (
                    <>
                      {' · '}Validated: <span className="font-mono text-slate-700">{dq.validatedAtUtc.slice(0, 19).replace('T', ' ')} UTC</span>
                    </>
                  )}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${selectedScopeBadge.style}`}>
                  {selectedScopeBadge.label}
                </span>
                <span
                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                    rejected === 0 && !selectedDataset.isIncomplete
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-amber-50 border-amber-200 text-amber-800'
                  }`}
                >
                  {selectedDataset.isSynthetic
                    ? 'SYNTHETIC SESSION AUDIT'
                    : rejected > 0 || selectedDataset.gapsDetected > 0 || selectedDataset.isIncomplete
                      ? `${rejected} REJECTED · ${selectedDataset.gapsDetected} GAPS${selectedDataset.isIncomplete ? ' · PARTIAL' : ''}`
                      : 'CLEAN HISTORICAL FEED'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Received</div>
                <div className="font-mono tabular-nums font-bold text-slate-900">{received.toLocaleString()}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Accepted</div>
                <div className="font-mono tabular-nums font-bold text-emerald-700">{accepted.toLocaleString()}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Rejected</div>
                <div className="font-mono tabular-nums font-bold text-rose-700">{rejected.toLocaleString()}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Normalized</div>
                <div className="font-mono tabular-nums font-bold text-sky-700">{normalized.toLocaleString()}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Bad / Crossed Quotes</div>
                <div className="font-mono tabular-nums font-bold text-slate-800">
                  {(reasons.malformedRow + reasons.invalidTimestamp + reasons.invalidQuote + reasons.crossedSpread).toLocaleString()}
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[11px] text-slate-500">Dups / Missing Gaps</div>
                <div className="font-mono tabular-nums font-bold text-slate-800">
                  {reasons.duplicate.toLocaleString()} / {selectedDataset.gapsDetected.toLocaleString()}
                </div>
              </div>
            </div>

            {warnings.length > 0 && (
              <ul className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 list-disc list-inside space-y-0.5">
                {warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </section>
        );
      })()}

      {/* Tick Stream Sample + Internal Schema */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <section className="lg:col-span-2 card-white-bento rounded-2xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                {selectedDataset.isSynthetic
                  ? `Synthetic Sandbox Stream Preview (${selectedSymbol} · Non-Historical)`
                  : `Normalized Tick Stream Preview (${selectedSymbol})`}
              </h3>
              <span className="text-xs font-mono tabular-nums text-slate-500">
                Showing {Math.min(25, displayTicks.length)} of {displayTicks.length.toLocaleString()} in-window ticks
                {typeof totalLoadedTicks === 'number' && totalLoadedTicks > displayTicks.length
                  ? ` (${totalLoadedTicks.toLocaleString()} loaded total)`
                  : ''}{' '}
                · Window {activeDateFrom} → {activeDateTo}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleExportNormalizedCsv}
                disabled={displayTicks.length === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 rounded-md cursor-pointer disabled:opacity-40"
              >
                <Download className="w-3 h-3" />
                <span>Export Ticks CSV</span>
              </button>
              <button
                type="button"
                onClick={handleExportOhlcBarsCsv}
                disabled={displayTicks.length === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-md cursor-pointer disabled:opacity-40"
              >
                <Download className="w-3 h-3" />
                <span>Export {activeTimeframe} Bars CSV</span>
              </button>
              <button
                type="button"
                onClick={handleExportNormalizedJson}
                disabled={displayTicks.length === 0}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-md cursor-pointer disabled:opacity-40"
              >
                <Download className="w-3 h-3" />
                <span>Export JSON</span>
              </button>
            </div>
          </div>
          <div className="overflow-x-auto max-h-80">
            {displayTicks.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No ticks fall inside <span className="font-mono font-semibold">{activeDateFrom} → {activeDateTo}</span>. Adjust the date window above, click Reset Bounds, or Load Date Window to stream archived chunks.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="py-2 px-3 font-semibold">Timestamp UTC</th>
                    <th className="py-2 px-3 font-semibold">Symbol</th>
                    <th className="py-2 px-3 font-semibold text-right">Bid</th>
                    <th className="py-2 px-3 font-semibold text-right">Ask</th>
                    <th className="py-2 px-3 font-semibold text-right">Vol</th>
                    <th className="py-2 px-3 font-semibold">Source</th>
                    <th className="py-2 px-3 font-semibold">Quality</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                  {displayTicks.slice(0, 25).map((t, i) => (
                    <tr key={i} className="hover:bg-sky-50/50">
                      <td className="py-1.5 px-3 text-slate-700">
                        {new Date(t.timestampUtc).toISOString().replace('T', ' ').slice(0, 23)}
                      </td>
                      <td className="py-1.5 px-3 text-slate-900 font-medium">{t.symbol}</td>
                      <td className="py-1.5 px-3 text-right text-slate-800">
                        {t.bid.toFixed(decimals)}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-800">
                        {t.ask.toFixed(decimals)}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-600">
                        {t.volume.toFixed(2)}
                      </td>
                      <td className="py-1.5 px-3 text-slate-500 truncate max-w-[160px]" title={t.source}>
                        {t.source}
                      </td>
                      <td className="py-1.5 px-3 text-emerald-700 font-medium">{t.qualityStatus}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        <section className="card-white-bento rounded-2xl p-5 space-y-3">
          <h3 className="text-sm font-bold text-slate-900">
            Canonical Internal Tick Schema
          </h3>
          <p className="text-xs text-slate-600">
            Standardized columnar tick storage layout used across private user Firestore chunks, shared archives, and OHLC aggregation.
          </p>
          <div className="divide-y divide-slate-200 text-xs">
            {TICK_SCHEMA_FIELDS.map((item) => (
              <div key={item.field} className="py-2 flex items-start justify-between gap-3">
                <span className="font-mono font-semibold text-slate-900 whitespace-nowrap">
                  {item.field}
                </span>
                <span className="text-slate-600 text-right">{item.purpose}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};

