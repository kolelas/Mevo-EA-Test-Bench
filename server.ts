import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import OpenAI from 'openai';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { normalizeGeminiPlanResponse, RawGeminiPlanPayload } from './src/engine/geminiDirector';
import {
  parseCsvTicks,
  synthesizeTicksFromBars,
  validateAndNormalizeTicks,
} from './src/engine/marketData';
import { parseMt5HtmlReport } from './src/engine/mt5Bridge';
import { parseSupervisorVerdictInput } from './src/engine/supervisor';
import type {
  BacktestResult,
  Mt5ExecutionResponse,
  Mt5TerminalStatus,
  StrategyParam,
  SupervisorReviewPackage,
} from './src/types/quant';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB strict cap
const DATA_DIR = path.join(__dirname, '.data');
const BACKTESTS_FILE = path.join(DATA_DIR, 'backtests.json');
const SUPERVISOR_LOGS_FILE = path.join(DATA_DIR, 'supervisor_logs.json');
const MT5_SANDBOX_DIR = path.join(__dirname, '.mt5_sandbox');

const ALLOWED_OPENAI_MODELS = ['gpt-4.1', 'gpt-4o', 'o4-mini', 'o3'] as const;
type AllowedOpenAiModel = (typeof ALLOWED_OPENAI_MODELS)[number];

const OPENAI_MODEL_PRICING_PER_1M: Record<
  AllowedOpenAiModel,
  { input: number; output: number }
