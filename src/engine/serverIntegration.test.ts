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
  assert.match(summary.fingerprint, /^[0-9a-f]{16}$/);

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
