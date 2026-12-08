import React from 'react';
import { Activity, LogOut, Menu, Play, Shield, User as UserIcon, X } from 'lucide-react';
import { AppSection, AuthUserProfile, ModellingMode, SimulationMode } from '../types/quant';
import { getModellingLabel, resolveModellingMode } from '../engine/mt5Bridge';
import { getVisibleNavSections } from '../engine/accessControl';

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
  userProfile?: AuthUserProfile | null;
  isAdmin?: boolean;
  onSelectSection: (section: AppSection) => void;
  onRunBacktest: () => void;
  onToggleMobileMenu: () => void;
  onSignOut?: () => void;
}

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
  userProfile,
  isAdmin = false,
  onSelectSection,
  onRunBacktest,
  onToggleMobileMenu,
  onSignOut,
}) => {
  const isLightHeader = theme === 'light';
  const activeModellingLabel = getModellingLabel(
    resolveModellingMode({ modellingMode, simulationMode })
  );
  const visibleNavItems = getVisibleNavSections(isAdmin);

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

        {/* Center: Horizontal Navigation */}
        <nav
          aria-label="Primary sections"
          className="hidden xl:flex items-center gap-1 2xl:gap-1.5 min-w-0 flex-1 justify-center overflow-x-auto [scrollbar-width:none]"
        >
          {visibleNavItems.map((item) => {
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                className={`${
                  isAdmin ? 'px-2 2xl:px-3 text-[11px] 2xl:text-xs' : 'px-2.5 2xl:px-3 text-xs'
                } py-1.5 rounded-full font-medium whitespace-nowrap transition-all cursor-pointer border shrink-0 ${
                  active
                    ? isLightHeader
                      ? 'bg-sky-50 border-sky-400 text-sky-700 shadow-xs'
                      : 'bg-cyan-400/15 border-cyan-400/60 text-cyan-200 shadow-[0_0_14px_rgba(20,226,216,0.2)]'
                    : item.adminOnly
                      ? isLightHeader
                        ? 'bg-amber-50/80 border-amber-200 text-amber-800 hover:border-amber-300'
                        : 'bg-amber-500/10 border-amber-400/30 text-amber-200 hover:border-amber-300/60'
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

        {/* Right: Active EA Context + User Identity + Primary CTA */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            className={`${isAdmin ? 'hidden 2xl:flex' : 'hidden lg:flex'} items-center gap-2 text-xs px-2.5 py-1.5 rounded-full border max-w-[190px] ${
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

          {userProfile && (
            <div
              className={`hidden sm:flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-full border max-w-[180px] ${
                isLightHeader
                  ? 'bg-slate-50 border-slate-200 text-slate-700'
                  : 'bg-white/[0.04] border-white/15 text-slate-200'
              }`}
              title={userProfile.email}
            >
              {isAdmin ? (
                <Shield className="w-3 h-3 text-amber-400 shrink-0" />
              ) : (
                <UserIcon className="w-3 h-3 text-cyan-400 shrink-0" />
              )}
              <span className="truncate font-medium">{userProfile.displayName}</span>
              {isAdmin && (
                <span className="px-1.5 py-0.2 rounded bg-amber-400/20 text-amber-300 text-[9px] font-mono font-bold">
                  ADMIN
                </span>
              )}
            </div>
          )}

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

          {onSignOut && (
            <button
              type="button"
              onClick={onSignOut}
              title="Sign out"
              aria-label="Sign out"
              className={`p-2 rounded-full border transition-colors cursor-pointer shrink-0 ${
                isLightHeader
                  ? 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  : 'bg-white/[0.04] border-white/15 text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Responsive Mobile / Tablet Navigation Drawer */}
      {mobileMenuOpen && (
        <nav
          aria-label="Mobile navigation"
          className={`xl:hidden mt-3 pt-3 border-t flex flex-wrap gap-2 items-center ${
            isLightHeader ? 'border-slate-200' : 'border-white/10'
          }`}
        >
          {visibleNavItems.map((item) => {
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
          {onSignOut && (
            <button
              type="button"
              onClick={() => {
                onToggleMobileMenu();
                onSignOut();
              }}
              className={`ml-auto inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer ${
                isLightHeader
                  ? 'bg-rose-50 border-rose-200 text-rose-700'
                  : 'bg-rose-500/15 border-rose-400/30 text-rose-200'
              }`}
            >
              <LogOut className="w-3 h-3" />
              <span>Sign out</span>
            </button>
          )}
        </nav>
      )}
    </header>
  );
};
