import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { normalizeGeminiPlanResponse, RawGeminiPlanPayload } from './src/engine/geminiDirector';
import { parseCsvTicks, synthesizeTicksFromBars } from './src/engine/marketData';
import { parseMt5HtmlReport } from './src/engine/mt5Bridge';
import type { BacktestResult, StrategyParam } from './src/types/quant';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const DATA_DIR = path.join(__dirname, '.data');
const BACKTESTS_FILE = path.join(DATA_DIR, 'backtests.json');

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
    // Retain up to 20 recent backtest runs on disk
    fs.writeFileSync(BACKTESTS_FILE, JSON.stringify(items.slice(0, 20), null, 2), 'utf-8');
  } catch {
    // Non-fatal persistence error
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'mevo-quant-lab', port: PORT });
  });

  // Real public historical OHLCV + normalized tick sync (Binance data-api)
  app.get('/api/market/live-klines', async (req, res) => {
    const rawSymbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
    const interval = String(req.query.interval || '1h');
    const limit = Math.min(500, Math.max(50, Number(req.query.limit) || 300));

    const symbolMap: Record<string, { pair: string; spread: number }> = {
      BTCUSDT: { pair: 'BTCUSDT', spread: 1.5 },
      EURUSD: { pair: 'EURUSDT', spread: 0.00005 },
      XAUUSD: { pair: 'PAXGUSDT', spread: 0.25 },
      ETHUSDT: { pair: 'ETHUSDT', spread: 0.15 },
    };

    const mapping = symbolMap[rawSymbol];
    if (!mapping) {
      res.status(400).json({
        live: false,
        error: `Symbol ${rawSymbol} is served from the local institutional tick archive (no public spot feed mapping).`,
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

      const ticks = synthesizeTicksFromBars(
        bars,
        rawSymbol,
        `Binance Public (${mapping.pair})`,
        mapping.spread
      );

      res.json({
        live: true,
        symbol: rawSymbol,
        provider: `Binance Public Market Data (${mapping.pair})`,
        barCount: bars.length,
        tickCount: ticks.length,
        ticks,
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

  app.delete('/api/backtests', (_req, res) => {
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
    if (!html.trim()) {
      res.status(400).json({ error: 'Empty MT5 HTML report content' });
      return;
    }
    const parsed = parseMt5HtmlReport(html);
    res.json(parsed);
  });

  app.post('/api/data/parse-csv', (req, res) => {
    const csv = String(req.body?.csv || '');
    const symbol = String(req.body?.symbol || 'CUSTOM').toUpperCase();
    const provider = String(req.body?.provider || 'Uploaded CSV Feed');
    if (!csv.trim()) {
      res.status(400).json({ error: 'Empty CSV tick payload' });
      return;
    }
    const summary = parseCsvTicks(csv, symbol, provider);
    res.json(summary);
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
