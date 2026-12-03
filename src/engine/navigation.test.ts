import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSectionUrl,
  readSectionFromSearch,
  syncBrowserSectionHistory,
  type BrowserWindowHistoryTarget,
} from './navigation';

function makeMockWindow(initialHref = 'http://localhost:3000/?section=dashboard') {
  const pushCalls: string[] = [];
  const replaceCalls: string[] = [];
  const target: BrowserWindowHistoryTarget = {
    location: { href: initialHref },
    history: {
      pushState: (_data, _unused, url) => {
        const next = String(url || '');
        pushCalls.push(next);
        target.location.href = `http://localhost:3000${next}`;
      },
      replaceState: (_data, _unused, url) => {
        const next = String(url || '');
        replaceCalls.push(next);
        target.location.href = `http://localhost:3000${next}`;
      },
    },
  };
  return { target, pushCalls, replaceCalls };
}

test('navigation: readSectionFromSearch and buildSectionUrl handle autostart and preserve other query params', () => {
  assert.equal(readSectionFromSearch(''), 'dashboard');
  assert.equal(readSectionFromSearch('?section=market-data'), 'market-data');
  assert.equal(readSectionFromSearch('?autostart=1'), 'workspace');
  assert.equal(
    buildSectionUrl('http://localhost:3000/?autostart=1&foo=bar#top', 'optimisation'),
    '/?foo=bar&section=optimisation#top'
  );
});

test('navigation: syncBrowserSectionHistory avoids duplicate pushState entries and enforces admin redirects with replaceState', () => {
  const { target, pushCalls, replaceCalls } = makeMockWindow(
    'http://localhost:3000/?section=dashboard'
  );

  // Pushing the already-active section produces zero duplicate history entries
  const noop = syncBrowserSectionHistory('dashboard', false, 'push', target);
  assert.equal(noop.changed, false);
  assert.equal(pushCalls.length, 0);

  // Navigating to a new section pushes once
  const toMarket = syncBrowserSectionHistory('market-data', false, 'push', target);
  assert.equal(toMarket.changed, true);
  assert.equal(toMarket.section, 'market-data');
  assert.deepEqual(pushCalls, ['/?section=market-data']);

  // Non-admin attempting admin section via popstate or URL is redirected cleanly using replaceState
  const denied = syncBrowserSectionHistory('supervisor', false, 'replace', target);
  assert.equal(denied.section, 'dashboard');
  assert.equal(denied.changed, true);
  assert.deepEqual(replaceCalls, ['/?section=dashboard']);

  // Admin can navigate to supervisor cleanly
  const allowed = syncBrowserSectionHistory('supervisor', true, 'push', target);
  assert.equal(allowed.section, 'supervisor');
  assert.equal(allowed.changed, true);
  assert.equal(pushCalls[pushCalls.length - 1], '/?section=supervisor');
});
