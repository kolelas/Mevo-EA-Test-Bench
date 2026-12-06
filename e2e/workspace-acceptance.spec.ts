import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';

interface RuntimeErrorGuards {
  pageErrors: string[];
  criticalConsoleErrors: string[];
}

function attachRuntimeErrorGuards(page: Page): RuntimeErrorGuards {
  const guards: RuntimeErrorGuards = {
    pageErrors: [],
    criticalConsoleErrors: [],
  };

  page.on('pageerror', (err) => {
    if (!err.message.includes('WebSocket')) {
      guards.pageErrors.push(err.message);
    }
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('favicon.ico') && !txt.includes('WebSocket')) {
        guards.criticalConsoleErrors.push(txt);
      }
    }
  });

  return guards;
}

function assertCleanRuntime(guards: RuntimeErrorGuards): void {
  expect(guards.pageErrors).toEqual([]);
  expect(guards.criticalConsoleErrors).toEqual([]);
}

async function openOptimisationWorkspace(page: Page): Promise<void> {
  await page.goto('/?section=optimisation');
  await expect(
    page.getByRole('heading', { name: /Testing Loop & Workspace/i })
  ).toBeVisible();
  await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');
}

async function configureLoopPlan(
  page: Page,
  options: {
    timeframe?: string;
    algorithm?: string;
    budget: string;
    quickRange?: '14D' | '1M' | '3M';
  }
): Promise<number> {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  if (options.quickRange) {
    await page.getByRole('button', { name: options.quickRange, exact: true }).click();
  }
  if (options.timeframe) {
    await page.locator('#ws-tf').selectOption(options.timeframe);
  }
  if (options.algorithm) {
    await page.locator('#ws-alg').selectOption(options.algorithm);
  }
  await page.locator('#ws-budget').fill(options.budget);

  const spaceText = await page.locator('text=/Space:\\s+[0-9,]+/').first().textContent();
  return Number((spaceText || '').replace(/[^0-9]/g, ''));
}

async function readCounterExecuted(page: Page): Promise<number> {
  const txt = await page.getByTestId('loop-progress-counter').textContent();
  return Number((txt || '0/1').split('/')[0].replace(/[^0-9]/g, ''));
}

