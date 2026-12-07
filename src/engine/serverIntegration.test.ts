import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.MEVO_SKIP_SERVER_LISTEN = '1';

let server: http.Server;
let baseUrl = '';

before(async () => {
  const { createApp } = await import('../../server');
  const app = await createApp({ enableVite: false, allowStatic: false });
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('HTTP API: /api/health, /api/integrations/status, and /api/mt5/status return truthful cloud states', async () => {
  const healthResp = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as { status: string; service: string };
  assert.equal(health.status, 'ok');
  assert.equal(health.service, 'mevo-quant-lab');

  const intResp = await fetch(`${baseUrl}/api/integrations/status`);
  assert.equal(intResp.status, 200);
  const intJson = (await intResp.json()) as {
    providers: { id: string; state: string }[];
    mt5Pairing: { canExecuteNatively: boolean };
  };
  assert.ok(Array.isArray(intJson.providers));
  assert.equal(intJson.mt5Pairing.canExecuteNatively, false);

  const mt5StatusResp = await fetch(`${baseUrl}/api/mt5/status`);
  assert.equal(mt5StatusResp.status, 200);
  const mt5Status = (await mt5StatusResp.json()) as { available: boolean };
  if (process.platform !== 'win32') {
    assert.equal(mt5Status.available, false);
  }
});

test('HTTP API: /api/market/live-klines rejects cross-instrument proxy symbols with 400', async () => {
  const resp = await fetch(`${baseUrl}/api/market/live-klines?symbol=EURUSD`);
  assert.equal(resp.status, 400);
  const body = (await resp.json()) as { live: boolean; error: string };
  assert.equal(body.live, false);
  assert.match(body.error, /EURUSD/i);
});

test('HTTP API: /api/data/parse-csv enforces validation, rejects non-string/oversized payloads, and returns Data Quality metrics', async () => {
  const validDirtyCsv = [
    '2026-09-01T00:00:00Z,1.0850,1.0852,1.0850,2.0',
    'bad_ts,1.0850,1.0852,1.0850,1.0',
    '2026-09-01T00:01:00Z,1.0860,1.0855,1.0860,1.0',
  ].join('\n');

  const okResp = await fetch(`${baseUrl}/api/data/parse-csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv: validDirtyCsv, symbol: 'EURUSD', provider: 'Integration CSV' }),
  });
  assert.equal(okResp.status, 200);
  const summary = (await okResp.json()) as {
    recordsReceived: number;
    recordsAccepted: number;
    recordsRejected: number;
    headerSkipped: boolean;
    fingerprint: string;
    rejectionReasons: { invalidTimestamp: number; crossedSpread: number };
  };
  assert.equal(summary.headerSkipped, false);
  assert.equal(summary.recordsReceived, 3);
  assert.equal(summary.recordsAccepted, 1);
  assert.equal(summary.recordsRejected, 2);
  assert.equal(summary.rejectionReasons.invalidTimestamp, 1);
  assert.equal(summary.rejectionReasons.crossedSpread, 1);
  assert.match(summary.fingerprint, /^[0-9a-f]{64}$/);

  const badTypeResp = await fetch(`${baseUrl}/api/data/parse-csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv: { notAString: true }, symbol: 'EURUSD' }),
  });
  assert.equal(badTypeResp.status, 400);

  const emptyResp = await fetch(`${baseUrl}/api/data/parse-csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv: '   ' }),
  });
  assert.equal(emptyResp.status, 400);

  // Exceed 5 MB Express JSON cap
  const oversized = '2026-09-01T00:00:00Z,1.1,1.1002\n'.repeat(180_000);
  const tooBigResp = await fetch(`${baseUrl}/api/data/parse-csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ csv: oversized, symbol: 'EURUSD' }),
  });
  assert.equal(tooBigResp.status, 413);
});

