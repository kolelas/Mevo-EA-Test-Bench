import type { AppSection } from '../types/quant';

export interface NavSectionItem {
  id: AppSection;
  label: string;
  adminOnly?: boolean;
}

export const ALL_NAV_SECTIONS: NavSectionItem[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'strategy-lab', label: 'Strategy Lab' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'market-data', label: 'Market Data' },
  { id: 'optimisation', label: 'Optimisation' },
  { id: 'analytics', label: 'Analytics' },
  { id: 'admin-archive', label: 'Archive Vault', adminOnly: true },
  { id: 'admin-evaluation', label: 'Eval Profiles', adminOnly: true },
  { id: 'supervisor', label: 'Supervisor', adminOnly: true },
  { id: 'roadmap', label: 'Roadmap', adminOnly: true },
];

export const ADMIN_ONLY_SECTIONS: ReadonlySet<AppSection> = new Set([
  'admin-archive',
  'admin-evaluation',
  'supervisor',
  'roadmap',
]);

export function isAdminSection(section: AppSection): boolean {
  return ADMIN_ONLY_SECTIONS.has(section);
}

export function getVisibleNavSections(isAdmin: boolean): NavSectionItem[] {
  return ALL_NAV_SECTIONS.filter((item) => isAdmin || !item.adminOnly);
}

export function resolveAuthorizedSection(
  requested: AppSection | string | null | undefined,
  isAdmin: boolean
): AppSection {
  if (!requested) return 'dashboard';
  const valid = ALL_NAV_SECTIONS.find((item) => item.id === requested);
  if (!valid) return 'dashboard';
  if (valid.adminOnly && !isAdmin) return 'dashboard';
  return valid.id;
}
