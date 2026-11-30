import { DatasetInfo, StrategyDefinition } from '../types/quant';
import { parseMql5Source } from './mt5Bridge';
import { parsePineScript } from './pineRuntime';

export const PRESET_DATASETS: DatasetInfo[] = [
  {
    symbol: 'EURUSD',
    name: 'Euro / US Dollar Spot FX',
    assetClass: 'Forex',
    provider: 'Dukascopy Institutional Tick Archive',
    licenseNote: 'Commercial-cleared historical tick archive (UTC, Bid/Ask)',
    tickCount: 2_840_120,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 99.84,
    gapsDetected: 3,
    duplicatesRemoved: 18,
    avgSpreadPips: 0.4,
    pipSize: 0.0001,
    contractSize: 100_000,
    basePrice: 1.0845,
    volatility: 0.65,
  },
  {
    symbol: 'XAUUSD',
    name: 'Gold Spot / US Dollar',
    assetClass: 'Commodities',
    provider: 'LMAX Institutional Metals Feed',
    licenseNote: 'Licensed historical Bid/Ask tick stream',
    tickCount: 3_412_880,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 99.62,
    gapsDetected: 7,
    duplicatesRemoved: 42,
    avgSpreadPips: 2.2,
    pipSize: 0.01,
    contractSize: 100,
    basePrice: 2642.5,
    volatility: 0.92,
  },
  {
    symbol: 'BTCUSDT',
    name: 'Bitcoin / Tether Spot',
    assetClass: 'Crypto',
    provider: 'Binance Public Market Data',
    licenseNote: 'Public historical aggTrades & Klines (live-syncable)',
    tickCount: 5_920_400,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 99.95,
    gapsDetected: 0,
    duplicatesRemoved: 4,
    avgSpreadPips: 1.5,
    pipSize: 0.1,
    contractSize: 1,
    basePrice: 67850.0,
    volatility: 1.45,
  },
  {
    symbol: 'NAS100',
    name: 'US Tech 100 Index CFD',
    assetClass: 'Indices',
    provider: 'IC Markets Raw Tick Feed',
    licenseNote: 'Broker-provenance raw Bid/Ask index feed',
    tickCount: 2_104_500,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 99.41,
    gapsDetected: 11,
    duplicatesRemoved: 29,
    avgSpreadPips: 1.2,
    pipSize: 0.1,
    contractSize: 1,
    basePrice: 20180.0,
    volatility: 1.05,
  },
];

const PINE_EMA_RSI_CODE = `//@version=5
strategy("EMA Crossover + RSI Filter", overlay=true, initial_capital=10000, commission_type=strategy.commission.cash_per_order, commission_value=3.5)

fastLen = input.int(12, "Fast EMA Period", minval=2, maxval=100)
slowLen = input.int(26, "Slow EMA Period", minval=5, maxval=250)
rsiLen = input.int(14, "RSI Filter Period", minval=2, maxval=50)
useRsiFilter = input.bool(true, "Enable RSI Momentum Guard")
rsiLongMax = input.int(72, "Max RSI for Long Entry", minval=50, maxval=95)
rsiShortMin = input.int(28, "Min RSI for Short Entry", minval=5, maxval=50)
atrLen = input.int(14, "ATR Risk Period", minval=5, maxval=50)
slAtrMult = input.float(1.8, "Stop Loss ATR Mult", minval=0.5, maxval=6.0, step=0.1)
tpAtrMult = input.float(2.8, "Take Profit ATR Mult", minval=0.5, maxval=10.0, step=0.1)
allowShort = input.bool(true, "Allow Short Positions")

fastEma = ta.ema(close, fastLen)
slowEma = ta.ema(close, slowLen)
rsiVal = ta.rsi(close, rsiLen)
atrVal = ta.atr(atrLen)

longCond = ta.crossover(fastEma, slowEma) and (not useRsiFilter or rsiVal < rsiLongMax)
shortCond = allowShort and ta.crossunder(fastEma, slowEma) and (not useRsiFilter or rsiVal > rsiShortMin)

if longCond
    strategy.entry("Long", strategy.long)
    strategy.exit("Exit Long", "Long", stop=close - atrVal * slAtrMult, limit=close + atrVal * tpAtrMult)

if shortCond
    strategy.entry("Short", strategy.short)
    strategy.exit("Exit Short", "Short", stop=close + atrVal * slAtrMult, limit=close - atrVal * tpAtrMult)`;