test.describe('Mevo Quant Lab — Interactive Testing Loop & Workspace Acceptance', () => {
  test('1. auth fixture loads workspace in dev localhost mode and production bundle enforces AuthGate', async ({
    page,
    browser,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await expect(page.getByText('E2E Quant Trader')).toBeVisible();
    await expect(page.getByLabel('Section A — AI Assistant & Testing Loop')).toBeVisible();
    await expect(page.getByLabel('Section B — Main Chart')).toBeVisible();
    await expect(page.getByLabel('Section C — Symbols Watchlist')).toBeVisible();
    await expect(page.getByLabel('Section D — Backtest Results')).toBeVisible();

    const distDir = path.resolve(process.cwd(), 'dist');
    const distHtml = path.join(distDir, 'index.html');
    if (fs.existsSync(distHtml)) {
      const assetsDir = path.join(distDir, 'assets');
      if (fs.existsSync(assetsDir)) {
        const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
        expect(jsFiles.length).toBeGreaterThan(0);
        for (const file of jsFiles) {
          const content = fs.readFileSync(path.join(assetsDir, file), 'utf-8');
          expect(content).not.toContain('e2e_trader_1');
          expect(content).not.toContain('e2e@mevo.local');
        }
      }

      process.env.MEVO_SKIP_SERVER_LISTEN = '1';
      const { createApp } = await import('../server');
      const prodApp = await createApp({ enableVite: false, allowStatic: true });
      const prodServer = http.createServer(prodApp);
      await new Promise<void>((resolve) => prodServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = prodServer.address() as AddressInfo;

      const prodContext = await browser.newContext();
      const prodPage = await prodContext.newPage();
      try {
        await prodPage.goto(`http://127.0.0.1:${addr.port}/?section=optimisation`);
        await expect(prodPage.getByRole('heading', { name: /Sign in to Workspace/i })).toBeVisible();
        await expect(prodPage.getByRole('button', { name: /Sign in with Google/i })).toBeVisible();
        await expect(
          prodPage.getByRole('heading', { name: /Testing Loop & Workspace/i })
        ).toBeHidden();
      } finally {
        await prodContext.close();
        await new Promise<void>((resolve, reject) =>
          prodServer.close((err) => (err ? reject(err) : resolve()))
        );
      }
    }

    assertCleanRuntime(guards);
  });

  test('2. validation errors display clear alerts and block invalid runs until fixed', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await configureLoopPlan(page, { budget: '0' });
    await expect(page.getByTestId('testing-loop-validation-error')).toBeVisible();
    await expect(page.getByTestId('testing-loop-validation-error')).toContainText(
      /Run limit must be at least 1/i
    );
    await expect(page.getByRole('button', { name: /Run Testing Loop/i })).toBeDisabled();

    await page.locator('#ws-budget').fill('25');
    await expect(page.getByTestId('testing-loop-validation-error')).toBeHidden();
    await expect(page.getByRole('button', { name: /Run Testing Loop/i })).toBeEnabled();

    assertCleanRuntime(guards);
  });

  test('3. large synthetic candidate space (>50,000 configs) computes and executes cleanly', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    const spaceDigits = await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      budget: '5',
    });
    expect(spaceDigits).toBeGreaterThan(50_000);

    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');

    const executed = await readCounterExecuted(page);
    expect(executed).toBe(5);
    await expect(page.getByTestId('passes-results-table')).toBeVisible();

    assertCleanRuntime(guards);
  });

  test('4. pause and resume maintain monotonic progress and zero duplicate fingerprints', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    const spaceDigits = await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      budget: '150',
    });
    expect(spaceDigits).toBeGreaterThan(50_000);

    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText(/RUNNING|PAUSING/i);

    await page.getByRole('button', { name: /Pause Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('PAUSED');

    const pausedExecuted = await readCounterExecuted(page);
    expect(pausedExecuted).toBeGreaterThan(0);
    expect(pausedExecuted).toBeLessThan(spaceDigits);

    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await page.locator('#ws-budget').fill('3');
    await page.getByRole('button', { name: 'Loop', exact: true }).click();

    await page.getByRole('button', { name: /Resume Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');

    const doneExecuted = await readCounterExecuted(page);
    expect(doneExecuted).toBe(pausedExecuted + 3);

    const audit = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((k) =>
        k.startsWith('mevo_testing_loop_v2::')
      );
      if (keys.length === 0) return null;
      const raw = JSON.parse(window.localStorage.getItem(keys[0]) || '{}');
      const cp = raw?.summary?.checkpoint;
      return {
        checkpointVersion: cp?.checkpointVersion,
        integrityHash: cp?.integrityHash,
        runCount: raw?.summary?.runs?.length ?? 0,
        uniqueFingerprintCount: new Set(cp?.testedFingerprints || []).size,
        totalFingerprints: (cp?.testedFingerprints || []).length,
        timeframe: raw?.settings?.timeframe,
      };
    });

    expect(audit).not.toBeNull();
    expect(audit!.checkpointVersion).toBe(2);
    expect(audit!.integrityHash).toMatch(/^ck2_/);
    expect(audit!.uniqueFingerprintCount).toBe(audit!.totalFingerprints);
    expect(audit!.runCount).toBe(doneExecuted);
    expect(audit!.timeframe).toBe('M15');

    assertCleanRuntime(guards);
  });

  test('5. persistence across page reload restores checkpoint, settings, Continue Remaining, and result tabs', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      budget: '4',
      quickRange: '14D',
    });
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');

    await page.reload();
    await expect(
      page.getByRole('heading', { name: /Testing Loop & Workspace/i })
    ).toBeVisible();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');
    expect(await readCounterExecuted(page)).toBe(4);
    await expect(page.getByRole('button', { name: /Continue Remaining/i })).toBeVisible();
    await expect(page.getByTestId('passes-results-table')).toBeVisible();

    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await expect(page.locator('#ws-tf')).toHaveValue('M15');
    await expect(page.locator('#ws-alg')).toHaveValue('slow_complete');
    await expect(page.locator('#ws-budget')).toHaveValue('4');

    await page.getByRole('button', { name: /Trades Log/i }).click();
    await expect(page.getByRole('columnheader', { name: 'Side' })).toBeVisible();
    await page.getByRole('button', { name: /Monte Carlo/i }).click();
    await expect(page.getByText(/Monte Carlo Robustness/i)).toBeVisible();
    await page.getByRole('button', { name: /Strategies \(/i }).click();

    assertCleanRuntime(guards);
  });

  test('6. archive reconstruction preserves full >100 run history without truncation across reload and export', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await configureLoopPlan(page, {
      timeframe: 'H1',
      algorithm: 'slow_complete',
      budget: '110',
      quickRange: '14D',
    });
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');
    expect(await readCounterExecuted(page)).toBe(110);

    await page.reload();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');
    expect(await readCounterExecuted(page)).toBe(110);

    const persistedCounts = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((k) =>
        k.startsWith('mevo_testing_loop_v2::')
      );
      if (keys.length === 0) return null;
      const raw = JSON.parse(window.localStorage.getItem(keys[0]) || '{}');
      return {
        runsCount: raw?.summary?.runs?.length ?? 0,
        fingerprintsCount: raw?.summary?.checkpoint?.testedFingerprints?.length ?? 0,
      };
    });
    expect(persistedCounts).toEqual({ runsCount: 110, fingerprintsCount: 110 });

    // Toggle from Top 10 to All (110) and confirm every row renders without 100-row cap
    await page.getByRole('button', { name: 'Top 10', exact: true }).click();
    await expect(page.getByRole('button', { name: 'All (110)', exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="passes-results-table"] tbody tr')).toHaveCount(110);

    // Export CSV and confirm all 110 run rows plus header are written
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'CSV', exact: true }).click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const csvLines = fs
      .readFileSync(downloadPath!, 'utf-8')
      .trim()
      .split(/\r?\n/);
    expect(csvLines.length).toBe(111);

    assertCleanRuntime(guards);
  });

  test('7. corrupted checkpoint JSON and incompatible schema versions trigger recovery banner and reset cleanly', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      budget: '2',
      quickRange: '14D',
    });
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');

    const storageKey = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((k) =>
        k.startsWith('mevo_testing_loop_v2::')
      );
      return keys[0] || '';
    });
    expect(storageKey).toBeTruthy();

    // Corrupt JSON payload
    await page.evaluate((key) => {
      window.localStorage.setItem(key, '{corrupted_json_payload');
    }, storageKey);
    await page.reload();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeVisible();
    await page.getByTestId('reset-corrupted-checkpoint').click();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeHidden();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    // Incompatible future envelope version v99
    await page.evaluate((key) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({ envelopeVersion: 99, summary: null })
      );
    }, storageKey);
    await page.reload();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeVisible();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toContainText(/newer than supported/i);
    await page.getByTestId('reset-corrupted-checkpoint').click();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeHidden();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    assertCleanRuntime(guards);
  });

  test('8. navigation across primary sections and RBAC redirect guard stay error-free', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    const navButtons = ['Dashboard', 'Strategy Lab', 'Workspace', 'Market Data', 'Analytics', 'Optimisation'];
    for (const label of navButtons) {
      await page.getByRole('navigation', { name: 'Primary sections' }).getByRole('button', { name: label, exact: true }).click();
      await page.waitForLoadState('domcontentloaded');
    }

    await expect(
      page.getByRole('heading', { name: /Testing Loop & Workspace/i })
    ).toBeVisible();

    // Non-admin user navigating directly to admin route must be safely redirected
    await page.goto('/?section=admin-archive');
    await expect(page).toHaveURL(/section=dashboard/);

    assertCleanRuntime(guards);
  });
});
