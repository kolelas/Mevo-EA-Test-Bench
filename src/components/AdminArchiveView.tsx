import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarPlus,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  DownloadCloud,
  Eye,
  EyeOff,
  Layers,
  PauseCircle,
  Play,
  Search,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  ArchiveSourceId,
  DataQualitySummary,
  MarketArchiveChunkRecord,
  MarketArchiveSummary,
  TickQuoteProvenance,
} from '../types/quant';
import { ARCHIVE_INSTRUMENT_PRESETS, resolveArchiveInstrumentPreset } from '../engine/archiveImporters';
import {
  computeChunkCoverageGaps,
  computeNextArchiveExtensionRange,
  filterAdminArchives,
} from '../engine/archiveManagement';
import {
  deleteAdminArchiveChunk,
  deleteAdminMarketArchive,
  getFreshIdToken,
  saveAdminMarketArchiveBatch,
} from '../firebase';

function formatProvenanceBadgeLabel(provenance?: TickQuoteProvenance): string {
  switch (provenance) {
    case 'executed_trade_estimated_spread':
      return 'Executed Trades (Est. Spread)';
    case 'ohlc_derived_estimated':
      return 'OHLC-Derived (Est. Spread)';
    case 'synthetic_simulator':
      return 'Synthetic Sandbox';
    case 'authentic_bid_ask':
    default:
      return 'Authentic Bid/Ask';
  }
}

function splitCsvLinesIntoBatches(csvText: string, maxBatchBytes = 3_500_000): string[] {
  const lines = csvText.split(/\r?\n/);
  const batches: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    const lineBytes = new TextEncoder().encode(line).length + 1;
    if (current.length > 0 && currentBytes + lineBytes > maxBatchBytes) {
      batches.push(current.join('\n'));
      current = [line];
      currentBytes = lineBytes;
    } else {
      current.push(line);
      currentBytes += lineBytes;
    }
  }
  if (current.length > 0) {
    batches.push(current.join('\n'));
  }
  return batches;
}

interface AdminArchiveViewProps {
  adminUid: string;
  archives: MarketArchiveSummary[];
  onRefreshArchives: () => Promise<void>;
}

