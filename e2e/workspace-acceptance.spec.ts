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
    durationValue: string;
    durationUnit?: 'min' | 'sec';
    quickRange?: '14D' | '1M' | '3M';
  }
): Promise<number> {
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  if (options.quickRange) {
    await page
      .getByRole('region', { name: 'Section A — AI Assistant & Testing Loop' })
      .getByRole('button', { name: options.quickRange, exact: true })
      .click();
  }
  if (options.timeframe) {
    await page.locator('#ws-tf').selectOption(options.timeframe);
  }
  if (options.algorithm) {
    await page.locator('#ws-alg').selectOption(options.algorithm);
  }
  if (options.durationUnit) {
    await page.locator('#ws-time-unit').selectOption(options.durationUnit);
  }
  await page.locator('#ws-time-budget').fill(options.durationValue);

  const spaceText = await page.locator('text=/Space:\\s+[0-9,]+/').first().textContent();
  return Number((spaceText || '').replace(/[^0-9]/g, ''));
}

async function configureTwoAxisSpace(
  page: Page,
  first: { start: string; step: string; end: string },
  second: { start: string; step: string; end: string }
): Promise<void> {
  await page.getByRole('button', { name: 'Clear all', exact: true }).click();
  const checkboxes = page.locator('section[aria-label="Section A — AI Assistant & Testing Loop"] input[type="checkbox"]');
  await checkboxes.nth(0).check();
  await checkboxes.nth(1).check();

  const startInputs = page.locator('section[aria-label="Section A — AI Assistant & Testing Loop"] input[aria-label$=" start"]');
  const stepInputs = page.locator('section[aria-label="Section A — AI Assistant & Testing Loop"] input[aria-label$=" step"]');
  const endInputs = page.locator('section[aria-label="Section A — AI Assistant & Testing Loop"] input[aria-label$=" end"]');

  await startInputs.nth(0).fill(first.start);
  await stepInputs.nth(0).fill(first.step);
  await endInputs.nth(0).fill(first.end);

  await startInputs.nth(1).fill(second.start);
  await stepInputs.nth(1).fill(second.step);
  await endInputs.nth(1).fill(second.end);
}