test('HTTP API: /api/mt5/parse-report reconciles valid HTML report and rejects invalid inputs', async () => {
  const sampleHtml = `<!DOCTYPE html><html><body><table>
    <tr><td>Company:</td><td><b>Broker Test</b></td></tr>
    <tr><td>Total Net Profit:</td><td><b>49.00</b></td></tr>
    <tr><th colspan="10">Deals</th></tr>
    <tr><th>Time</th><th>Deal</th><th>Symbol</th><th>Type</th><th>Direction</th><th>Volume</th><th>Price</th><th>Order</th><th>Commission</th><th>Fee</th><th>Swap</th><th>Profit</th><th>Balance</th><th>Comment</th></tr>
    <tr><td>2026.09.01 10:00:00</td><td>1</td><td>EURUSD</td><td>buy</td><td>in</td><td>0.10</td><td>1.10000</td><td>101</td><td>-0.50</td><td>0.00</td><td>0.00</td><td>0.00</td><td>10000.00</td><td>#101</td></tr>
    <tr><td>2026.09.01 12:00:00</td><td>2</td><td>EURUSD</td><td>sell</td><td>out</td><td>0.10</td><td>1.10500</td><td>102</td><td>-0.50</td><td>0.00</td><td>0.00</td><td>50.00</td><td>10049.00</td><td>#101</td></tr>
  </table></body></html>`;

  const okResp = await fetch(`${baseUrl}/api/mt5/parse-report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: sampleHtml }),
  });
  assert.equal(okResp.status, 200);
  const parsed = (await okResp.json()) as {
    trades: unknown[];
    validation: { valid: boolean; reconciledNetProfit: number };
  };
  assert.equal(parsed.validation.valid, true);
  assert.equal(parsed.trades.length, 1);
  assert.equal(parsed.validation.reconciledNetProfit, 49);

  const nonStringResp = await fetch(`${baseUrl}/api/mt5/parse-report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ html: 42 }),
  });
  assert.equal(nonStringResp.status, 400);
});

test('HTTP API: /api/backtests CRUD enforces strict schema & id validation and cleans up safely', async () => {
  const testId = `QA-INT-${Date.now()}`;
  const badPathIdResp = await fetch(`${baseUrl}/api/backtests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: '../escape', config: { symbol: 'EURUSD', strategyId: 's', engine: 'pine' } }),
  });
  assert.equal(badPathIdResp.status, 400);

  const badCfgResp = await fetch(`${baseUrl}/api/backtests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: testId, config: { symbol: '' } }),
  });
  assert.equal(badCfgResp.status, 400);

  const createResp = await fetch(`${baseUrl}/api/backtests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: testId,
      createdAt: new Date().toISOString(),
      config: { symbol: 'EURUSD', strategyId: 'qa-strat', engine: 'pine', timeframe: 'H1' },
      executed: true,
    }),
  });
  assert.equal(createResp.status, 201);

  const listResp = await fetch(`${baseUrl}/api/backtests`);
  assert.equal(listResp.status, 200);
  const listJson = (await listResp.json()) as { items: { id: string }[] };
  assert.ok(listJson.items.some((b) => b.id === testId));

  // Unconfirmed bulk DELETE must be rejected cleanly
  const unconfirmedDel = await fetch(`${baseUrl}/api/backtests`, { method: 'DELETE' });
  assert.equal(unconfirmedDel.status, 400);

  // Clean up only the integration test item
  const delResp = await fetch(`${baseUrl}/api/backtests/${encodeURIComponent(testId)}`, {
    method: 'DELETE',
  });
  assert.equal(delResp.status, 200);
});

test('HTTP API: /api/mt5/execute enforces parity & DLL block and reports not_performed on non-Windows cloud hosts', async () => {
  const mismatchResp = await fetch(`${baseUrl}/api/mt5/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'void OnTick() {}',
      setFileText: 'Lot=0.1',
      eaSha256: 'deadbeef',
      setSha256: 'deadbeef',
    }),
  });
  assert.equal(mismatchResp.status, 400);

  const dllResp = await fetch(`${baseUrl}/api/mt5/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: '#import "kernel32.dll"\nint GetTickCount();\n#import',
      setFileText: '',
    }),
  });
  assert.equal(dllResp.status, 400);

  const validResp = await fetch(`${baseUrl}/api/mt5/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'void OnTick() {}',
      setFileText: 'Lot=0.1',
    }),
  });
  assert.equal(validResp.status, 200);
  const execJson = (await validResp.json()) as { status: string; verifiedParity: boolean };
  if (process.platform !== 'win32') {
    assert.equal(execJson.status, 'not_performed');
    assert.equal(execJson.verifiedParity, false);
  }
});

