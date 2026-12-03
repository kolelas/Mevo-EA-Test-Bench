import React from 'react';
import {
  Activity,
  BarChart3,
  Code2,
  Database,
  LayoutDashboard,
  Map,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { AppSection } from '../types/quant';
import { isAdminSection } from '../engine/accessControl';

interface SidebarProps {
  activeSection: AppSection;
  onSelectSection: (section: AppSection) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  isAdmin?: boolean;
}

const NAV_ITEMS: { id: AppSection; label: string; index: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'dashboard', label: 'Dashboard', index: '01', icon: LayoutDashboard },
  { id: 'strategy-lab', label: 'Strategy Lab', index: '02', icon: Code2 },
  { id: 'workspace', label: 'Backtest Workspace', index: '03', icon: Activity },
  { id: 'market-data', label: 'Market Data Centre', index: '04', icon: Database },
  { id: 'optimisation', label: 'Optimisation Lab', index: '05', icon: SlidersHorizontal },
  { id: 'analytics', label: 'Analytics', index: '06', icon: BarChart3 },
  { id: 'admin-archive', label: 'Archive Vault', index: '07', icon: Database },
  { id: 'supervisor', label: 'Supervisor', index: '08', icon: ShieldCheck },
  { id: 'roadmap', label: 'Roadmap & Stack', index: '09', icon: Map },
];

export const Sidebar: React.FC<SidebarProps> = ({
  activeSection,
  onSelectSection,
  mobileOpen,
  onCloseMobile,
  isAdmin = false,
}) => {
  const visibleItems = NAV_ITEMS.filter((item) => isAdmin || !isAdminSection(item.id));
  const navContent = (
    <div className="flex h-full flex-col bg-[#0E131D] border-r border-slate-800 w-64 select-none">
      <div className="flex items-center justify-between h-14 px-5 border-b border-slate-800 shrink-0">
        <a
          href="#dashboard"
          onClick={(e) => {
            e.preventDefault();
            onSelectSection('dashboard');
            onCloseMobile();
          }}
          className="text-sm font-bold tracking-wider text-slate-100 whitespace-nowrap shrink-0"
        >
          MEVO QUANT LAB
        </a>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 text-slate-400 hover:text-slate-100 rounded-md"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav aria-label="Primary sections" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
        {visibleItems.map((item) => {
          const Icon = item.icon;
          const active = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectSection(item.id);
                onCloseMobile();
              }}
              aria-current={active ? 'page' : undefined}
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-left text-sm rounded-md transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-blue-600/15 text-blue-400 font-semibold border border-blue-500/30'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/60 border border-transparent'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="font-mono text-[11px] text-slate-500 tabular-nums">{item.index}.</span>
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="px-4 py-3 border-t border-slate-800 text-xs text-slate-500 space-y-1">
        <div className="font-medium text-slate-300">StratSmith Workbench</div>
        <div>Historical Simulation Only</div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block shrink-0">{navContent}</aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{navContent}</div>
        </div>
      )}
    </>
  );
};