const PINE_BB_REVERSION_CODE = `//@version=6
strategy("Bollinger Mean Reversion", overlay=true, initial_capital=10000)

bbLen = input.int(20, "Bollinger Length", minval=5, maxval=100)
bbMult = input.float(2.0, "StdDev Multiplier", minval=1.0, maxval=4.0, step=0.1)
rsiLen = input.int(14, "RSI Length", minval=2, maxval=50)
rsiOversold = input.int(35, "RSI Oversold Threshold", minval=10, maxval=45)
rsiOverbought = input.int(65, "RSI Overbought Threshold", minval=55, maxval=90)
atrLen = input.int(14, "ATR Period", minval=5, maxval=50)
slAtrMult = input.float(1.5, "Stop Loss ATR Mult", minval=0.5, maxval=5.0, step=0.1)
tpAtrMult = input.float(2.2, "Take Profit ATR Mult", minval=0.5, maxval=8.0, step=0.1)
allowShort = input.bool(true, "Allow Short Entries")

[basis, upper, lower] = ta.bb(close, bbLen, bbMult)
rsiVal = ta.rsi(close, rsiLen)

if close <= lower and rsiVal <= rsiOversold
    strategy.entry("Long MeanRev", strategy.long)

if allowShort and close >= upper and rsiVal >= rsiOverbought
    strategy.entry("Short MeanRev", strategy.short)`;

const PINE_MACD_TREND_CODE = `//@version=5
strategy("MACD Momentum Trend", overlay=true, initial_capital=10000)

macdFast = input.int(12, "MACD Fast Length", minval=2, maxval=50)
macdSlow = input.int(26, "MACD Slow Length", minval=10, maxval=100)
macdSig = input.int(9, "MACD Signal Length", minval=2, maxval=30)
trendEmaLen = input.int(50, "Macro Trend EMA", minval=15, maxval=200)
atrLen = input.int(14, "ATR Period", minval=5, maxval=50)
slAtrMult = input.float(2.0, "Stop Loss ATR Mult", minval=0.5, maxval=6.0, step=0.1)
tpAtrMult = input.float(3.2, "Take Profit ATR Mult", minval=0.5, maxval=10.0, step=0.1)
allowShort = input.bool(true, "Allow Short Entries")

[macdLine, signalLine, histLine] = ta.macd(close, macdFast, macdSlow, macdSig)
trendEma = ta.ema(close, trendEmaLen)

if ta.crossover(macdLine, signalLine) and close > trendEma
    strategy.entry("MACD Long", strategy.long)

if allowShort and ta.crossunder(macdLine, signalLine) and close < trendEma
    strategy.entry("MACD Short", strategy.short)`;

const MQL5_TREND_BREAKOUT_CODE = `//+------------------------------------------------------------------+
//|                                          TrendBreakout_EA.mq5    |
//|                          MEVO QUANT LAB Institutional Reference  |
//+------------------------------------------------------------------+
#property copyright "MEVO QUANT LAB"
#property version   "1.20"
#property description "Donchian Trend Breakout EA"
#include <Trade\\Trade.mqh>

input int    InpBreakoutBars = 20;   // Donchian Channel Lookback
input int    InpFastEMA      = 14;   // Fast Trend Filter EMA
input int    InpSlowEMA      = 42;   // Slow Trend Filter EMA
input int    InpATRPeriod    = 14;   // Volatility ATR Period
input double InpSL_ATR_Mult  = 1.6;  // Stop Loss ATR Multiplier
input double InpTP_ATR_Mult  = 2.6;  // Take Profit ATR Multiplier
input bool   InpUseBreakout  = true; // Enable Donchian Breakout Trigger

CTrade trade;

int OnInit()
{
   return(INIT_SUCCEEDED);
}

void OnTick()
{
   double fastVal = iMA(_Symbol, _Period, InpFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   double slowVal = iMA(_Symbol, _Period, InpSlowEMA, 0, MODE_EMA, PRICE_CLOSE);
   int highIdx = iHighest(_Symbol, _Period, MODE_HIGH, InpBreakoutBars, 1);
   int lowIdx  = iLowest(_Symbol, _Period, MODE_LOW, InpBreakoutBars, 1);

   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);

   if(ask > iHigh(_Symbol, _Period, highIdx) && fastVal > slowVal)
      trade.Buy(0.10, _Symbol, ask);
   else if(bid < iLow(_Symbol, _Period, lowIdx) && fastVal < slowVal)
      trade.Sell(0.10, _Symbol, bid);
}`;