async function readCounterExecuted(page: Page): Promise<number> {
  const txt = await page.getByTestId('loop-progress-counter').textContent();
  return Number((txt || '0').replace(/[^0-9]/g, ''));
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

  test('2. user-defined loop duration & test period controls on Loop/Plan tabs and validation behave cleanly', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    // Ensure legacy fixed-run cap control is absent
    await expect(page.locator('#ws-budget')).toHaveCount(0);

    // Fresh workspace starts unset: button reads cleanly "Run Testing Loop" (no "(10:00)")
    const runLoopBtn = page.getByRole('button', { name: 'Run Testing Loop', exact: true });
    await expect(runLoopBtn).toBeVisible();
    await expect(runLoopBtn).toHaveText('Run Testing Loop');
    await expect(page.getByTestId('loop-time-telemetry')).toHaveText('Duration not set');
    await expect(page.getByTestId('loop-space-status')).toContainText(/Space:\s+[1-9][0-9,]*\s+configs/);
    await expect(page.locator('#ws-time-budget')).toHaveValue('');

    // Clicking Run Testing Loop before defining duration highlights required validation cleanly
    await runLoopBtn.click();
    await expect(page.getByTestId('testing-loop-validation-error')).toBeVisible();
    await expect(page.getByTestId('testing-loop-validation-error')).toContainText(
      /Time budget must be at least 1 second/i
    );
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    // Duration presets and Test Period quick chips are directly available on the Loop tab
    for (const preset of ['5m', '10m', '30m', '1h']) {
      await expect(page.getByRole('button', { name: preset, exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: '30m', exact: true }).click();
    await expect(page.locator('#ws-time-budget')).toHaveValue('30');
    await expect(page.locator('#ws-time-unit')).toHaveValue('min');
    await expect(page.getByTestId('testing-loop-validation-error')).toBeHidden();
    await expect(page.getByTestId('loop-time-telemetry')).toHaveText('Elapsed 00:00 / 30:00');

    await page.getByRole('button', { name: '1h', exact: true }).click();
    await expect(page.locator('#ws-time-budget')).toHaveValue('1');
    await expect(page.locator('#ws-time-unit')).toHaveValue('hr');

    await page
      .getByRole('region', { name: 'Section A — AI Assistant & Testing Loop' })
      .getByRole('button', { name: '1M', exact: true })
      .click();
    await expect(page.getByText(/30D ·/)).toBeVisible();

    await configureLoopPlan(page, { durationValue: '0', durationUnit: 'sec' });
    await expect(page.getByTestId('testing-loop-validation-error')).toBeVisible();
    await expect(page.getByTestId('testing-loop-validation-error')).toContainText(
      /Time budget must be at least 1 second/i
    );
    await expect(page.getByRole('button', { name: 'Run Testing Loop', exact: true })).toBeDisabled();

    await page.locator('#ws-time-budget').fill('10');
    await expect(page.getByTestId('testing-loop-validation-error')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Run Testing Loop', exact: true })).toBeEnabled();

    assertCleanRuntime(guards);
  });

  test('3. time-bounded execution expires cleanly on large >50k space and finite spaces exhaust with Best Inputs breakdown', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    const spaceDigits = await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      durationUnit: 'sec',
      durationValue: '1',
      quickRange: '1M',
    });
    expect(spaceDigits).toBeGreaterThan(50_000);

    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('TIME EXPIRED', {
      timeout: 15_000,
    });

    const executed = await readCounterExecuted(page);
    expect(executed).toBeGreaterThan(0);
    await expect(page.getByTestId('loop-time-telemetry')).toContainText(/Elapsed .* \/ 00:01/);
    await expect(page.getByRole('button', { name: 'Continue Loop', exact: true })).toBeVisible();
    await expect(page.getByTestId('passes-results-table')).toBeVisible();
    await expect(page.getByTestId('best-inputs-breakdown')).toBeVisible();
    await expect(page.getByTestId('best-inputs-breakdown')).toContainText('Best Profit Factor');
    await expect(page.getByTestId('best-inputs-breakdown')).toContainText('Best Final Balance');
    await expect(page.getByTestId('best-inputs-breakdown')).toContainText('Lowest Drawdown');
    await expect(page.getByTestId('best-inputs-breakdown')).toContainText('Best Net Profit');

    // Now configure a small 6-combo space (2x3) under 30s time budget -> stops early as EXHAUSTED
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await configureTwoAxisSpace(
      page,
      { start: '5', step: '5', end: '10' },
      { start: '20', step: '5', end: '30' }
    );
    await page.locator('#ws-time-budget').fill('30');
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();

    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED', { timeout: 15_000 });
    expect(await readCounterExecuted(page)).toBe(6);
    await expect(page.getByTestId('loop-space-status')).toContainText(/Space exhausted/i);

    assertCleanRuntime(guards);
  });

  test('4. pause and resume preserve elapsed active time, cursor, and zero duplicate fingerprints', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    const spaceDigits = await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      durationUnit: 'sec',
      durationValue: '15',
      quickRange: '3M',
    });
    expect(spaceDigits).toBeGreaterThan(50_000);

    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText(/RUNNING|PAUSING/i);

    await page.waitForTimeout(250);
    await page.getByRole('button', { name: /Pause Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('PAUSED', { timeout: 10_000 });

    const pausedExecuted = await readCounterExecuted(page);
    expect(pausedExecuted).toBeGreaterThan(0);
    expect(pausedExecuted).toBeLessThan(spaceDigits);
    await expect(page.getByRole('button', { name: /Resume Loop/i })).toBeVisible();

    await page.getByRole('button', { name: /Resume Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText(/RUNNING|RESUMING|TIME EXPIRED/i);

    // Wait briefly so additional fresh combinations execute, then stop cleanly
    await page.waitForTimeout(250);
    if (await page.getByRole('button', { name: /Stop Loop/i }).isVisible()) {
      await page.getByRole('button', { name: /Stop Loop/i }).click();
    }
    await expect(page.getByTestId('loop-status-badge')).toHaveText(/CANCELLED|TIME EXPIRED/, {
      timeout: 10_000,
    });

    const resumedExecuted = await readCounterExecuted(page);
    expect(resumedExecuted).toBeGreaterThanOrEqual(pausedExecuted);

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
        timeBudgetMs: raw?.settings?.timeBudgetMs,
        elapsedActiveMs: cp?.elapsedActiveMs ?? 0,
      };
    });

    expect(audit).not.toBeNull();
    expect(audit!.checkpointVersion).toBe(2);
    expect(audit!.integrityHash).toMatch(/^ck2_/);
    expect(audit!.uniqueFingerprintCount).toBe(audit!.totalFingerprints);
    expect(audit!.runCount).toBe(resumedExecuted);
    expect(audit!.timeframe).toBe('M15');
    expect(audit!.timeBudgetMs).toBe(15_000);
    expect(audit!.elapsedActiveMs).toBeGreaterThan(0);

    assertCleanRuntime(guards);
  });

  test('5. persistence across page reload restores checkpoint, time budget settings, Continue Loop, and result tabs', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    await configureLoopPlan(page, {
      timeframe: 'M15',
      algorithm: 'slow_complete',
      durationUnit: 'sec',
      durationValue: '1',
      quickRange: '14D',
    });
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('TIME EXPIRED', {
      timeout: 15_000,
    });
    const executedBeforeReload = await readCounterExecuted(page);
    expect(executedBeforeReload).toBeGreaterThan(0);

    await page.reload();
    await expect(
      page.getByRole('heading', { name: /Testing Loop & Workspace/i })
    ).toBeVisible();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('TIME EXPIRED');
    expect(await readCounterExecuted(page)).toBe(executedBeforeReload);
    await expect(page.getByRole('button', { name: 'Continue Loop', exact: true })).toBeVisible();
    await expect(page.getByTestId('passes-results-table')).toBeVisible();
    await expect(page.getByTestId('best-inputs-breakdown')).toBeVisible();

    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await expect(page.locator('#ws-tf')).toHaveValue('M15');
    await expect(page.locator('#ws-alg')).toHaveValue('slow_complete');
    await expect(page.locator('#ws-time-unit')).toHaveValue('sec');
    await expect(page.locator('#ws-time-budget')).toHaveValue('1');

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

    // 10 * 12 = 120 valid configurations (>100 legacy cap) executed within 30s time budget
    await configureLoopPlan(page, {
      timeframe: 'H1',
      algorithm: 'slow_complete',
      durationUnit: 'sec',
      durationValue: '30',
      quickRange: '14D',
    });
    await configureTwoAxisSpace(
      page,
      { start: '2', step: '1', end: '11' }, // 10 values: 2..11
      { start: '20', step: '1', end: '31' } // 12 values: 20..31 => 120 combos
    );
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED', {
      timeout: 30_000,
    });
    expect(await readCounterExecuted(page)).toBe(120);

    await page.reload();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED');
    expect(await readCounterExecuted(page)).toBe(120);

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
    expect(persistedCounts).toEqual({ runsCount: 120, fingerprintsCount: 120 });

    // Toggle from Top 10 to All (120) and confirm every row renders without 100-row cap
    await page.getByRole('button', { name: 'Top 10', exact: true }).click();
    await expect(page.getByRole('button', { name: 'All (120)', exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="passes-results-table"] tbody tr')).toHaveCount(120);

    // Clicking Best Profit Factor card inspects that run cleanly
    await page.getByTestId('best-inputs-breakdown').getByRole('button').first().click();

    // Export CSV and confirm all 120 run rows plus header are written
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'CSV', exact: true }).click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const csvLines = fs
      .readFileSync(downloadPath!, 'utf-8')
      .trim()
      .split(/\r?\n/);
    expect(csvLines.length).toBe(121);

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
      durationUnit: 'sec',
      durationValue: '15',
      quickRange: '14D',
    });
    await configureTwoAxisSpace(
      page,
      { start: '5', step: '5', end: '10' },
      { start: '20', step: '10', end: '20' }
    );
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED', { timeout: 15_000 });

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
      await page
        .getByRole('navigation', { name: 'Primary sections' })
        .getByRole('button', { name: label, exact: true })
        .click();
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

  test('9. Prop Firm Evaluation Simulator evaluates completed test, supports custom fictional profiles, charts, sorting, and persistence without mutating Optimizer results', async ({
    page,
  }) => {
    const guards = attachRuntimeErrorGuards(page);
    await openOptimisationWorkspace(page);

    // Run a short loop so completed strategies & trades exist
    await configureLoopPlan(page, {
      timeframe: 'H1',
      algorithm: 'slow_complete',
      durationUnit: 'sec',
      durationValue: '15',
      quickRange: '1M',
    });
    await configureTwoAxisSpace(
      page,
      { start: '5', step: '5', end: '10' },
      { start: '20', step: '5', end: '25' }
    );
    await page.getByRole('button', { name: 'Loop', exact: true }).click();
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED', { timeout: 20_000 });
    expect(await readCounterExecuted(page)).toBe(4);

    // Open Prop Firm Evaluation tab
    await page.getByRole('button', { name: 'Prop Firm Evaluation', exact: true }).click();
    await expect(page.getByTestId('prop-firm-evaluation-panel')).toBeVisible();
    await expect(page.getByTestId('prop-eval-kpi-grid')).toBeVisible();
    await expect(page.getByTestId('prop-eval-charts-grid')).toBeVisible();
    await expect(page.getByTestId('prop-eval-comparison-table')).toBeVisible();
    await expect(page.getByTestId('prop-eval-detail-panel')).toBeVisible();

    // Expect 5 default fictional profiles evaluated
    await expect(page.locator('[data-testid="prop-eval-comparison-table"] tbody tr')).toHaveCount(5);

    // Create a custom fictional profile, first verifying invalid form validation
    await page.getByRole('button', { name: 'New Profile', exact: true }).click();
    await expect(page.getByTestId('prop-profile-editor-form')).toBeVisible();
    await page.locator('#pf-bal').fill('-100');
    await page.getByRole('button', { name: 'Save Fictional Profile', exact: true }).click();
    await expect(page.getByTestId('prop-profile-form-errors')).toBeVisible();

    // Fix validation and save
    await page.locator('#pf-name').fill('Sim Custom E2E ($75k)');
    await page.locator('#pf-bal').fill('75000');
    await page.locator('#pf-daily-dd').fill('5');
    await page.locator('#pf-overall-dd').fill('10');
    await page.getByRole('button', { name: 'Save Fictional Profile', exact: true }).click();
    await expect(page.getByTestId('prop-profile-form-errors')).toBeHidden();

    // Re-run evaluation and confirm 6 profiles appear
    await page.getByTestId('run-prop-evaluation-btn').click();
    await expect(page.locator('[data-testid="prop-eval-comparison-table"] tbody tr')).toHaveCount(6);
    await expect(page.getByTestId('prop-eval-comparison-table')).toContainText('Sim Custom E2E ($75k)');

    // Test search filter & detail tab toggle (Events <-> Daily Ledger)
    await page.getByLabel('Filter evaluation profiles').fill('Sim Custom E2E');
    await expect(page.locator('[data-testid="prop-eval-comparison-table"] tbody tr')).toHaveCount(1);
    await page.getByLabel('Filter evaluation profiles').fill('');
    await expect(page.locator('[data-testid="prop-eval-comparison-table"] tbody tr')).toHaveCount(6);

    await page.getByRole('button', { name: /Daily Ledger \(/i }).click();
    await expect(page.getByRole('columnheader', { name: 'Trading Day' })).toBeVisible();
    await page.getByRole('button', { name: /Chronological Events \(/i }).click();
    await expect(page.getByRole('columnheader', { name: 'Timestamp UTC' })).toBeVisible();

    // Reload page and confirm original Optimizer pass count AND saved Prop Evaluation store persist cleanly
    await page.reload();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('EXHAUSTED');
    expect(await readCounterExecuted(page)).toBe(4);
    await page.getByRole('button', { name: 'Prop Firm Evaluation', exact: true }).click();
    await expect(page.locator('[data-testid="prop-eval-comparison-table"] tbody tr')).toHaveCount(6);

    assertCleanRuntime(guards);
  });
});