function enumerateDaysUtc(fromStr: string, toStr: string): string[] {
  const [fy, fm, fd] = fromStr.split('-').map(Number);
  const [ty, tm, td] = toStr.split('-').map(Number);
  if (!fy || !fm || !fd || !ty || !tm || !td) return [];
  const start = Date.UTC(fy, fm - 1, fd);
  const end = Date.UTC(ty, tm - 1, td);
  if (end < start) return [];
  const days: string[] = [];
  for (let ms = start; ms <= end; ms += 86_400_000) {
    const d = new Date(ms);
    days.push(
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
        d.getUTCDate()
      ).padStart(2, '0')}`
    );
  }
  return days;
}

function enumerateMonthsUtc(fromStr: string, toStr: string): string[] {
  const [fy, fm] = fromStr.split('-').map(Number);
  const [ty, tm] = toStr.split('-').map(Number);
  if (!fy || !fm || !ty || !tm) return [];
  const months: string[] = [];
  let y = fy;
  let m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    if (months.length > 240) break;
  }
  return months;
}

export const AdminArchiveView: React.FC<AdminArchiveViewProps> = ({
  adminUid,
  archives,
  onRefreshArchives,
}) => {
  const [source, setSource] = useState<'dukascopy' | 'binance_vision'>('dukascopy');
  const [symbol, setSymbol] = useState('EURUSD');
  const [customSymbol, setCustomSymbol] = useState('');
  const [fromDate, setFromDate] = useState('2025-01-01');
  const [toDate, setToDate] = useState('2025-01-07');
  const [binanceGranularity, setBinanceGranularity] = useState<'day' | 'month'>('month');
  const [csvQuoteProvenance, setCsvQuoteProvenance] = useState<
    'authentic_bid_ask' | 'executed_trade_estimated_spread'
  >('authentic_bid_ask');
  const [publishOnImport, setPublishOnImport] = useState(true);

  const [searchQuery, setSearchQuery] = useState('');
  const [assetFilter, setAssetFilter] = useState<string>('all');
  const [visibilityFilter, setVisibilityFilter] = useState<'all' | 'published' | 'draft'>('all');
  const [provenanceFilter, setProvenanceFilter] = useState<'all' | TickQuoteProvenance>('all');
  const [expandedSymbol, setExpandedSymbol] = useState<string | null>(null);
  const [deletingChunkKey, setDeletingChunkKey] = useState<string | null>(null);

  const [importing, setImporting] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [progressPct, setProgressPct] = useState(0);
  const [statusBanner, setStatusBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const cancelRef = useRef(false);
  const csvFileRef = useRef<HTMLInputElement>(null);

  const effectiveSymbol = (customSymbol.trim() || symbol).toUpperCase();
  const presetSymbols = useMemo(() => Object.keys(ARCHIVE_INSTRUMENT_PRESETS), []);

  const totalStoredTicks = useMemo(
    () => archives.reduce((sum, a) => sum + (a.totalTicks || 0), 0),
    [archives]
  );

  const filteredArchives = useMemo(
    () =>
      filterAdminArchives(archives, {
        search: searchQuery,
        assetClass: assetFilter,
        visibility: visibilityFilter,
        provenance: provenanceFilter,
      }),
    [archives, searchQuery, assetFilter, visibilityFilter, provenanceFilter]
  );

  const handleStartArchiveImport = async () => {
    const cleanSym = effectiveSymbol.replace(/[^A-Z0-9]/g, '');
    if (cleanSym.length < 3) {
      setStatusBanner({ ok: false, text: 'Enter a valid symbol (3-16 uppercase characters).' });
      return;
    }

    const targets =
      source === 'binance_vision' && binanceGranularity === 'month'
        ? enumerateMonthsUtc(fromDate, toDate)
        : enumerateDaysUtc(fromDate, toDate);

    if (targets.length === 0) {
      setStatusBanner({
        ok: false,
        text: 'Select a valid chronological date range (From Date <= To Date).',
      });
      return;
    }

    cancelRef.current = false;
    setImporting(true);
    setProgressPct(0);
    setStatusBanner(null);

    const preset = resolveArchiveInstrumentPreset(cleanSym);
    let cumulativeTicks = 0;
    let cumulativeChunks = 0;
    let errorsCount = 0;
    let lastError = '';
    const collectedWarnings: string[] = [];

    try {
      for (let idx = 0; idx < targets.length; idx++) {
        if (cancelRef.current) {
          setStatusBanner({
            ok: true,
            text: `Paused after ${idx}/${targets.length} batches. ${cumulativeTicks.toLocaleString()} ticks saved to Firestore.`,
          });
          break;
        }

        const targetDate = targets[idx];
        setProgressText(
          `[${idx + 1}/${targets.length}] Fetching ${cleanSym} (${targetDate}) from ${
            source === 'dukascopy' ? 'Dukascopy .bi5' : 'Binance Vision aggTrades'
          }...`
        );
        setProgressPct(Math.round(((idx + 0.3) / targets.length) * 100));

        const idToken = await getFreshIdToken();
        if (!idToken) {
          throw new Error('Missing Firebase authentication session.');
        }

        const resp = await fetch('/api/admin/archive/import-batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            source,
            symbol: cleanSym,
            targetDate,
            granularity: source === 'binance_vision' ? binanceGranularity : 'day',
          }),
        });

        const payload = (await resp.json().catch(() => ({}))) as {
          error?: string;
          ticksImported?: number;
          quoteProvenance?: TickQuoteProvenance;
          chunks?: MarketArchiveChunkRecord[];
          qualitySummary?: DataQualitySummary;
          warnings?: string[];
        };

        if (!resp.ok) {
          errorsCount += 1;
          lastError = payload.error || `HTTP ${resp.status}`;
          if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
            throw new Error(lastError);
          }
          continue;
        }

        if (Array.isArray(payload.warnings)) {
          for (const w of payload.warnings) {
            if (w && !collectedWarnings.includes(w)) collectedWarnings.push(w);
          }
        }

        const chunks = Array.isArray(payload.chunks) ? payload.chunks : [];
        if (chunks.length > 0) {
          setProgressText(
            `[${idx + 1}/${targets.length}] Persisting ${chunks.length} columnar chunk(s) (${(
              payload.ticksImported || 0
            ).toLocaleString()} ticks) for ${cleanSym} (${targetDate})...`
          );

          const resolvedProvenance: TickQuoteProvenance =
            payload.quoteProvenance ||
            (source === 'dukascopy' ? 'authentic_bid_ask' : 'executed_trade_estimated_spread');

          await saveAdminMarketArchiveBatch({
            baseManifest: {
              symbol: cleanSym,
              provider:
                source === 'dukascopy'
                  ? `Dukascopy Historical Feed (${preset.dukascopySymbol || cleanSym}, UTC)`
                  : `Binance Vision aggTrades (${preset.binanceSymbol || cleanSym}, Est. Spread)`,
              archiveSource: source as ArchiveSourceId,
              provenanceType: 'downloaded',
              quoteProvenance: resolvedProvenance,
              assetClass: preset.assetClass,
              description: preset.description,
              published: publishOnImport,
              avgSpreadPips: preset.nominalSpreadPips,
              pipSize: preset.pipSize,
              contractSize: preset.contractSize,
              instrumentSpec: preset.instrumentSpec,
              ...(payload.qualitySummary ? { dataQuality: payload.qualitySummary } : {}),
            },
            chunks: chunks.map((c) => ({
              ...c,
              quoteProvenance: c.quoteProvenance || resolvedProvenance,
              published: publishOnImport,
            })),
            uid: adminUid,
          });

          cumulativeTicks += payload.ticksImported || 0;
          cumulativeChunks += chunks.length;
        }

        setProgressPct(Math.round(((idx + 1) / targets.length) * 100));
      }

      await onRefreshArchives();

      if (!cancelRef.current) {
        const warningNote =
          collectedWarnings.length > 0
            ? ` Notes: ${collectedWarnings.slice(0, 2).join(' ')}`
            : '';
        setStatusBanner({
          ok: cumulativeTicks > 0 || errorsCount === 0,
          text:
            cumulativeTicks > 0
              ? `Archive import complete for ${cleanSym}: ${cumulativeTicks.toLocaleString()} valid ticks persisted across ${cumulativeChunks} columnar Firestore chunks.${
                  errorsCount > 0 ? ` (${errorsCount} batch warning(s): ${lastError})` : ''
                }${warningNote}`
              : `Completed ${targets.length} batch check(s) for ${cleanSym}, but 0 ticks were published in that range.${
                  lastError ? ` Last message: ${lastError}` : ''
                }`,
        });
      }
    } catch (err) {
      setStatusBanner({
        ok: false,
        text: err instanceof Error ? err.message : 'Archive import aborted unexpectedly.',
      });
    } finally {
      setImporting(false);
      setProgressText(null);
    }
  };

  const handleBulkCsvArchiveUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const cleanSym = effectiveSymbol.replace(/[^A-Z0-9_-]/g, '');
    const preset = resolveArchiveInstrumentPreset(cleanSym);

    setImporting(true);
    setProgressPct(5);
    setProgressText(`Reading & splitting ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)} MB) for server-side validation...`);
    setStatusBanner(null);

    try {
      const text = await file.text();
      const csvBatches = splitCsvLinesIntoBatches(text, 3_500_000);
      if (csvBatches.length === 0) {
        throw new Error(`No tick rows found in ${file.name}.`);
      }

      let importedTicks = 0;
      let importedChunks = 0;
      let rejectedRows = 0;
      const serverWarnings: string[] = [];

      for (let i = 0; i < csvBatches.length; i++) {
        const idToken = await getFreshIdToken();
        if (!idToken) {
          throw new Error('Missing Firebase authentication session.');
        }

        setProgressText(
          `[Batch ${i + 1}/${csvBatches.length}] Validating ${file.name} on server & building columnar chunks...`
        );
        setProgressPct(Math.round(((i + 0.35) / csvBatches.length) * 100));

        const resp = await fetch('/api/admin/archive/validate-csv', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            symbol: cleanSym,
            csv: csvBatches[i],
            source: `Admin Bulk Archive (${file.name})`,
            published: publishOnImport,
            partitionBy: 'day',
            quoteProvenance: csvQuoteProvenance,
          }),
        });

        const payload = (await resp.json().catch(() => ({}))) as {
          error?: string;
          ticksImported?: number;
          quoteProvenance?: TickQuoteProvenance;
          chunks?: MarketArchiveChunkRecord[];
          qualitySummary?: DataQualitySummary;
          warnings?: string[];
        };

        if (!resp.ok) {
          throw new Error(payload.error || `Server validation failed on batch ${i + 1} (HTTP ${resp.status}).`);
        }

        rejectedRows += payload.qualitySummary?.recordsRejected ?? 0;
        const batchWarnings = [
          ...(Array.isArray(payload.warnings) ? payload.warnings : []),
          ...(Array.isArray(payload.qualitySummary?.validationWarnings)
            ? payload.qualitySummary.validationWarnings
            : []),
        ];
        for (const w of batchWarnings) {
          if (w && !serverWarnings.includes(w)) {
            serverWarnings.push(w);
          }
        }

        const chunks = Array.isArray(payload.chunks) ? payload.chunks : [];
        if (chunks.length > 0) {
          await saveAdminMarketArchiveBatch({
            baseManifest: {
              symbol: cleanSym,
              provider: `Admin Curated Archive (${file.name})`,
              archiveSource: 'csv_bulk',
              provenanceType: 'uploaded',
              quoteProvenance: payload.quoteProvenance || csvQuoteProvenance,
              assetClass: preset.assetClass,
              description: `${preset.description} · Multi-year admin CSV archive`,
              published: publishOnImport,
              avgSpreadPips: preset.nominalSpreadPips,
              pipSize: preset.pipSize,
              contractSize: preset.contractSize,
              instrumentSpec: preset.instrumentSpec,
              ...(payload.qualitySummary ? { dataQuality: payload.qualitySummary } : {}),
            },
            chunks,
            uid: adminUid,
          });
          importedTicks += payload.ticksImported || 0;
          importedChunks += chunks.length;
        }
        setProgressPct(Math.round(((i + 1) / csvBatches.length) * 100));
      }

      if (importedTicks === 0) {
        throw new Error(`No valid Bid/Ask ticks accepted from ${file.name}.`);
      }

      await onRefreshArchives();
      const warningText =
        serverWarnings.length > 0 ? ` Validation notes: ${serverWarnings.slice(0, 3).join(' ')}` : '';
      setStatusBanner({
        ok: true,
        text: `Server-validated & imported ${importedTicks.toLocaleString()} ticks (${rejectedRows.toLocaleString()} rejected) from ${file.name} into ${importedChunks} Firestore chunks for ${cleanSym}.${warningText}`,
      });
    } catch (err) {
      setStatusBanner({
        ok: false,
        text: err instanceof Error ? err.message : 'Bulk CSV archive upload failed.',
      });
    } finally {
      setImporting(false);
      setProgressText(null);
      e.target.value = '';
    }
  };

  const handleTogglePublished = async (archive: MarketArchiveSummary) => {
    try {
      await saveAdminMarketArchiveBatch({
        baseManifest: {
          symbol: archive.symbol,
          provider: archive.provider,
          archiveSource: archive.archiveSource,
          provenanceType: archive.provenanceType,
          ...(archive.quoteProvenance ? { quoteProvenance: archive.quoteProvenance } : {}),
          assetClass: archive.assetClass,
          description: archive.description,
          published: !archive.published,
          avgSpreadPips: archive.avgSpreadPips,
          pipSize: archive.pipSize,
          contractSize: archive.contractSize,
          instrumentSpec: archive.instrumentSpec,
          ...(archive.dataQuality ? { dataQuality: archive.dataQuality } : {}),
        },
        chunks: [],
        uid: adminUid,
      });
      await onRefreshArchives();
    } catch (err) {
      setStatusBanner({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to update archive visibility.',
      });
    }
  };

  const handleDeleteArchive = async (archiveSymbol: string) => {
    try {
      await deleteAdminMarketArchive(archiveSymbol);
      if (expandedSymbol === archiveSymbol) {
        setExpandedSymbol(null);
      }
      await onRefreshArchives();
      setStatusBanner({
        ok: true,
        text: `Deleted shared archive and all columnar chunks for ${archiveSymbol}.`,
      });
    } catch (err) {
      setStatusBanner({
        ok: false,
        text: err instanceof Error ? err.message : `Failed to delete archive ${archiveSymbol}.`,
      });
    }
  };

  const handleDeleteSingleChunk = async (archiveSymbol: string, chunkId: string) => {
    const key = `${archiveSymbol}:${chunkId}`;
    setDeletingChunkKey(key);
    try {
      await deleteAdminArchiveChunk(archiveSymbol, chunkId, adminUid);
      await onRefreshArchives();
      setStatusBanner({
        ok: true,
        text: `Removed chunk ${chunkId} from ${archiveSymbol} and recalculated manifest coverage.`,
      });
    } catch (err) {
      setStatusBanner({
        ok: false,
        text: err instanceof Error ? err.message : `Failed to delete chunk ${chunkId}.`,
      });
    } finally {
      setDeletingChunkKey(null);
    }
  };

  const handlePrefillExtend = (archive: MarketArchiveSummary) => {
    const next = computeNextArchiveExtensionRange(archive);
    setSource(next.source);
    if (presetSymbols.includes(next.symbol)) {
      setSymbol(next.symbol);
      setCustomSymbol('');
    } else {
      setCustomSymbol(next.symbol);
    }
    setFromDate(next.fromDate);
    setToDate(next.toDate);
    setStatusBanner({
      ok: true,
      text: `Pre-filled importer to extend ${next.symbol} from ${next.fromDate} → ${next.toDate}.`,
    });
  };

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Dark Bento Header: Admin-Only Multi-Year Tick Vault */}
      <section className="card-dark-bento rounded-2xl p-6 text-slate-100 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5 max-w-3xl">
          <div className="flex items-center gap-2 text-[11px] font-mono text-cyan-300 uppercase tracking-wider">
            <Shield className="w-3.5 h-3.5" />
            <span>Admin-Only Archive Importer · Hidden From Standard Traders</span>
          </div>
          <h2 className="text-xl font-bold text-white">
            Multi-Year Market Tick Archive Vault
          </h2>
          <p className="text-xs text-slate-300 leading-relaxed">
            Import real historical ticks from free public archives (Dukascopy `.bi5` feeds or Binance Vision `aggTrades` ZIPs) or bulk multi-year CSVs. Data is partitioned into ~5,000-tick columnar chunks so years of history persist across cloud deployments and load automatically for logged-in traders.
          </p>
        </div>

        <div className="flex items-center gap-4 bg-white/[0.04] border border-cyan-400/20 rounded-xl px-4 py-3 shrink-0">
          <div>
            <div className="text-[10px] font-mono uppercase text-slate-400">Stored Archives</div>
            <div className="text-lg font-bold font-mono text-cyan-300">{archives.length} symbols</div>
          </div>
          <div className="h-8 w-px bg-white/10" />
          <div>
            <div className="text-[10px] font-mono uppercase text-slate-400">Total Ticks Persisted</div>
            <div className="text-lg font-bold font-mono text-emerald-300">
              {totalStoredTicks.toLocaleString()}
            </div>
          </div>
        </div>
      </section>

      {statusBanner && (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-xs flex items-center gap-2 border ${
            statusBanner.ok
              ? 'card-white-bento text-slate-800 border-emerald-200'
              : 'bg-rose-50 text-rose-900 border-rose-300'
          }`}
        >
          {statusBanner.ok ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{statusBanner.text}</span>
        </div>
      )}

      {/* White Bento Card: Free Archive Import Runner */}
      <section className="card-white-bento rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Free Archive Fetcher &amp; Bulk Multi-Year Importer
            </h3>
            <p className="text-xs text-slate-500">
              Dukascopy streams FX, Gold &amp; Indices UTC `.bi5` hours; Binance Vision downloads spot crypto `aggTrades` ZIPs.
            </p>
          </div>

          <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={publishOnImport}
              onChange={(e) => setPublishOnImport(e.target.checked)}
              className="rounded accent-sky-600"
            />
            <span>Publish immediately to all logged-in traders</span>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-6 gap-3">
          <div className="md:col-span-2">
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Free Archive Source
            </label>
            <select
              aria-label="Free archive source"
              value={source}
              onChange={(e) => setSource(e.target.value as 'dukascopy' | 'binance_vision')}
              disabled={importing}
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900"
            >
              <option value="dukascopy">Dukascopy Historical Feed (FX / XAU / Indices)</option>
              <option value="binance_vision">Binance Vision aggTrades ZIP (Spot Crypto)</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Instrument
            </label>
            <select
              aria-label="Archive instrument preset"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              disabled={importing}
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-slate-900"
            >
              {presetSymbols.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              Custom Symbol (Optional)
            </label>
            <input
              type="text"
              aria-label="Custom archive symbol override"
              placeholder="e.g. AUDUSD"
              value={customSymbol}
              onChange={(e) => setCustomSymbol(e.target.value.toUpperCase())}
              disabled={importing}
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-slate-900"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              From Date (UTC)
            </label>
            <input
              type="date"
              aria-label="Archive import start date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              disabled={importing}
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-slate-900"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              To Date (UTC)
            </label>
            <input
              type="date"
              aria-label="Archive import end date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              disabled={importing}
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-xs font-mono text-slate-900"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2.5">
            {source === 'binance_vision' && (
              <select
                aria-label="Binance Vision batch granularity"
                value={binanceGranularity}
                onChange={(e) => setBinanceGranularity(e.target.value as 'day' | 'month')}
                disabled={importing}
                className="bg-slate-50 border border-slate-300 rounded-full px-3 py-2 text-xs text-slate-800"
              >
                <option value="month">Monthly ZIP Batches</option>
                <option value="day">Daily ZIP Batches</option>
              </select>
            )}

            <button
              type="button"
              onClick={handleStartArchiveImport}
              disabled={importing}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-[#051220] bg-gradient-to-r from-teal-300 to-cyan-400 hover:from-teal-200 hover:to-cyan-300 disabled:opacity-50 rounded-full cursor-pointer"
            >
              {importing ? <DownloadCloud className="w-3.5 h-3.5 animate-pulse" /> : <Play className="w-3.5 h-3.5 fill-current" />}
              <span>{importing ? 'Importing Archive...' : `Fetch & Persist ${effectiveSymbol}`}</span>
            </button>

            {importing && (
              <button
                type="button"
                onClick={() => {
                  cancelRef.current = true;
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded-full cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                <span>Pause Batch Loop</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Bulk CSV quote provenance"
              value={csvQuoteProvenance}
              onChange={(e) =>
                setCsvQuoteProvenance(
                  e.target.value as 'authentic_bid_ask' | 'executed_trade_estimated_spread'
                )
              }
              disabled={importing}
              className="bg-slate-50 border border-slate-300 rounded-full px-3 py-2 text-xs text-slate-800"
            >
              <option value="authentic_bid_ask">Provenance: Authentic Bid/Ask Quotes</option>
              <option value="executed_trade_estimated_spread">
                Provenance: Executed Trades (Est. Spread)
              </option>
            </select>

            <input
              ref={csvFileRef}
              type="file"
              accept=".csv,.txt"
              onChange={handleBulkCsvArchiveUpload}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => csvFileRef.current?.click()}
              disabled={importing}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full cursor-pointer disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5 text-sky-600" />
              <span>Bulk CSV Multi-Year Upload ({effectiveSymbol})</span>
            </button>
          </div>
        </div>

        {(importing || progressText) && (
          <div className="bg-slate-900 text-cyan-100 rounded-xl p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-mono">
              <span>{progressText || 'Processing...'}</span>
              <span>{progressPct}%</span>
            </div>
            <div className="h-2 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-teal-300 to-cyan-400 transition-all"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}
      </section>

      {/* Shared Multi-Year Archive Inventory */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="w-4 h-4 text-sky-600" />
              <h3 className="text-sm font-bold text-slate-900">
                Published &amp; Staged Multi-Year Tick Archives
              </h3>
              <span className="text-[11px] font-mono text-slate-500">
                ({filteredArchives.length} of {archives.length})
              </span>
            </div>
            <span className="text-[11px] text-slate-500">
              Partitioned columnar Firestore chunks (~5,000 ticks/doc · Spark free tier 1 GiB / Blaze scalable)
            </span>
          </div>

          {archives.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  aria-label="Filter stored archives"
                  placeholder="Search symbol or provider..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full bg-white border border-slate-300 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900"
                />
              </div>
              <select
                aria-label="Filter archive asset class"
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
                aria-label="Filter archive visibility"
                value={visibilityFilter}
                onChange={(e) =>
                  setVisibilityFilter(e.target.value as 'all' | 'published' | 'draft')
                }
                className="bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800"
              >
                <option value="all">All Visibility States</option>
                <option value="published">Published to Traders</option>
                <option value="draft">Admin Draft Only</option>
              </select>
              <select
                aria-label="Filter archive provenance"
                value={provenanceFilter}
                onChange={(e) =>
                  setProvenanceFilter(e.target.value as 'all' | TickQuoteProvenance)
                }
                className="bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800"
              >
                <option value="all">All Quote Provenance</option>
                <option value="authentic_bid_ask">Authentic Bid/Ask</option>
                <option value="executed_trade_estimated_spread">
                  Executed Trades (Est. Spread)
                </option>
              </select>
            </div>
          )}
        </div>

        {archives.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500">
            No multi-year tick archives imported yet. Choose Dukascopy, Binance Vision, or Bulk CSV above to populate shared tick libraries for logged-in traders.
          </div>
        ) : filteredArchives.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500">
            No stored archives match the active search/filter criteria.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="py-2.5 px-4 font-semibold">Symbol</th>
                  <th className="py-2.5 px-3 font-semibold">Source</th>
                  <th className="py-2.5 px-3 font-semibold">Coverage (UTC)</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Chunks</th>
                  <th className="py-2.5 px-3 font-semibold text-right">Total Ticks</th>
                  <th className="py-2.5 px-3 font-semibold text-center">Trader Visibility</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredArchives.map((arc) => {
                  const fromStr = arc.fromUtc ? new Date(arc.fromUtc).toISOString().slice(0, 10) : '—';
                  const toStr = arc.toUtc ? new Date(arc.toUtc).toISOString().slice(0, 10) : '—';
                  const isExpanded = expandedSymbol === arc.symbol;
                  const gaps = computeChunkCoverageGaps(arc.chunkIndex || []);

                  return (
                    <React.Fragment key={arc.symbol}>
                      <tr className="hover:bg-slate-50">
                        <td className="py-3 px-4 font-mono font-bold text-slate-900">
                          {arc.symbol}
                          <div className="text-[10px] font-sans font-normal text-slate-500">
                            {arc.assetClass}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-slate-700">
                          <div>{arc.provider}</div>
                          <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                            {formatProvenanceBadgeLabel(arc.quoteProvenance)}
                            {gaps.length > 0 && (
                              <span className="ml-2 text-amber-700 font-semibold">
                                · {gaps.length} gap(s) &gt;6h
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono text-slate-700 whitespace-nowrap">
                          {fromStr} → {toStr}
                        </td>
                        <td className="py-3 px-3 text-right font-mono text-slate-700">
                          {arc.chunkCount}
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-semibold text-slate-900">
                          {arc.totalTicks.toLocaleString()}
                        </td>
                        <td className="py-3 px-3 text-center">
                          <span
                            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${
                              arc.published
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : 'bg-slate-100 text-slate-600 border-slate-300'
                            }`}
                          >
                            {arc.published ? 'Published to Traders' : 'Admin Draft Only'}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            aria-label={`Inspect chunks for ${arc.symbol}`}
                            onClick={() =>
                              setExpandedSymbol((prev) => (prev === arc.symbol ? null : arc.symbol))
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-sky-800 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-full cursor-pointer"
                          >
                            <Layers className="w-3 h-3" />
                            <span>Chunks</span>
                            {isExpanded ? (
                              <ChevronUp className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            aria-label={`Extend archive ${arc.symbol}`}
                            onClick={() => handlePrefillExtend(arc)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-full cursor-pointer"
                          >
                            <CalendarPlus className="w-3 h-3" />
                            <span>Extend</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleTogglePublished(arc)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-full cursor-pointer"
                          >
                            {arc.published ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                            <span>{arc.published ? 'Hide' : 'Publish'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteArchive(arc.symbol)}
                            aria-label={`Delete archive ${arc.symbol}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-full cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50/90">
                          <td colSpan={7} className="px-4 py-3 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="text-xs font-semibold text-slate-800">
                                Chunk &amp; Coverage Inspector — {arc.symbol} (
                                {(arc.chunkIndex || []).length} indexed chunk(s))
                              </div>
                              {gaps.length > 0 ? (
                                <span className="text-[11px] font-mono text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-0.5 rounded-full">
                                  {gaps.length} inter-chunk gap(s) &gt; 6h detected
                                </span>
                              ) : (
                                <span className="text-[11px] font-mono text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                                  Continuous coverage (no chunk gaps &gt; 6h)
                                </span>
                              )}
                            </div>

                            {gaps.length > 0 && (
                              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                                {gaps.slice(0, 6).map((gap) => (
                                  <div
                                    key={`${gap.afterChunkId}-${gap.beforeChunkId}`}
                                    className="bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 text-[11px] font-mono text-amber-900"
                                  >
                                    {new Date(gap.fromUtc).toISOString().slice(0, 16).replace('T', ' ')} →{' '}
                                    {new Date(gap.toUtc).toISOString().slice(0, 16).replace('T', ' ')} (
                                    {gap.durationMinutes}m · {gap.afterChunkId} → {gap.beforeChunkId})
                                  </div>
                                ))}
                              </div>
                            )}

                            {(arc.chunkIndex || []).length === 0 ? (
                              <div className="text-xs text-slate-500">
                                No chunks indexed for this archive manifest.
                              </div>
                            ) : (
                              <div className="max-h-56 overflow-y-auto border border-slate-200 rounded-xl bg-white">
                                <table className="w-full text-left text-[11px]">
                                  <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 text-slate-600">
                                    <tr>
                                      <th className="py-1.5 px-3 font-semibold">Chunk ID</th>
                                      <th className="py-1.5 px-3 font-semibold">From (UTC)</th>
                                      <th className="py-1.5 px-3 font-semibold">To (UTC)</th>
                                      <th className="py-1.5 px-3 font-semibold text-right">Ticks</th>
                                      <th className="py-1.5 px-3 font-semibold text-right">Action</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100 font-mono">
                                    {(arc.chunkIndex || []).map((chunk) => {
                                      const busyKey = `${arc.symbol}:${chunk.chunkId}`;
                                      return (
                                        <tr key={chunk.chunkId} className="hover:bg-slate-50">
                                          <td className="py-1.5 px-3 text-slate-800">{chunk.chunkId}</td>
                                          <td className="py-1.5 px-3 text-slate-600">
                                            {new Date(chunk.fromUtc).toISOString().replace('T', ' ').slice(0, 19)}
                                          </td>
                                          <td className="py-1.5 px-3 text-slate-600">
                                            {new Date(chunk.toUtc).toISOString().replace('T', ' ').slice(0, 19)}
                                          </td>
                                          <td className="py-1.5 px-3 text-right text-slate-800">
                                            {chunk.count.toLocaleString()}
                                          </td>
                                          <td className="py-1.5 px-3 text-right">
                                            <button
                                              type="button"
                                              disabled={deletingChunkKey === busyKey}
                                              aria-label={`Delete chunk ${chunk.chunkId} from ${arc.symbol}`}
                                              onClick={() =>
                                                void handleDeleteSingleChunk(arc.symbol, chunk.chunkId)
                                              }
                                              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-sans font-medium text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded disabled:opacity-50 cursor-pointer"
                                            >
                                              <Trash2 className="w-2.5 h-2.5" />
                                              <span>
                                                {deletingChunkKey === busyKey ? 'Removing...' : 'Remove'}
                                              </span>
                                            </button>
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