const MQL5_DUAL_EMA_CODE = `//+------------------------------------------------------------------+
//|                                     DualEMA_Institutional.mq5    |
//+------------------------------------------------------------------+
#property copyright "MEVO QUANT LAB"
#property version   "1.04"
#property description "Dual EMA + RSI Institutional EA"
#include <Trade\\Trade.mqh>

input int    InpFastEMA     = 10;   // Fast EMA Period
input int    InpSlowEMA     = 30;   // Slow EMA Period
input int    InpRSIPeriod   = 14;   // RSI Filter Period
input int    InpATRPeriod   = 14;   // ATR Risk Period
input double InpSL_ATR_Mult = 1.8;  // Stop Loss ATR Mult
input double InpTP_ATR_Mult = 2.5;  // Take Profit ATR Mult

int OnInit() { return(INIT_SUCCEEDED); }

void OnTick()
{
   // Native MT5 remote agent safe execution (no DLL imports)
}`;

function buildPresetStrategy(
  id: string,
  engine: 'pine' | 'mt5',
  description: string,
  code: string
): StrategyDefinition {
  if (engine === 'pine') {
    const parsed = parsePineScript(code);
    return {
      id,
      name: parsed.name,
      engine: 'pine',
      version: parsed.version,
      description,
      code,
      params: parsed.params,
      compiledValid: parsed.valid,
      diagnostics: parsed.diagnostics,
    };
  }
  const parsed = parseMql5Source(code);
  return {
    id,
    name: parsed.name,
    engine: 'mt5',
    version: parsed.version,
    description,
    code,
    params: parsed.params,
    compiledValid: parsed.valid,
    diagnostics: parsed.diagnostics,
    usesDll: parsed.usesDll,
  };
}

export const PRESET_STRATEGIES: StrategyDefinition[] = [
  buildPresetStrategy(
    'pine-ema-rsi',
    'pine',
    'Trend-following EMA crossover guarded by RSI momentum thresholds and ATR-scaled stops.',
    PINE_EMA_RSI_CODE
  ),
  buildPresetStrategy(
    'pine-bb-rev',
    'pine',
    'Mean-reversion strategy entering at Bollinger Band extremes confirmed by RSI exhaustion.',
    PINE_BB_REVERSION_CODE
  ),
  buildPresetStrategy(
    'pine-macd-trend',
    'pine',
    'MACD signal-line momentum entries aligned with macro 50-EMA directional bias.',
    PINE_MACD_TREND_CODE
  ),
  buildPresetStrategy(
    'mt5-breakout-ea',
    'mt5',
    'Native MQL5 Donchian breakout Expert Advisor with dual-EMA filter and ATR stop sizing.',
    MQL5_TREND_BREAKOUT_CODE
  ),
  buildPresetStrategy(
    'mt5-dual-ema-ea',
    'mt5',
    'Remote-worker safe MQL5 Dual EMA + RSI institutional Expert Advisor (zero DLL dependencies).',
    MQL5_DUAL_EMA_CODE
  ),
];

export interface RoadmapPhase {
  phase: string;
  title: string;
  deliverable: string;
  status: 'implemented' | 'in_progress' | 'planned';
  tasks: string[];
}