> = {
  'gpt-4.1': { input: 2.0, output: 8.0 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'o4-mini': { input: 1.1, output: 4.4 },
  o3: { input: 2.0, output: 8.0 },
};

interface SupervisorLogEntry {
  id: string;
  timestamp: string;
  packageId: string;
  model: string;
  verdict: string | null;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  status: 'ok' | 'error';
  error?: string;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readStoredBacktests(): BacktestResult[] {
  try {
    ensureDataDir();
    if (!fs.existsSync(BACKTESTS_FILE)) return [];
    const raw = fs.readFileSync(BACKTESTS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredBacktests(items: BacktestResult[]) {
  try {
    ensureDataDir();
    fs.writeFileSync(BACKTESTS_FILE, JSON.stringify(items.slice(0, 20), null, 2), 'utf-8');
  } catch {
    // Non-fatal persistence error
  }
}

function readSupervisorLogs(): SupervisorLogEntry[] {
  try {
    ensureDataDir();
    if (!fs.existsSync(SUPERVISOR_LOGS_FILE)) return [];
    const raw = fs.readFileSync(SUPERVISOR_LOGS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function appendSupervisorLog(entry: SupervisorLogEntry) {
  try {
    ensureDataDir();
    const existing = readSupervisorLogs();
    const next = [entry, ...existing].slice(0, 50);
    fs.writeFileSync(SUPERVISOR_LOGS_FILE, JSON.stringify(next, null, 2), 'utf-8');
  } catch {
    // Non-fatal logging error
  }
}

function getDailySpentUsd(logs: SupervisorLogEntry[]): number {
  const todayUtc = new Date().toISOString().slice(0, 10);
  return Number(
    logs
      .filter((l) => l.timestamp.slice(0, 10) === todayUtc)
      .reduce((acc, l) => acc + (Number.isFinite(l.estimatedCostUsd) ? l.estimatedCostUsd : 0), 0)
      .toFixed(6)
  );
}

function serverSha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function detectMt5Installation(): Mt5TerminalStatus {
  const platform = process.platform;
  const envPath = (process.env.MT5_TERMINAL_PATH || '').trim();

  if (platform !== 'win32') {
    if (envPath && fs.existsSync(envPath)) {
      return {
        available: false,
        platform,
        terminalPath: envPath,
        metaEditorPath: null,
        terminalVersion: null,
        reason: `MT5 binary path configured (${envPath}), but host OS is ${platform}. Native MT5 terminal64.exe execution requires a Windows 10/11 worker.`,
      };
    }
    return {
      available: false,
      platform,
      terminalPath: null,
      metaEditorPath: null,
      terminalVersion: null,
      reason: `Local MetaTrader 5 terminal64.exe is not available on this ${platform} runtime (MT5_TERMINAL_PATH unset). Use a Windows 10 local host with MT5 installed, import an MT5 HTML report, or explicitly enable Research Approximation mode.`,
    };
  }

  const candidatePaths = [
    envPath,
    'C:\\Program Files\\MetaTrader 5\\terminal64.exe',
    'C:\\Program Files (x86)\\MetaTrader 5\\terminal64.exe',
  ].filter(Boolean);

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      const dir = path.dirname(candidate);
      const editorCandidate = path.join(dir, 'metaeditor64.exe');
      return {
        available: true,
        platform,
        terminalPath: candidate,
        metaEditorPath: fs.existsSync(editorCandidate) ? editorCandidate : null,
        terminalVersion: 'Windows MetaTrader 5 Local Installation',
        reason: `Detected local MetaTrader 5 terminal at ${candidate}.`,
      };
    }
  }

  return {
    available: false,
    platform,
    terminalPath: null,
    metaEditorPath: null,
    terminalVersion: null,
    reason:
      'Windows host detected, but MT5_TERMINAL_PATH was not set and terminal64.exe was not found in standard Program Files directories.',
  };
}

function resolveSandboxedPath(runDir: string, filename: string): string {
  const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const full = path.resolve(runDir, safeName);
  const resolvedRoot = path.resolve(MT5_SANDBOX_DIR);
  if (!full.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Path traversal rejected in MT5 sandbox.');
  }
  return full;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mevo-quant-lab', port: PORT });
  });

  // Real public historical OHLCV + normalized tick sync (direct spot crypto feeds ONLY; never substitutes FX/Metals proxies)
  app.get('/api/market/live-klines', async (req, res) => {
    const rawSymbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
    const interval = String(req.query.interval || '1h');
    const limit = Math.min(500, Math.max(50, Number(req.query.limit) || 300));

    const symbolMap: Record<string, { pair: string; spread: number; pipSize: number }> = {
      BTCUSDT: { pair: 'BTCUSDT', spread: 1.5, pipSize: 0.01 },
      ETHUSDT: { pair: 'ETHUSDT', spread: 0.15, pipSize: 0.01 },
    };

    const mapping = symbolMap[rawSymbol];
    if (!mapping) {
      res.status(400).json({
        live: false,
        error: `No direct public spot feed is configured for ${rawSymbol}. Cross-instrument proxy substitution (such as EURUSDT for EURUSD or PAXGUSDT for XAUUSD) is disabled to preserve historical data integrity. Upload a broker CSV or run via local MetaTrader 5.`,
      });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
      const url = `https://data-api.binance.vision/api/v3/klines?symbol=${mapping.pair}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);

      if (!resp.ok) {
        res.status(502).json({ live: false, error: `Upstream market data status ${resp.status}` });
        return;
      }

      const rawKlines = (await resp.json()) as unknown[][];
      const bars = rawKlines.map((k) => ({
        time: Number(k[0]),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

      const rawTicks = synthesizeTicksFromBars(
        bars,
        rawSymbol,
        `Binance Public (${mapping.pair})`,
        mapping.spread
      );
      const validation = validateAndNormalizeTicks(rawTicks, 90 * 60_000);

      res.json({
        live: true,
        symbol: rawSymbol,
        provider: `Binance Public Spot Bars (${mapping.pair}, OHLC-expanded)`,
        provenanceType: 'downloaded',
        isSynthetic: false,
        isIncomplete: true, // Partial sample slice (limit <= 500 bars)
        barCount: bars.length,
        tickCount: validation.ticks.length,
        ticks: validation.ticks,
        validation: {
          gapsDetected: validation.gapsDetected,
          duplicatesRemoved: validation.duplicatesRemoved,
          missingPeriods: validation.missingPeriods,
          spreadMinPips: Number((validation.spreadMinPrice / mapping.pipSize).toFixed(2)),
          spreadMaxPips: Number((validation.spreadMaxPrice / mapping.pipSize).toFixed(2)),
          avgSpreadPips: Number((validation.spreadAvgPrice / mapping.pipSize).toFixed(2)),
          qualityScore: validation.qualityScore,
        },
      });
    } catch (err) {
      clearTimeout(timer);
      res.status(503).json({
        live: false,
        error: err instanceof Error ? err.message : 'Unable to reach public market data endpoint.',
      });
    }
  });

  app.get('/api/backtests', (_req, res) => {
    const items = readStoredBacktests();
    res.json({ items });
  });

  app.post('/api/backtests', (req, res) => {
    const item = req.body as BacktestResult;
    if (!item || !item.id || !item.config) {
      res.status(400).json({ error: 'Invalid backtest payload' });
      return;
    }
    const existing = readStoredBacktests().filter((b) => b.id !== item.id);
    const updated = [item, ...existing].slice(0, 20);
    writeStoredBacktests(updated);
    res.status(201).json({ saved: true, id: item.id });
  });

  app.delete('/api/backtests', (req, res) => {
    if (req.header('x-confirm-destructive') !== 'true') {
      res.status(400).json({
        error: 'Clearing all backtests requires X-Confirm-Destructive: true header.',
      });
      return;
    }
    writeStoredBacktests([]);
    res.json({ cleared: true });
  });

  app.delete('/api/backtests/:id', (req, res) => {
    const id = req.params.id;
    const updated = readStoredBacktests().filter((b) => b.id !== id);
    writeStoredBacktests(updated);
    res.json({ deleted: true, id });
  });

  app.post('/api/mt5/parse-report', (req, res) => {
    const html = String(req.body?.html || '');
    if (Buffer.byteLength(html, 'utf8') > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'MT5 HTML report exceeds the 5 MB upload limit.' });
      return;
    }
    if (!html.trim()) {
      res.status(400).json({ error: 'Empty MT5 HTML report content' });
      return;
    }
    const parsed = parseMt5HtmlReport(html);
    res.json(parsed);
  });

  app.post('/api/data/parse-csv', (req, res) => {
    const csv = String(req.body?.csv || '');
    if (Buffer.byteLength(csv, 'utf8') > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'CSV tick payload exceeds the 5 MB upload limit.' });
      return;
    }
    const symbol = String(req.body?.symbol || 'CUSTOM').toUpperCase();
    const provider = String(req.body?.provider || 'Uploaded CSV Feed');
    if (!csv.trim()) {
      res.status(400).json({ error: 'Empty CSV tick payload' });
      return;
    }
    const summary = parseCsvTicks(csv, symbol, provider);
    res.json(summary);
  });

  // Real MetaTrader 5 Strategy Tester Adapter
  app.get('/api/mt5/status', (_req, res) => {
    res.json(detectMt5Installation());
  });

  app.post('/api/mt5/execute', async (req, res) => {
    const body = req.body || {};
    const code = String(body.code || '');
    const setFileText = String(body.setFileText || '');
    const strategyName = String(body.strategyName || 'ActiveEA').slice(0, 80);
    const clientEaSha = String(body.eaSha256 || '');
    const clientSetSha = String(body.setSha256 || '');
    const eaSha256 = serverSha256Hex(code);
    const setSha256 = serverSha256Hex(setFileText);

    if ((clientEaSha && clientEaSha !== eaSha256) || (clientSetSha && clientSetSha !== setSha256)) {
      res.status(400).json({
        status: 'failed',
        reason: 'SHA-256 integrity mismatch between client EA/.set payload and server adapter.',
        terminalVersion: null,
        brokerServer: null,
        eaSha256,
        setSha256,
        verifiedParity: false,
        trades: [],
        summary: {},
      } satisfies Mt5ExecutionResponse);
      return;
    }

    if (/#import\s+["'][^"']*\.dll["']/i.test(code)) {
      res.status(400).json({
        status: 'failed',
        reason: 'Security policy blocks MQL5 DLL imports (#import "*.dll") inside the Strategy Tester sandbox.',
        terminalVersion: null,
        brokerServer: null,
        eaSha256,
        setSha256,
        verifiedParity: false,
        trades: [],
        summary: {},
      } satisfies Mt5ExecutionResponse);
      return;
    }

    const mt5Status = detectMt5Installation();
    if (!mt5Status.available || !mt5Status.terminalPath) {
      res.json({
        status: 'not_performed',
        reason: mt5Status.reason,
        terminalVersion: mt5Status.terminalVersion,
        brokerServer: null,
        eaSha256,
        setSha256,
        verifiedParity: true,
        trades: [],
        summary: {},
      } satisfies Mt5ExecutionResponse);
      return;
    }

    // Windows local MT5 execution inside strictly confined .mt5_sandbox/<runId>
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const runDir = path.join(MT5_SANDBOX_DIR, runId);
    try {
      fs.mkdirSync(runDir, { recursive: true });
      const safeStem = strategyName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'MevoEA';
      const mq5Path = resolveSandboxedPath(runDir, `${safeStem}.mq5`);
      const setPath = resolveSandboxedPath(runDir, `${safeStem}.set`);
      const reportPath = resolveSandboxedPath(runDir, `${safeStem}_report.htm`);
      const iniPath = resolveSandboxedPath(runDir, `tester.ini`);

      fs.writeFileSync(mq5Path, code, 'utf8');
      fs.writeFileSync(setPath, setFileText, 'utf8');

      const cfg = body.config || {};
      const symbol = String(cfg.symbol || 'EURUSD').replace(/[^A-Z0-9._-]/gi, '');
      const period = String(cfg.timeframe || 'H1').replace(/[^A-Z0-9]/gi, '');
      const fromDate = String(cfg.dateFrom || '2026-09-01').replace(/-/g, '.');
      const toDate = String(cfg.dateTo || '2026-10-10').replace(/-/g, '.');
      const deposit = Math.max(100, Number(cfg.initialCapital) || 10000);

      const iniContent = [
        '[Tester]',
        `Expert=${mq5Path}`,
        `ExpertParameters=${setPath}`,
        `Symbol=${symbol}`,
        `Period=${period}`,
        'Model=4',
        `FromDate=${fromDate}`,
        `ToDate=${toDate}`,
        `Deposit=${deposit}`,
        'Currency=USD',
        `Report=${reportPath}`,
        'ReplaceReport=1',
        'ShutdownTerminal=1',
        'Visual=0',
      ].join('\r\n');
      fs.writeFileSync(iniPath, iniContent, 'utf8');

      if (mt5Status.metaEditorPath && fs.existsSync(mt5Status.metaEditorPath)) {
        await execFileAsync(mt5Status.metaEditorPath, [`/compile:${mq5Path}`, '/log'], {
          timeout: 30_000,
        });
      }

      await execFileAsync(mt5Status.terminalPath, [`/config:${iniPath}`], {
        timeout: 60_000,
      });

      if (!fs.existsSync(reportPath)) {
        res.json({
          status: 'not_performed',
          reason:
            'MT5 terminal exited without generating a Strategy Tester HTML report. Verify Expert path, historical symbol availability, and logged-in demo/offline terminal profile.',
          terminalVersion: mt5Status.terminalVersion,
          brokerServer: null,
          eaSha256,
          setSha256,
          verifiedParity: true,
          trades: [],
          summary: {},
        } satisfies Mt5ExecutionResponse);
        return;
      }

      const reportHtml = fs.readFileSync(reportPath, 'utf8');
      const parsed = parseMt5HtmlReport(reportHtml);
      res.json({
        status: 'executed',
        reason: 'Executed natively via local Windows MetaTrader 5 terminal64.exe.',
        terminalVersion: mt5Status.terminalVersion,
        brokerServer: parsed.summary?.['Company'] || parsed.summary?.['Broker'] || null,
        eaSha256,
        setSha256,
        verifiedParity: true,
        trades: parsed.trades || [],
        summary: parsed.summary || {},
      } satisfies Mt5ExecutionResponse);
    } catch (err) {
      res.status(500).json({
        status: 'failed',
        reason: err instanceof Error ? err.message : 'MT5 subprocess execution failed.',
        terminalVersion: mt5Status.terminalVersion,
        brokerServer: null,
        eaSha256,
        setSha256,
        verifiedParity: false,
        trades: [],
        summary: {},
      } satisfies Mt5ExecutionResponse);
    }
  });

  // Independent AI Supervisor (MODE B — OpenAI API server adapter; NEVER silently falls back to Gemini)
  app.get('/api/supervisor/status', (_req, res) => {
    const apiKey = (process.env.OPENAI_API_KEY || '').trim();
    const configured = Boolean(apiKey && apiKey !== 'MY_OPENAI_API_KEY');
    const rawDefaultModel = (process.env.OPENAI_SUPERVISOR_MODEL || 'gpt-4.1').trim();
    const defaultModel = (ALLOWED_OPENAI_MODELS as readonly string[]).includes(rawDefaultModel)
      ? rawDefaultModel
      : 'gpt-4.1';
    const dailyUsdCap = Math.max(0.1, Number(process.env.OPENAI_DAILY_USD_CAP) || 2.0);
    const logs = readSupervisorLogs();

    res.json({
      configured,
      defaultModel,
      allowedModels: [...ALLOWED_OPENAI_MODELS],
      dailyUsdCap,
      spentUsdToday: getDailySpentUsd(logs),
      recentLogCount: logs.length,
    });
  });

  app.get('/api/supervisor/logs', (_req, res) => {
    res.json({ items: readSupervisorLogs() });
  });

  app.post('/api/supervisor/review', async (req, res) => {
    const apiKey = (process.env.OPENAI_API_KEY || '').trim();
    if (!apiKey || apiKey === 'MY_OPENAI_API_KEY') {
      res.status(503).json({
        error:
          'OPENAI_API_KEY is not configured on the server. Automated OpenAI supervision is unavailable (silent fallback to Gemini is prohibited). Use Mode A (ChatGPT Free Manual Review Package) or configure OPENAI_API_KEY in server secrets.',
      });
      return;
    }

    const body = req.body || {};
    const requestedModel = String(
      body.model || process.env.OPENAI_SUPERVISOR_MODEL || 'gpt-4.1'
    ).trim();
    if (!(ALLOWED_OPENAI_MODELS as readonly string[]).includes(requestedModel)) {
      res.status(400).json({
        error: `Unsupported supervisor model "${requestedModel}". Allowed models: ${ALLOWED_OPENAI_MODELS.join(', ')}.`,
      });
      return;
    }
    const model = requestedModel as AllowedOpenAiModel;
    const maxTokens = Math.min(4000, Math.max(400, Number(body.maxTokens) || 1800));
    const dailyUsdCap = Math.max(0.1, Number(process.env.OPENAI_DAILY_USD_CAP) || 2.0);
    const logs = readSupervisorLogs();
    const spentUsdToday = getDailySpentUsd(logs);

    if (spentUsdToday >= dailyUsdCap) {
      res.status(429).json({
        error: `Daily OpenAI Supervisor spend cap ($${dailyUsdCap.toFixed(2)}) reached ($${spentUsdToday.toFixed(4)} spent today). Use Mode A (ChatGPT Free) or raise OPENAI_DAILY_USD_CAP.`,
      });
      return;
    }

    const pkg = body.reviewPackage as SupervisorReviewPackage | undefined;
    if (!pkg || !pkg.packageId || !pkg.taskAndAcceptanceCriteria) {
      res.status(400).json({ error: 'Valid reviewPackage payload is required.' });
      return;
    }

    const systemPrompt = [
      'You are ChatGPT, the independent read-only technical, quantitative, and software-quality supervisor for MEVO QUANT LAB.',
      'Primary Builder: Gemini. Do not rewrite code directly. Critique rigorously for statistical integrity, look-ahead leakage, execution/spread/swap/margin accuracy, MT5/Pine honesty, security, and test sufficiency.',
      'Return ONLY a strict JSON object with keys: packageId, verdict ("APPROVE" | "REQUEST_CHANGES" | "BLOCKED" | "INSUFFICIENT_EVIDENCE"), summary, and findings (array of { id, severity ("CRITICAL"|"HIGH"|"MEDIUM"|"LOW"), file, lines, description, whyItMatters, reproductionSteps, recommendedCorrection, requiredVerificationTest, resolved }).',
      'Any unresolved CRITICAL or HIGH finding MUST NOT yield APPROVE.',
    ].join('\n');

    const userPrompt = JSON.stringify(
      {
        packageId: pkg.packageId,
        phase: pkg.phase,
        taskAndAcceptanceCriteria: pkg.taskAndAcceptanceCriteria.slice(0, 6000),
        changedFiles: (pkg.changedFiles || []).slice(0, 40),
        relevantFiles: (pkg.relevantFiles || [])
          .slice(0, 8)
          .map((f) => ({ path: f.path, excerpt: String(f.excerpt || '').slice(0, 4500) })),
        codeDiffs: String(pkg.codeDiffs || '').slice(0, 6000),
        testCommandsAndOutput: String(pkg.testCommandsAndOutput || '').slice(0, 4000),
        quantitativeFormulas: pkg.quantitativeFormulas || [],
        knownLimitationsAndDefects: pkg.knownLimitationsAndDefects || [],
        questionsForSupervisor: pkg.questionsForSupervisor || [],
      },
      null,
      2
    );

    const openai = new OpenAI({
      apiKey,
      timeout: 35_000,
      maxRetries: 1,
    });

    const startedMs = Date.now();
    try {
      const isReasoningModel = model === 'o3' || model === 'o4-mini';
      const completion = await openai.chat.completions.create({
        model,
        max_completion_tokens: maxTokens,
        ...(isReasoningModel ? {} : { temperature: 0.1 }),
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      });

      const latencyMs = Date.now() - startedMs;
      const content = completion.choices[0]?.message?.content || '{}';
      const promptTokens = completion.usage?.prompt_tokens ?? 0;
      const completionTokens = completion.usage?.completion_tokens ?? 0;
      const totalTokens = completion.usage?.total_tokens ?? promptTokens + completionTokens;
      const pricing = OPENAI_MODEL_PRICING_PER_1M[model];
      const estimatedCostUsd = Number(
        (
          (promptTokens / 1_000_000) * pricing.input +
          (completionTokens / 1_000_000) * pricing.output
        ).toFixed(6)
      );

      const verdict = parseSupervisorVerdictInput(content, {
        fallbackPackageId: pkg.packageId,
        mode: 'openai_api',
        model,
        tokenUsage: { promptTokens, completionTokens, totalTokens },
        estimatedCostUsd,
      });

      appendSupervisorLog({
        id: `sup_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        packageId: pkg.packageId,
        model,
        verdict: verdict.verdict,
        promptTokens,
        completionTokens,
        estimatedCostUsd,
        latencyMs,
        status: 'ok',
      });

      res.json(verdict);
    } catch (err) {
      const latencyMs = Date.now() - startedMs;
      const message = err instanceof Error ? err.message : 'OpenAI supervisor call failed.';
      appendSupervisorLog({
        id: `sup_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        packageId: pkg.packageId,
        model,
        verdict: null,
        promptTokens: 0,
        completionTokens: 0,
        estimatedCostUsd: 0,
        latencyMs,
        status: 'error',
        error: message.slice(0, 240),
      });
      res.status(502).json({
        error: `OpenAI Supervisor failed (${message}). No silent fallback to Gemini was performed.`,
      });
    }
  });

  // Best free-tier Gemini AI model (gemini-4-hydrogen) taking control of EA parameter combinations
  app.post('/api/gemini/generate-combinations', async (req, res) => {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error:
          'GEMINI_API_KEY is not configured. Please add your Gemini API key in Settings > Secrets to enable AI Combination Control.',
      });
      return;
    }

    const body = req.body || {};
    const strategyName = String(body.strategyName || 'Active EA').slice(0, 120);
    const engine = body.engine === 'mt5' ? 'mt5' : 'pine';
    const symbol = String(body.symbol || 'EURUSD').slice(0, 24);
    const timeframe = String(body.timeframe || 'H1').slice(0, 10);
    const dateFrom = String(body.dateFrom || '').slice(0, 20);
    const dateTo = String(body.dateTo || '').slice(0, 20);
    const criterion = String(body.criterion || 'profit_to_drawdown_max').slice(0, 40);
    const budget = Math.min(25000, Math.max(20, Number(body.budget) || 2000));
    const codeExcerpt = String(body.codeExcerpt || '').slice(0, 3500);
    const rawParams = Array.isArray(body.params) ? (body.params as StrategyParam[]) : [];
    const topRunsFeedback = Array.isArray(body.topRunsFeedback) ? body.topRunsFeedback.slice(0, 8) : [];

    if (rawParams.length === 0) {
      res.status(400).json({ error: 'Active strategy declares zero parameters to optimize.' });
      return;
    }

    const sanitizedParams: StrategyParam[] = rawParams
      .filter((p) => p && typeof p.key === 'string' && p.key.length > 0)
      .slice(0, 140)
      .map((p) => ({
        key: String(p.key).slice(0, 64),
        label: String(p.label || p.key).slice(0, 96),
        type:
          p.type === 'int' || p.type === 'float' || p.type === 'bool' || p.type === 'string'
            ? p.type
            : 'float',
        defaultValue: p.defaultValue,
        value: p.value ?? p.defaultValue,
        min: typeof p.min === 'number' && Number.isFinite(p.min) ? p.min : undefined,
        max: typeof p.max === 'number' && Number.isFinite(p.max) ? p.max : undefined,
        step: typeof p.step === 'number' && Number.isFinite(p.step) ? p.step : undefined,
      }));

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 35_000,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const tunableParams = sanitizedParams.filter((p) => p.type !== 'string');
    const paramSummaryLines = tunableParams
      .slice(0, 100)
      .map(
        (p) =>
          `- ${p.key} (${p.type}, default=${String(p.defaultValue)}${
            p.min !== undefined ? `, min=${p.min}` : ''
          }${p.max !== undefined ? `, max=${p.max}` : ''}): ${p.label}`
      )
      .join('\n');

    const feedbackBlock =
      topRunsFeedback.length > 0
        ? `\nPrior Top Sweep Results to Refine Around:\n${JSON.stringify(topRunsFeedback, null, 2)}`
        : '';

    const prompt = [
      `You are the Quantitative Parameter Optimization Director for an institutional strategy tester.`,
      `Take control of generating parameter bounds and high-conviction test combinations strictly using ONLY the declared inputs of this single Expert Advisor / script.`,
      ``,
      `Active EA: ${strategyName} (${engine.toUpperCase()})`,
      `Market & Window: ${symbol} ${timeframe} from ${dateFrom} to ${dateTo}`,
      `Optimization Target Criterion: ${criterion} (Total Sweep Budget: ${budget} passes)`,
      ``,
      `Declared Tunable EA Inputs (${tunableParams.length} of ${sanitizedParams.length}):`,
      paramSummaryLines,
      codeExcerpt ? `\nEA Source Code Excerpt:\n${codeExcerpt.slice(0, 1800)}` : '',
      feedbackBlock,
      ``,
      `Instructions:`,
      `1. Diagnose the EA's logic concisely and identify which inputs most affect Profit-to-Drawdown ratio on ${symbol} ${timeframe}.`,
      `2. Return axisDirectives for the 4 to 12 highest-impact tunable inputs with calibrated start, end, step bounds (set enabled=false for cosmetic/logging inputs). Never invent parameter keys outside the declared list.`,
      `3. Return 10 to 16 diverse, high-conviction priorityCombinations (each specifying values for the 3 to 8 primary tuned keys; remaining keys inherit defaults automatically) covering conservative, balanced, and aggressive regimes.`,
    ]
      .filter(Boolean)
      .join('\n');

    const modelName = 'gemini-4-hydrogen';

    const invokeModel = () =>
      ai.models.generateContent({
        model: modelName,
        contents: prompt,
        config: {
          systemInstruction:
            'You are a disciplined quantitative trading researcher. Output concise, valid structured JSON strictly matching the schema. Keep strategyDiagnosis and rationale to 1-2 sentences each. Never invent parameter keys outside the provided EA input list.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              strategyDiagnosis: {
                type: Type.STRING,
                description: 'Concise 1-2 sentence diagnosis of the EA strategy and market fit.',
              },
              rationale: {
                type: Type.STRING,
                description: 'Concise explanation of why these parameter bounds and combinations were selected.',
              },
              axisDirectives: {
                type: Type.ARRAY,
                description: 'Optimization range directives for declared EA input keys.',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    key: { type: Type.STRING },
                    enabled: { type: Type.BOOLEAN },
                    start: { type: Type.NUMBER },
                    end: { type: Type.NUMBER },
                    step: { type: Type.NUMBER },
                    includeFalse: { type: Type.BOOLEAN },
                    includeTrue: { type: Type.BOOLEAN },
                  },
                  required: ['key', 'enabled'],
                },
              },
              priorityCombinations: {
                type: Type.ARRAY,
                description: 'High-conviction candidate parameter sets to execute first.',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    values: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          key: { type: Type.STRING },
                          numberValue: { type: Type.NUMBER },
                          boolValue: { type: Type.BOOLEAN },
                          stringValue: { type: Type.STRING },
                        },
                        required: ['key'],
                      },
                    },
                  },
                  required: ['label', 'values'],
                },
              },
            },
            required: ['strategyDiagnosis', 'rationale', 'axisDirectives', 'priorityCombinations'],
          },
        },
      });

    try {
      let response;
      try {
        response = await invokeModel();
      } catch (firstErr: unknown) {
        const firstMsg = firstErr instanceof Error ? firstErr.message.toLowerCase() : '';
        const isAuthOrClient =
          firstMsg.includes('400') ||
          firstMsg.includes('403') ||
          firstMsg.includes('api_key_invalid') ||
          firstMsg.includes('permission_denied') ||
          firstMsg.includes('429') ||
          firstMsg.includes('resource_exhausted');
        if (isAuthOrClient) throw firstErr;
        await new Promise((r) => setTimeout(r, 600));
        response = await invokeModel();
      }

      const rawText = (response.text ?? '{}').trim();
      let parsed: RawGeminiPlanPayload = {};
      try {
        parsed = JSON.parse(rawText) as RawGeminiPlanPayload;
      } catch {
        res.status(502).json({
          error: 'Gemini returned non-JSON output while planning parameter combinations.',
        });
        return;
      }

      const plan = normalizeGeminiPlanResponse({ params: sanitizedParams }, parsed, modelName);
      res.json(plan);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('api_key_invalid') || lower.includes('400')) {
        res.status(400).json({
          error: `Gemini API key check needed (${msg}). Please verify GEMINI_API_KEY in Settings > Secrets.`,
        });
        return;
      }
      if (lower.includes('429') || lower.includes('resource_exhausted')) {
        res.status(429).json({
          error:
            'Gemini free-tier quota limit reached (429). Wait a few moments and retry, or check your key tier in Settings > Secrets.',
        });
        return;
      }
      res.status(502).json({
        error: `Gemini AI request failed: ${msg}`,
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MEVO QUANT LAB server listening on http://localhost:${PORT}`);
  });
}

startServer();
