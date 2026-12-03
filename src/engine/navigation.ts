import type { AppSection } from '../types/quant';
import { resolveAuthorizedSection } from './accessControl';

export interface BrowserLocationLike {
  href: string;
}

export interface BrowserHistoryLike {
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
}

export interface BrowserWindowHistoryTarget {
  location: BrowserLocationLike;
  history: BrowserHistoryLike;
}

export function readSectionFromSearch(search: string): AppSection {
  const params = new URLSearchParams(search);
  if (params.get('autostart') === '1') return 'workspace';
  const sec = params.get('section') as AppSection | null;
  return sec || 'dashboard';
}

export function buildSectionUrl(href: string, section: AppSection): string {
  const url = new URL(href, 'http://localhost');
  url.searchParams.delete('autostart');
  url.searchParams.set('section', section);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function syncBrowserSectionHistory(
  requestedSection: AppSection,
  isAdmin: boolean,
  mode: 'push' | 'replace',
  target?: BrowserWindowHistoryTarget
): { section: AppSection; changed: boolean; url: string } {
  const authorized = resolveAuthorizedSection(requestedSection, isAdmin);
  const win =
    target ??
    (typeof window !== 'undefined'
      ? { location: window.location, history: window.history }
      : undefined);

  if (!win) {
    return { section: authorized, changed: false, url: `?section=${authorized}` };
  }

  const currentUrl = new URL(win.location.href, 'http://localhost');
  const currentRel = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
  const nextRel = buildSectionUrl(win.location.href, authorized);

  if (currentRel === nextRel) {
    return { section: authorized, changed: false, url: nextRel };
  }

  if (mode === 'push') {
    win.history.pushState({ section: authorized }, '', nextRel);
  } else {
    win.history.replaceState({ section: authorized }, '', nextRel);
  }
  return { section: authorized, changed: true, url: nextRel };
}
