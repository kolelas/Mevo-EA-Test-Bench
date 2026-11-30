import React, { useState } from 'react';
import { CheckSquare, Square } from 'lucide-react';
import {
  INITIAL_MVP_CHECKLIST,
  MvpRequirement,
  ROADMAP_PHASES,
  TECH_STACK_MATRIX,
} from '../engine/presets';

export const RoadmapView: React.FC = () => {
  const [mvpItems, setMvpItems] = useState<MvpRequirement[]>(INITIAL_MVP_CHECKLIST);

  const toggleMvp = (id: string) => {
    setMvpItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, done: !item.done } : item))
    );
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
            Institutional Architecture &amp; Development Roadmap
          </h2>
          <p className="text-xs text-slate-300 max-w-3xl">
            Unified web interface backed by a shared historical tick lakehouse and separated execution runtimes: PineTS/Vela for Pine Script v5/v6 and isolated Windows terminal workers for native MetaTrader 5 Expert Advisors.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-cyan-300">1. Web Application</div>
            <div className="text-slate-100">React · TypeScript · Vela Canvas</div>
            <p className="text-slate-400 leading-relaxed">
              Submits jobs, renders candlesticks &amp; trade markers, and explores standardised reports.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-cyan-300">2. API &amp; Job Orchestrator</div>
            <div className="text-slate-100">FastAPI / Express · Redis · PostgreSQL</div>
            <p className="text-slate-400 leading-relaxed">
              Validates scripts, enforces CPU/RAM sandboxing, schedules runs, and normalises outputs.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-teal-300">3A. Pine Engine</div>
            <div className="text-slate-100">PineTS v5/v6 Runtime</div>
            <p className="text-slate-400 leading-relaxed">
              Runs Quick OHLC &amp; Precision Tick simulations in isolated JS/TS worker threads.
            </p>
          </div>
          <div className="bg-white/[0.06] border border-white/10 rounded-xl p-4 space-y-1">
            <div className="font-semibold text-amber-300">3B. MT5 Native Engine</div>
            <div className="text-slate-100">Windows VM Workers · terminal64.exe</div>
            <p className="text-slate-400 leading-relaxed">
              Executes native Strategy Tester via CLI .ini configs with DLL imports prohibited.
            </p>
          </div>
        </div>
      </section>

      {/* White Bento Cards: 7-Phase Development Roadmap */}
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
