import { expect, test } from '@playwright/test';

test.describe('Mevo Quant Lab — Interactive Testing Loop & Workspace Acceptance', () => {
  test('Full lifecycle: plan edits, validation, >50k space, Pause/Resume, reload persistence, results tabs, and corrupt/future checkpoint recovery', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const criticalConsoleErrors: string[] = [];

    page.on('pageerror', (err) => {
      if (!err.message.includes('WebSocket')) {
        pageErrors.push(err.message);
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        if (!txt.includes('favicon.ico') && !txt.includes('WebSocket')) {
          criticalConsoleErrors.push(txt);
        }
      }
    });

    // 1. Open interactive workspace under controlled localhost E2E auth fixture
    await page.goto('/?section=optimisation');
    await expect(
      page.getByRole('heading', { name: /Testing Loop & Workspace/i })
    ).toBeVisible();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    // Confirm all 4 workspace sections render visibly
    await expect(page.getByLabel('Section A — AI Assistant & Testing Loop')).toBeVisible();
    await expect(page.getByLabel('Section B — Main Chart')).toBeVisible();
    await expect(page.getByLabel('Section C — Symbols Watchlist')).toBeVisible();
    await expect(page.getByLabel('Section D — Backtest Results')).toBeVisible();

    // 2. Open Plan tab, verify >50,000 configuration space, edit Timeframe & test validation errors
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await page.locator('#ws-tf').selectOption('M15');
    await page.locator('#ws-alg').selectOption('slow_complete');

    // Default 'deep' scale generates a huge >50,000 configuration space
    const spaceText = await page.locator('text=/Space:\\s+[0-9,]+/').first().textContent();
    const spaceDigits = Number((spaceText || '').replace(/[^0-9]/g, ''));
    expect(spaceDigits).toBeGreaterThan(50_000);

    // Invalid Run Cap = 0 triggers accessible alert & disables Run button
    await page.locator('#ws-budget').fill('0');
    await expect(page.getByTestId('testing-loop-validation-error')).toBeVisible();
    await expect(page.getByTestId('testing-loop-validation-error')).toContainText(
      /Run limit must be at least 1/i
    );
    await expect(page.getByRole('button', { name: /Run Testing Loop/i })).toBeDisabled();

    // Restore large batch budget so RUNNING -> Pause Loop is observable in real time
    await page.locator('#ws-budget').fill('150');
    await expect(page.getByTestId('testing-loop-validation-error')).toBeHidden();
    await expect(page.getByRole('button', { name: /Run Testing Loop/i })).toBeEnabled();

    // 3. Start loop -> observe RUNNING -> click Pause Loop -> observe PAUSED
    await page.getByRole('button', { name: /Run Testing Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText(/RUNNING|PAUSING/i);
    await page.getByRole('button', { name: /Pause Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('PAUSED');

    const pausedProgress = await page.getByTestId('loop-progress-counter').textContent();
    const pausedExecuted = Number((pausedProgress || '0/1').split('/')[0].replace(/[^0-9]/g, ''));
    expect(pausedExecuted).toBeGreaterThan(0);
    expect(pausedExecuted).toBeLessThan(spaceDigits);

    // 4. Shrink batch cap to 3, Resume Loop cleanly, verify monotonic count & zero duplicate fingerprints
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await page.locator('#ws-budget').fill('3');
    await page.getByRole('button', { name: 'Loop', exact: true }).click();

    await page.getByRole('button', { name: /Resume Loop/i }).click();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');

    const doneProgress = await page.getByTestId('loop-progress-counter').textContent();
    const doneExecuted = Number((doneProgress || '0/1').split('/')[0].replace(/[^0-9]/g, ''));
    expect(doneExecuted).toBe(pausedExecuted + 3);

    const checkpointAudit = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((k) =>
        k.startsWith('mevo_testing_loop_v2::')
      );
      if (keys.length === 0) return null;
      const raw = JSON.parse(window.localStorage.getItem(keys[0]) || '{}');
      const cp = raw?.summary?.checkpoint;
      return {
        storageKey: keys[0],
        checkpointVersion: cp?.checkpointVersion,
        integrityHash: cp?.integrityHash,
        runCount: raw?.summary?.runs?.length ?? 0,
        uniqueFingerprintCount: new Set(cp?.testedFingerprints || []).size,
        totalFingerprints: (cp?.testedFingerprints || []).length,
        timeframe: raw?.settings?.timeframe,
      };
    });
    expect(checkpointAudit).not.toBeNull();
    expect(checkpointAudit!.checkpointVersion).toBe(2);
    expect(checkpointAudit!.integrityHash).toMatch(/^ck2_/);
    expect(checkpointAudit!.uniqueFingerprintCount).toBe(checkpointAudit!.totalFingerprints);
    expect(checkpointAudit!.runCount).toBe(doneExecuted);
    expect(checkpointAudit!.timeframe).toBe('M15');

    // 5. Reload browser page and verify persisted checkpoint, settings, Continue button, and results tabs
    await page.reload();
    await expect(
      page.getByRole('heading', { name: /Testing Loop & Workspace/i })
    ).toBeVisible();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('DONE');
    const reloadedCounter = await page.getByTestId('loop-progress-counter').textContent();
    const reloadedExecuted = Number((reloadedCounter || '0/1').split('/')[0].replace(/[^0-9]/g, ''));
    expect(reloadedExecuted).toBe(doneExecuted);
    await expect(page.getByRole('button', { name: /Continue Remaining/i })).toBeVisible();
    await expect(page.getByTestId('passes-results-table')).toBeVisible();

    // Verify Plan settings restored accurately across reload
    await page.getByRole('button', { name: 'Plan', exact: true }).click();
    await expect(page.locator('#ws-tf')).toHaveValue('M15');
    await expect(page.locator('#ws-alg')).toHaveValue('slow_complete');
    await expect(page.locator('#ws-budget')).toHaveValue('3');

    // 6. Inspect Trades Log and Monte Carlo result tabs with non-empty hydrated data
    await page.getByRole('button', { name: /Trades Log/i }).click();
    await expect(page.getByRole('columnheader', { name: 'Side' })).toBeVisible();
    await page.getByRole('button', { name: /Monte Carlo/i }).click();
    await expect(page.getByText(/Monte Carlo Robustness/i)).toBeVisible();
    await page.getByRole('button', { name: /Strategies \(/i }).click();

    // 7. Inject corrupted checkpoint payload -> reload -> verify recovery alert -> click Reset
    await page.evaluate((key) => {
      window.localStorage.setItem(key, '{corrupted_json_payload');
    }, checkpointAudit!.storageKey);
    await page.reload();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeVisible();
    await page.getByTestId('reset-corrupted-checkpoint').click();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeHidden();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    // 8. Inject future schema v99 envelope -> reload -> verify recovery alert -> click Reset
    await page.evaluate((key) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({ envelopeVersion: 99, summary: null })
      );
    }, checkpointAudit!.storageKey);
    await page.reload();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeVisible();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toContainText(/newer than supported/i);
    await page.getByTestId('reset-corrupted-checkpoint').click();
    await expect(page.getByTestId('checkpoint-recovery-banner')).toBeHidden();
    await expect(page.getByTestId('loop-status-badge')).toHaveText('IDLE');

    expect(pageErrors).toEqual([]);
    expect(criticalConsoleErrors).toEqual([]);
  });
});
