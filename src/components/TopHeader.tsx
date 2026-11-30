import React from 'react';
import { Activity, Menu, Play, X } from 'lucide-react';
import { AppSection, ModellingMode, SimulationMode } from '../types/quant';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';

export type ShellTheme = 'midnight' | 'frost' | 'light';

interface TopHeaderProps {
  theme: ShellTheme;
  activeSection: AppSection;
  activeStrategyName: string;
  activeSymbol: string;
  activeTimeframe: string;
  simulationMode: SimulationMode;
  modellingMode?: ModellingMode;
  isRunning: boolean;
  mobileMenuOpen: boolean;
  onSelectSection: (section: AppSection) => void;
  onRunBacktest: () => void;
  onToggleMobileMenu: () => void;
}

const NAV_ITEMS: { id: AppSection; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'strategy-lab', label: 'Strategy Lab' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'market-data', label: 'Market Data' },
  { id: 'optimisation', label: 'Optimisation' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'supervisor', label: 'Supervisor' },
  { id: 'roadmap', label: 'Roadmap' },
];

export const TopHeader: React.FC<TopHeaderProps> = ({
  theme,
  activeSection,
  activeStrategyName,
  activeSymbol,
  activeTimeframe,
  simulationMode,
  modellingMode,
  isRunning,
  mobileMenuOpen,
  onSelectSection,
  onRunBacktest,
  onToggleMobileMenu,
}) => {
  const isLightHeader = theme === 'light';
  const activeModellingLabel = getModellingLabel(
    resolveModellingMode({ modellingMode, simulationMode })
  );

  return (
    <header
      className={`px-4 lg:px-6 py-3 border-b shrink-0 transition-colors ${
        isLightHeader
          ? 'bg-white/95 border-[#DCE7F2] text-slate-900'
          : theme === 'frost'
            ? 'bg-[#122339] border-sky-400/20 text-slate-100'
            : 'bg-[#091829]/95 border-cyan-400/15 text-slate-100'
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        {/* Left: Brand Mark */}
        <div className="flex items-center gap-3 min-w-0 shrink-0">
          <button
            type="button"
            onClick={onToggleMobileMenu}
            aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            className={`xl:hidden p-2 -ml-1 rounded-lg transition-colors cursor-pointer ${
              isLightHeader
                ? 'text-slate-700 hover:bg-slate-100'
                : 'text-slate-200 hover:bg-white/10'
            }`}
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>

          <button
            type="button"
            onClick={() => onSelectSection('dashboard')}
            className="flex items-center gap-2.5 text-left cursor-pointer group"
          >
            <span
              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                isLightHeader
                  ? 'bg-[#0F233C] text-cyan-300 shadow-sm'
                  : 'bg-gradient-to-br from-cyan-400 to-sky-600 text-[#05111E] shadow-[0_0_16px_rgba(20,226,216,0.35)]'
              }`}
            >
              <Activity className="w-4 h-4 stroke-[2.5]" />
            </span>
            <div>
              <div
                className={`text-sm font-bold tracking-tight whitespace-nowrap ${
                  isLightHeader ? 'text-slate-900' : 'text-white'
                }`}
              >
                MEVO QUANT LAB
              </div>
              <div
                className={`text-[10px] font-mono uppercase tracking-wider whitespace-nowrap ${
                  isLightHeader ? 'text-slate-500' : 'text-cyan-300/75'
                }`}
              >
                EA Workbench
              </div>
            </div>
          </button>
        </div>

        {/* Center: Horizontal Pill Navigation matching the 3-panel photo */}
        <nav
          aria-label="Primary sections"
          className="hidden xl:flex items-center gap-1 2xl:gap-1.5 min-w-0"
        >
          {NAV_ITEMS.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                className={`px-2.5 2xl:px-3.5 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-all cursor-pointer border ${
                  active
                    ? isLightHeader
                      ? 'bg-sky-50 border-sky-400 text-sky-700 shadow-xs'
                      : 'bg-cyan-400/15 border-cyan-400/60 text-cyan-200 shadow-[0_0_14px_rgba(20,226,216,0.2)]'
                    : isLightHeader
                      ? 'bg-slate-50/80 border-slate-200 text-slate-600 hover:border-slate-300 hover:text-slate-900'
                      : 'bg-white/[0.03] border-white/10 text-slate-300 hover:border-cyan-400/35 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Right: Active EA Context + Primary CTA */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div
            className={`hidden md:flex items-center gap-2 text-xs px-2.5 2xl:px-3 py-1.5 rounded-full border max-w-[185px] 2xl:max-w-[270px] ${
              isLightHeader
                ? 'bg-slate-50 border-slate-200 text-slate-600'
                : 'bg-[#081525]/80 border-white/10 text-slate-300'
            }`}
            title={`${activeStrategyName} · ${activeSymbol} ${activeTimeframe} · ${activeModellingLabel}`}
          >
            <span
              className={`truncate font-medium ${
                isLightHeader ? 'text-slate-900' : 'text-slate-100'
              }`}
            >
              {activeStrategyName}
            </span>
            <span aria-hidden="true" className="opacity-40">
              ·
            </span>
            <span
              className={`font-mono tabular-nums whitespace-nowrap ${
                isLightHeader ? 'text-sky-700' : 'text-cyan-300'
              }`}
            >
              {activeSymbol} {activeTimeframe}
            </span>
          </div>

          <button
            type="button"
            onClick={onRunBacktest}
            disabled={isRunning}
            className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-full transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              isLightHeader
                ? 'bg-[#0F233C] hover:bg-[#173356] text-white shadow-sm'
                : 'bg-gradient-to-r from-cyan-400 to-sky-500 hover:from-cyan-300 hover:to-sky-400 text-[#051220] shadow-[0_4px_16px_rgba(20,226,216,0.3)]'
            }`}
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>{isRunning ? 'Running...' : 'Run Backtest'}</span>
          </button>
        </div>
      </div>

      {/* Responsive Mobile / Tablet Navigation Drawer */}
      {mobileMenuOpen && (
        <nav
          aria-label="Mobile navigation"
          className={`xl:hidden mt-3 pt-3 border-t flex flex-wrap gap-2 ${
            isLightHeader ? 'border-slate-200' : 'border-white/10'
          }`}
        >
          {NAV_ITEMS.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelectSection(item.id);
                  onToggleMobileMenu();
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-medium whitespace-nowrap cursor-pointer border ${
                  active
                    ? isLightHeader
                      ? 'bg-sky-50 border-sky-400 text-sky-700'
                      : 'bg-cyan-400/20 border-cyan-400/60 text-cyan-200'
                    : isLightHeader
                      ? 'bg-slate-50 border-slate-200 text-slate-600'
                      : 'bg-white/5 border-white/10 text-slate-300'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      )}
    </header>
  );
};
