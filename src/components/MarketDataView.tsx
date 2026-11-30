import React, { useRef, useState } from 'react';
import { CheckCircle2, RefreshCw, Upload } from 'lucide-react';
import { DatasetInfo, TickRecord } from '../types/quant';
import { parseCsvTicks } from '../engine/marketData';

interface MarketDataViewProps {
  datasets: DatasetInfo[];
  selectedSymbol: string;
  activeTicks: TickRecord[];
  onSelectSymbol: (symbol: string) => void;
  onSyncLiveMarket: (symbol: string) => Promise<{ ok: boolean; message: string }>;
  onLoadCustomTicks: (symbol: string, ticks: TickRecord[], provider: string, qualityScore: number) => void;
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
  onSelectSymbol,
  onSyncLiveMarket,
  onLoadCustomTicks,
}) => {
  const [syncing, setSyncing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const selectedDataset =
    datasets.find((d) => d.symbol === selectedSymbol) || datasets[0];
  const decimals = selectedDataset.pipSize < 0.001 ? 5 : 2;
  const totalArchiveTicks = datasets.reduce((sum, d) => sum + d.tickCount, 0);

  const handleLiveSync = async () => {
    setSyncing(true);
    setStatusMessage(null);
    const res = await onSyncLiveMarket(selectedSymbol);
    setStatusMessage(res.message);
    setSyncing(false);
  };

  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const summary = parseCsvTicks(text, selectedSymbol, `CSV: ${file.name}`);
    if (summary.ticks.length === 0) {
      setStatusMessage(
        `No valid tick rows parsed from ${file.name}. Expected CSV columns: timestamp,bid,ask,last,volume.`
      );
    } else {
      onLoadCustomTicks(
        selectedSymbol,
        summary.ticks,
        `CSV: ${file.name}`,
        summary.qualityScore
      );
      setStatusMessage(
        `Ingested ${summary.validCount} valid ticks (${summary.duplicatesRemoved} duplicates, ${summary.badQuotesRemoved} bad quotes removed, ${summary.gapsDetected} gaps).`
      );
    }
    e.target.value = '';
  };

  return (
    <div className="p-4 sm:p-6 space-y-5 text-slate-900">
      {/* Dark Spotlight Summary Hero Card (Panel 3 Accent) */}
      <section className="card-spotlight-navy rounded-2xl p-5 text-white flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-[11px] font-mono uppercase tracking-wider text-cyan-300">
            Tick Lakehouse · {(totalArchiveTicks / 1_000_000).toFixed(2)}M Stored Ticks
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white">
            Historical Market Data &amp; Tick Provenance Centre
          </h2>
          <p className="text-xs text-slate-300 max-w-2xl">
            Raw tick records are stored independently of aggregated M1–D1 bars. Broker feeds are never mixed into synthetic continuous streams.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleLiveSync}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-cyan-100 bg-white/10 hover:bg-white/15 border border-cyan-400/30 disabled:opacity-50 rounded-full whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Syncing Public Feed...' : `Sync Live History (${selectedSymbol})`}</span>
          </button>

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
        </div>
      </section>

      {statusMessage && (
        <div className="card-white-bento rounded-xl px-4 py-3 text-xs text-slate-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {/* White Bento Card: Instruments Table */}
      <section className="card-white-bento rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900">Available Tick Datasets</h3>
          <span className="text-xs text-slate-500">Select an instrument to inspect tick records</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-600 bg-slate-50">
                <th className="py-2.5 px-4 font-semibold">Symbol</th>
                <th className="py-2.5 px-3 font-semibold">Asset Class</th>
                <th className="py-2.5 px-3 font-semibold">Data Provider (Provenance)</th>
                <th className="py-2.5 px-3 font-semibold">Coverage</th>
                <th className="py-2.5 px-3 font-semibold text-right">Stored Ticks</th>
                <th className="py-2.5 px-3 font-semibold text-right">Avg Spread</th>
                <th className="py-2.5 px-3 font-semibold text-right">Gaps / Dups</th>
                <th className="py-2.5 px-4 font-semibold text-right">Quality</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {datasets.map((ds) => {
                const isSelected = ds.symbol === selectedSymbol;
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
                        {ds.name}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-700">{ds.assetClass}</td>
                    <td className="py-2.5 px-3 text-slate-700">
                      <div>{ds.provider}</div>
                      <div className="text-[11px] text-slate-500">{ds.licenseNote}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                      {ds.dateFrom} to {ds.dateTo}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-900">
                      {ds.tickCount.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-700">
                      {ds.avgSpreadPips} pips
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums text-right text-slate-500">
                      {ds.gapsDetected} / {ds.duplicatesRemoved}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-right text-emerald-700 font-bold">
                      {ds.qualityScore.toFixed(2)}%
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Tick Stream Sample + Internal Schema */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <section className="lg:col-span-2 card-white-bento rounded-2xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">
              Normalized Tick Stream Preview ({selectedSymbol})
            </h3>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              Showing 25 of {activeTicks.length.toLocaleString()} active session ticks
            </span>
          </div>
          <div className="overflow-x-auto max-h-80">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-100 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3 font-semibold">Timestamp UTC</th>
                  <th className="py-2 px-3 font-semibold">Symbol</th>
                  <th className="py-2 px-3 font-semibold text-right">Bid</th>
                  <th className="py-2 px-3 font-semibold text-right">Ask</th>
                  <th className="py-2 px-3 font-semibold text-right">Vol</th>
                  <th className="py-2 px-3 font-semibold">Flags</th>
                  <th className="py-2 px-3 font-semibold">Quality</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                {activeTicks.slice(0, 25).map((t, i) => (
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
                    <td className="py-1.5 px-3 text-slate-500">{t.flags}</td>
                    <td className="py-1.5 px-3 text-emerald-700 font-medium">{t.qualityStatus}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card-white-bento rounded-2xl p-5 space-y-3">
          <h3 className="text-sm font-bold text-slate-900">
            Canonical Internal Tick Schema
          </h3>
          <p className="text-xs text-slate-600">
            Standardized record layout stored as Apache Parquet partitions prior to OHLC aggregation.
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