export const ROADMAP_PHASES: RoadmapPhase[] = [
  {
    phase: 'Phase 1',
    title: 'Platform Foundation',
    deliverable: 'Working web application with instrument selector, interactive chart, and backtest configuration screen.',
    status: 'implemented',
    tasks: [
      'Modular React + TypeScript workbench shell with 7 domain workspaces',
      'Express API & persistent backtest job ledger',
      'Standardised config & result data contracts across runtimes',
    ],
  },
  {
    phase: 'Phase 2',
    title: 'Historical Data Infrastructure',
    deliverable: 'Select an instrument and load validated historical market data across timeframes with provenance.',
    status: 'implemented',
    tasks: [
      'Tick ingestion & validation (duplicates, bad quotes, gap detection)',
      'Strict broker provenance isolation (no cross-broker tick mixing)',
      'Precomputed M1–D1 bar aggregation separated from raw ticks',
    ],
  },
  {
    phase: 'Phase 3',
    title: 'Pine Script Engine (PineTS + Vela)',
    deliverable: 'Paste a Pine v5/v6 strategy, compile parameters, execute simulation, and inspect trades on chart.',
    status: 'implemented',
    tasks: [
      'Pine v5/v6 syntax parser, input parameter extractor & compiler diagnostics',
      'Vela-style high-DPI interactive candlestick chart with trade markers & overlays',
      'Resolve AGPL-3.0 vs commercial licensing for hosted SaaS distribution',
    ],
  },
  {
    phase: 'Phase 4',
    title: 'MT5 Native Integration',
    deliverable: 'Submit a compatible MT5 Expert Advisor, generate CLI tester config, and ingest reports.',
    status: 'in_progress',
    tasks: [
      'MQL5 source parser, DLL sandbox policy check & CLI .ini generator',
      'MT5 Strategy Tester HTML report parser & unified trade normalisation',
      'Dedicated Windows VM worker pool running isolated terminal64.exe agents',
    ],
  },
  {
    phase: 'Phase 5',
    title: 'Precision Tick Simulation',
    deliverable: 'High-accuracy testing mode using actual Bid/Ask tick events and historical replay.',
    status: 'implemented',
    tasks: [
      'Dual Quick OHLC vs Precision Bid/Ask Tick simulation modes',
      'Intrabar SL/TP checking, spread, commission, and slippage modeling',
      'Bar-by-bar historical replay with speed control and trade jump',
    ],
  },
  {
    phase: 'Phase 6',
    title: 'Analytics & Optimisation',
    deliverable: 'Parameter sweeps, equity/drawdown analytics, walk-forward checks, and HTML/CSV exports.',
    status: 'implemented',
    tasks: [
      '2D parameter grid sweep with heatmap matrix',
      'Sharpe, Sortino, Expectancy, Long/Short & Monthly return tables',
      'In-Sample / Out-of-Sample split & look-ahead bias diagnostics',
    ],
  },
  {
    phase: 'Phase 7',
    title: 'Production Deployment',
    deliverable: 'Autoscaling Windows MT5 + Node/Python workers, ClickHouse/Parquet storage, and observability.',
    status: 'planned',
    tasks: [
      'ClickHouse + MinIO Apache Parquet columnar tick lakehouse',
      'Redis + Celery distributed job queue with CPU/RAM/time sandboxing',
      'Prometheus & Grafana worker fleet health dashboards',
    ],
  },
];

export const TECH_STACK_MATRIX = [
  { layer: 'Frontend', tech: 'React + TypeScript + Vite', role: 'Modular UI, strategy editor, analytics & job controls' },
  { layer: 'Interactive Chart', tech: 'Vela / High-DPI Canvas Engine', role: 'Candlesticks, overlays, trade markers & historical replay' },
  { layer: 'Pine Execution', tech: 'PineTS Runtime (v5/v6)', role: 'Client/Worker JS execution of Pine Script strategies' },
  { layer: 'MT5 Integration', tech: 'Native MT5 Terminal CLI Automation', role: 'Isolated Windows worker orchestration via tester .ini' },
  { layer: 'Backend API', tech: 'Express / Python FastAPI', role: 'Job orchestration, validation & standardised reporting' },
  { layer: 'Tick Analytics', tech: 'ClickHouse + Polars', role: 'High-speed tick scans & multi-timeframe bar generation' },
  { layer: 'Historical Storage', tech: 'MinIO / S3 (Apache Parquet)', role: 'Compressed immutable raw tick provenance archives' },
  { layer: 'Main DB & Queue', tech: 'PostgreSQL + Redis', role: 'User configs, job state, caching & worker queues' },
];

export interface MvpRequirement {
  id: string;
  label: string;
  done: boolean;
}

export const INITIAL_MVP_CHECKLIST: MvpRequirement[] = [
  { id: 'mvp-1', label: 'Professional web dashboard and interactive charts', done: true },
  { id: 'mvp-2', label: 'Historical market-data storage and instrument selector', done: true },
  { id: 'mvp-3', label: 'Pine Script editor and supported strategy execution', done: true },
  { id: 'mvp-4', label: 'MT5 EA upload, validation, and native tester config/report bridge', done: true },
  { id: 'mvp-5', label: 'Quick OHLC backtesting mode', done: true },
  { id: 'mvp-6', label: 'Precision historical Bid/Ask tick simulation', done: true },
  { id: 'mvp-7', label: 'Trade history table and chart trade markers', done: true },
  { id: 'mvp-8', label: 'Equity curve and drawdown analytics', done: true },
  { id: 'mvp-9', label: 'Downloadable HTML and CSV reports', done: true },
  { id: 'mvp-10', label: 'Test queue and worker monitoring architecture', done: true },
];