test('HTTP API: /api/strategies, /api/optimisations, and /api/mt5/agent/script work cleanly and clean up', async () => {
  const stratId = `QA-STRAT-${Date.now()}`;
  const saveStrat = await fetch(`${baseUrl}/api/strategies`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      setActive: false,
      strategy: {
        id: stratId,
        name: 'QA Persisted Strategy',
        engine: 'pine',
        version: 'v5',
        description: 'Integration test strategy',
        code: '//@version=5\nstrategy("QA", overlay=true)',
        params: [],
        compiledValid: true,
        diagnostics: [],
      },
    }),
  });
  assert.equal(saveStrat.status, 201);

  const listStrats = await fetch(`${baseUrl}/api/strategies`);
  assert.equal(listStrats.status, 200);
  const stratsJson = (await listStrats.json()) as { items: { id: string }[] };
  assert.ok(stratsJson.items.some((s) => s.id === stratId));

  const delStrat = await fetch(`${baseUrl}/api/strategies/${encodeURIComponent(stratId)}`, {
    method: 'DELETE',
  });
  assert.equal(delStrat.status, 200);

  const scriptResp = await fetch(`${baseUrl}/api/mt5/agent/script`);
  assert.equal(scriptResp.status, 200);
  const scriptText = await scriptResp.text();
  assert.match(scriptText, /MT5_AGENT_PAIRING_SECRET/);
  assert.match(scriptText, /terminal64\.exe/);

  const testMt5Probe = await fetch(`${baseUrl}/api/integrations/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providerId: 'mt5_local_agent' }),
  });
  assert.equal(testMt5Probe.status, 200);
  const probeJson = (await testMt5Probe.json()) as { providerId: string; state: string };
  assert.equal(probeJson.providerId, 'mt5_local_agent');

  // Verify /api/optimisations retains >150 runs and time-budget metadata losslessly
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const optTmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'mevo-opt-srv-'));
  const prevOptDir = process.env.MEVO_DATA_DIR;
  process.env.MEVO_DATA_DIR = optTmpDir;
  try {
    const optRuns = Array.from({ length: 220 }, (_, i) => ({
      id: `OPT-${i + 1}`,
      passNumber: i + 1,
      params: { fastPeriod: 5 + i },
      netProfit: 100 + i,
      netProfitPct: 1 + i * 0.01,
      maxDrawdown: 50,
      maxDrawdownPct: 0.5,
      profitToDrawdownRatio: 2 + i * 0.01,
      profitFactor: 1.5,
      winRate: 55,
      sharpeRatio: 1.1,
      deflatedSharpeRatio: 0.9,
      recoveryFactor: 2,
      expectedPayoff: 10,
      complexScore: 15,
      criterionScore: 2 + i * 0.01,
      totalTrades: 12,
      winningTrades: 7,
      bestTradePnl: 30,
      isOverfitWarning: false,
      configFingerprint: `fp_srv_${i}`,
    }));
    const optStrategyId = `QA-OPT-${Date.now()}`;
    const postOpt = await fetch(`${baseUrl}/api/optimisations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategyId: optStrategyId,
        summary: {
          algorithm: 'slow_complete',
          criterion: 'profit_to_drawdown_max',
          searchMode: 'exhaustive',
          totalPlanned: 220,
          totalExecuted: 220,
          profitableCount: 220,
          stoppedEarly: false,
          foundProfitable: true,
          elapsedMs: 1200,
          timeBudgetMs: 600_000,
          elapsedActiveMs: 1200,
          spaceExhausted: true,
          loopStatus: 'exhausted',
          runs: optRuns,
          top10ByProfitToDrawdown: optRuns.slice(0, 10),
        },
      }),
    });
    assert.equal(postOpt.status, 201);
    const listOpts = await fetch(`${baseUrl}/api/optimisations`);
    assert.equal(listOpts.status, 200);
    const optsJson = (await listOpts.json()) as {
      byStrategy: Record<
        string,
        {
          runs: unknown[];
          timeBudgetMs?: number;
          elapsedActiveMs?: number;
          spaceExhausted?: boolean;
          loopStatus?: string;
        }
      >;
    };
    const savedOpt = optsJson.byStrategy[optStrategyId];
    assert.ok(savedOpt, 'Server /api/optimisations must retain the saved strategy summary');
    assert.equal(savedOpt.runs.length, 220);
    assert.equal(savedOpt.timeBudgetMs, 600_000);
    assert.equal(savedOpt.elapsedActiveMs, 1200);
    assert.equal(savedOpt.spaceExhausted, true);
    assert.equal(savedOpt.loopStatus, 'exhausted');
  } finally {
    if (prevOptDir === undefined) {
      delete process.env.MEVO_DATA_DIR;
    } else {
      process.env.MEVO_DATA_DIR = prevOptDir;
    }
    fsMod.rmSync(optTmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: authenticated outbound Windows MT5 Agent registration, job poll, and verified report dispatch work end-to-end', async () => {
  const prevSecret = process.env.MT5_AGENT_PAIRING_SECRET;
  const testSecret = 'qa-pairing-secret-token-2026';
  process.env.MT5_AGENT_PAIRING_SECRET = testSecret;

  try {
    const unauthResp = await fetch(`${baseUrl}/api/mt5/agent/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'win-qa-1', osPlatform: 'win32', terminalPath: 'C:\\MT5\\terminal64.exe' }),
    });
    assert.equal(unauthResp.status, 401);

    const badTokenResp = await fetch(`${baseUrl}/api/mt5/agent/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ agentId: 'win-qa-1', osPlatform: 'win32', terminalPath: 'C:\\MT5\\terminal64.exe' }),
    });
    assert.equal(badTokenResp.status, 401);

    const regResp = await fetch(`${baseUrl}/api/mt5/agent/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${testSecret}`,
      },
      body: JSON.stringify({
        agentId: 'win-qa-1',
        machineName: 'QA-WIN10-BOX',
        osPlatform: 'win32',
        terminalPath: 'C:\\Program Files\\MetaTrader 5\\terminal64.exe',
      }),
    });
    assert.equal(regResp.status, 200);

    const statusResp = await fetch(`${baseUrl}/api/integrations/status`);
    const statusJson = (await statusResp.json()) as { mt5Pairing: { canExecuteNatively: boolean; pairedAgentId: string } };
    assert.equal(statusJson.mt5Pairing.canExecuteNatively, true);
    assert.equal(statusJson.mt5Pairing.pairedAgentId, 'win-qa-1');

    // Launch /api/mt5/execute which will queue job for win-qa-1 and wait for report
    const execPromise = fetch(`${baseUrl}/api/mt5/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategyName: 'QABridgeEA',
        code: 'void OnTick() {}',
        setFileText: 'Lot=0.1',
        config: { symbol: 'EURUSD', timeframe: 'H1' },
      }),
    });

    // Poll until job appears
    let job: { runId: string; mq5Sha256: string } | null = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const pollResp = await fetch(`${baseUrl}/api/mt5/agent/poll?agentId=win-qa-1`, {
        headers: { Authorization: `Bearer ${testSecret}` },
      });
      const pollJson = (await pollResp.json()) as { job: { runId: string; mq5Sha256: string } | null };
      if (pollJson.job) {
        job = pollJson.job;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(job?.runId, 'Paired Windows agent must receive queued MT5 job');

    const sampleHtml = `<!DOCTYPE html><html><body><table>
      <tr><td>Company:</td><td><b>Broker QA Agent</b></td></tr>
      <tr><td>Total Net Profit:</td><td><b>49.00</b></td></tr>
      <tr><th colspan="10">Deals</th></tr>
      <tr><th>Time</th><th>Deal</th><th>Symbol</th><th>Type</th><th>Direction</th><th>Volume</th><th>Price</th><th>Order</th><th>Commission</th><th>Fee</th><th>Swap</th><th>Profit</th><th>Balance</th><th>Comment</th></tr>
      <tr><td>2026.09.01 10:00:00</td><td>1</td><td>EURUSD</td><td>buy</td><td>in</td><td>0.10</td><td>1.10000</td><td>101</td><td>-0.50</td><td>0.00</td><td>0.00</td><td>0.00</td><td>10000.00</td><td>#101</td></tr>
      <tr><td>2026.09.01 12:00:00</td><td>2</td><td>EURUSD</td><td>sell</td><td>out</td><td>0.10</td><td>1.10500</td><td>102</td><td>-0.50</td><td>0.00</td><td>0.00</td><td>50.00</td><td>10049.00</td><td>#101</td></tr>
    </table></body></html>`;

    const submitResp = await fetch(`${baseUrl}/api/mt5/agent/submit-result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${testSecret}`,
      },
      body: JSON.stringify({
        agentId: 'win-qa-1',
        runId: job.runId,
        status: 'executed',
        compilation: {
          status: 'compiled',
          ex5Path: 'QABridgeEA.ex5',
          ex5Exists: true,
          mq5Sha256: job.mq5Sha256,
          ex5Sha256: 'abc123ex5hash',
          logExcerpt: '0 errors, 0 warnings',
          errors: 0,
          warnings: 0,
        },
        reportHtml: sampleHtml,
      }),
    });
    assert.equal(submitResp.status, 200);

    const execResp = await execPromise;
    assert.equal(execResp.status, 200);
    const execResult = (await execResp.json()) as {
      status: string;
      verifiedParity: boolean;
      brokerServer: string | null;
      trades: unknown[];
    };
    assert.equal(execResult.status, 'executed');
    assert.equal(execResult.verifiedParity, true);
    assert.equal(execResult.brokerServer, 'Broker QA Agent');
    assert.equal(execResult.trades.length, 1);
  } finally {
    if (prevSecret === undefined) {
      delete process.env.MT5_AGENT_PAIRING_SECRET;
    } else {
      process.env.MT5_AGENT_PAIRING_SECRET = prevSecret;
    }
  }
});

test('HTTP API: JSON persistence reports HTTP 500 write failures honestly and tracks >5000-tick dataset truncation', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { PRESET_DATASETS } = await import('./presets');

  assert.ok(
    PRESET_DATASETS.some((d) => d.symbol === 'ETHUSDT'),
    'PRESET_DATASETS must expose ETHUSDT to match MarketDataView live-sync copy'
  );

  // 1. Custom symbol persistence + truncation disclosure (>5000 ticks)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mevo-qa-data-'));
  const prevDataDir = process.env.MEVO_DATA_DIR;
  process.env.MEVO_DATA_DIR = tmpDir;

  try {
    const startTs = Date.UTC(2026, 8, 1, 0, 0, 0);
    const over5kTicks = Array.from({ length: 5010 }, (_, idx) => ({
      timestampUtc: startTs + idx * 1000,
      symbol: 'GBPUSD',
      bid: 1.3000,
      ask: 1.3002,
      volume: 1,
      flags: 'BID_ASK',
      source: 'Integration CSV',
      qualityStatus: 'valid',
    }));

    const saveDs = await fetch(`${baseUrl}/api/market/datasets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dataset: {
          symbol: 'GBPUSD',
          name: 'GBPUSD Custom Feed',
          assetClass: 'Forex',
          provenanceType: 'uploaded',
          isSynthetic: false,
          isIncomplete: false,
          provider: 'Integration CSV',
          licenseNote: 'Test CSV',
          tickCount: 5010,
          dateFrom: '2026-09-01',
          dateTo: '2026-09-01',
          qualityScore: 100,
          gapsDetected: 0,
          duplicatesRemoved: 0,
          avgSpreadPips: 2,
          pipSize: 0.0001,
          contractSize: 100_000,
          basePrice: 1.3,
          volatility: 0.7,
        },
        ticks: over5kTicks,
      }),
    });
    assert.equal(saveDs.status, 201);
    const saveDsJson = (await saveDs.json()) as {
      saved: boolean;
      tickCount: number;
      truncated: boolean;
    };
    assert.equal(saveDsJson.saved, true);
    assert.equal(saveDsJson.tickCount, 5000);
    assert.equal(saveDsJson.truncated, true);

    const listDs = await fetch(`${baseUrl}/api/market/datasets`);
    const listDsJson = (await listDs.json()) as { items: { dataset: { symbol: string } }[] };
    assert.ok(listDsJson.items.some((e) => e.dataset.symbol === 'GBPUSD'));

    const delDs = await fetch(`${baseUrl}/api/market/datasets/GBPUSD`, { method: 'DELETE' });
    assert.equal(delDs.status, 200);

    // 2. Point MEVO_DATA_DIR to a regular file to force write failures and verify HTTP 500 reporting
    const blockingFile = path.join(tmpDir, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'locked', 'utf-8');
    process.env.MEVO_DATA_DIR = blockingFile;

    const failStrat = await fetch(`${baseUrl}/api/strategies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        strategy: {
          id: 'fail-write-ea',
          name: 'Fail Write EA',
          engine: 'pine',
          code: '//@version=5\nstrategy("Fail Write")',
          params: [],
          diagnostics: [],
        },
      }),
    });
    assert.equal(failStrat.status, 500);
    const failStratJson = (await failStrat.json()) as { saved: boolean; error: string };
    assert.equal(failStratJson.saved, false);
    assert.ok(failStratJson.error.length > 0);

    const failBacktest = await fetch(`${baseUrl}/api/backtests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'fail-bt-1',
        config: { symbol: 'EURUSD', strategyId: 'fail-write-ea', engine: 'pine' },
      }),
    });
    assert.equal(failBacktest.status, 500);

    // 3. Verify RBAC + Admin API endpoints via isolated verifyIdTokenOverride instance
    const unauthChecklist = await fetch(`${baseUrl}/api/roadmap/checklist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ id: 'mvp-1', label: 'Test', done: true }] }),
    });
    assert.equal(unauthChecklist.status, 401);

    const { createApp } = await import('../../server');
    const adminApp = await createApp({
      enableVite: false,
      allowStatic: false,
      verifyIdTokenOverride: async (token: string) => {
        if (token === 'admin-token') {
          return { uid: 'admin-1', email: 'blacquebeat@gmail.com', email_verified: true };
        }
        if (token === 'unverified-admin') {
          return { uid: 'admin-2', email: 'blacquebeat@gmail.com', email_verified: false };
        }
        if (token === 'user-token') {
          return { uid: 'user-1', email: 'trader@example.com', email_verified: true };
        }
        throw new Error('Invalid token');
      },
    });
    const adminServer = http.createServer(adminApp);
    await new Promise<void>((resolve) => adminServer.listen(0, '127.0.0.1', () => resolve()));
    const adminAddr = adminServer.address() as AddressInfo;
    const adminUrl = `http://127.0.0.1:${adminAddr.port}`;

    try {
      // Unauthenticated -> 401
      const supUnauth = await fetch(`${adminUrl}/api/supervisor/status`);
      assert.equal(supUnauth.status, 401);

      const archUnauth = await fetch(`${adminUrl}/api/admin/archive/import-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'dukascopy', symbol: 'EURUSD', dateStr: '2025-01-02' }),
      });
      assert.equal(archUnauth.status, 401);

      // Non-admin verified user -> 403
      const userSup = await fetch(`${adminUrl}/api/supervisor/status`, {
        headers: { Authorization: 'Bearer user-token' },
      });
      assert.equal(userSup.status, 403);

      const userRoadmap = await fetch(`${adminUrl}/api/roadmap/checklist`, {
        headers: { Authorization: 'Bearer user-token' },
      });
      assert.equal(userRoadmap.status, 403);

      const userArch = await fetch(`${adminUrl}/api/admin/archive/import-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer user-token',
        },
        body: JSON.stringify({ source: 'dukascopy', symbol: 'EURUSD', dateStr: '2025-01-02' }),
      });
      assert.equal(userArch.status, 403);

      // Unverified admin email -> 403
      const unverifiedAdmin = await fetch(`${adminUrl}/api/supervisor/status`, {
        headers: { Authorization: 'Bearer unverified-admin' },
      });
      assert.equal(unverifiedAdmin.status, 403);

      // Verified admin -> 200 on supervisor status & 400 validation check on malformed import batch
      const okSup = await fetch(`${adminUrl}/api/supervisor/status`, {
        headers: { Authorization: 'Bearer admin-token' },
      });
      assert.equal(okSup.status, 200);

      const badArch = await fetch(`${adminUrl}/api/admin/archive/import-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        },
        body: JSON.stringify({ source: 'invalid_source', symbol: 'EURUSD' }),
      });
      assert.equal(badArch.status, 400);

      // Authenticated admin hitting locked MEVO_DATA_DIR must honestly propagate HTTP 500
      const failChecklist = await fetch(`${adminUrl}/api/roadmap/checklist`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        },
        body: JSON.stringify({ items: [{ id: 'mvp-1', label: 'Test', done: true }] }),
      });
      assert.equal(failChecklist.status, 500);

      // Admin CSV archive validator: blocks unauthenticated & non-admin, validates & chunks for admin
      const csvUnauth = await fetch(`${adminUrl}/api/admin/archive/validate-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'EURUSD', csv: '2025-01-02T00:00:00Z,1.085,1.0852,1.085,2' }),
      });
      assert.equal(csvUnauth.status, 401);

      const csvNonAdmin = await fetch(`${adminUrl}/api/admin/archive/validate-csv`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer user-token',
        },
        body: JSON.stringify({ symbol: 'EURUSD', csv: '2025-01-02T00:00:00Z,1.085,1.0852,1.085,2' }),
      });
      assert.equal(csvNonAdmin.status, 403);

      const csvBadAdmin = await fetch(`${adminUrl}/api/admin/archive/validate-csv`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        },
        body: JSON.stringify({ symbol: 'EURUSD', csv: '2025-01-02T00:00:00Z,1.090,1.085,1.085,2' }),
      });
      assert.equal(csvBadAdmin.status, 422);

      const csvGoodAdmin = await fetch(`${adminUrl}/api/admin/archive/validate-csv`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer admin-token',
        },
        body: JSON.stringify({
          symbol: 'EURUSD',
          csv: [
            '2025-01-02T00:00:00Z,1.0850,1.0852,1.0850,2.0',
            '2025-01-03T00:00:00Z,1.0860,1.0862,1.0860,3.0',
          ].join('\n'),
          quoteProvenance: 'authentic_bid_ask',
        }),
      });
      assert.equal(csvGoodAdmin.status, 200);
      const csvJson = (await csvGoodAdmin.json()) as {
        ticksImported: number;
        quoteProvenance: string;
        chunks: { chunkId: string; quoteProvenance: string }[];
      };
      assert.equal(csvJson.ticksImported, 2);
      assert.equal(csvJson.quoteProvenance, 'authentic_bid_ask');
      assert.deepEqual(
        csvJson.chunks.map((c) => c.chunkId),
        ['2025_01_02_p000', '2025_01_03_p000']
      );
      assert.equal(csvJson.chunks[0].quoteProvenance, 'authentic_bid_ask');
    } finally {
      await new Promise<void>((resolve, reject) =>
        adminServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.MEVO_DATA_DIR;
    } else {
      process.env.MEVO_DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

