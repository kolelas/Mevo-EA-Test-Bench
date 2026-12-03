import { DatasetInfo, StrategyDefinition } from '../types/quant';
import { parseMql5Source } from './mt5Bridge';
import { parsePineScript } from './pineRuntime';

/**
 * Built-in presets are explicitly labelled as SYNTHETIC simulation configurations
 * for software verification ONLY. They do NOT ship fake multi-million broker tick
 * archives and never attribute synthetic observations to Dukascopy, LMAX, or IC Markets.
 * Upload authentic broker CSV ticks or sync genuine spot symbols (BTCUSDT/ETHUSDT)
 * in Market Data for empirical historical research.
 */
export const PRESET_DATASETS: DatasetInfo[] = [
  {
    symbol: 'EURUSD',
    name: 'Euro / US Dollar Spot FX (Synthetic Sandbox)',
    assetClass: 'Forex',
    provenanceType: 'synthetic',
    quoteProvenance: 'synthetic_simulator',
    isSynthetic: true,
    isIncomplete: true,
    provider: 'MEVO Synthetic Test Simulator (Non-Historical)',
    licenseNote:
      'Synthetic random-walk ticks for software testing ONLY. Upload authentic broker CSV or run local MT5 terminal for historical FX data.',
    tickCount: 0,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 0,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 0.4,
    pipSize: 0.0001,
    contractSize: 100_000,
    basePrice: 1.0845,
    volatility: 0.65,
    instrumentSpec: {
      contractSize: 100_000,
      tickSize: 0.00001,
      tickValue: 1.0,
      pipSize: 0.0001,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: -6.2,
      swapShortPerLot: 1.8,
      accountCurrency: 'USD',
      baseCurrency: 'EUR',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  {
    symbol: 'XAUUSD',
    name: 'Gold Spot / US Dollar (Synthetic Sandbox)',
    assetClass: 'Commodities',
    provenanceType: 'synthetic',
    quoteProvenance: 'synthetic_simulator',
    isSynthetic: true,
    isIncomplete: true,
    provider: 'MEVO Synthetic Test Simulator (Non-Historical)',
    licenseNote:
      'Synthetic metals series for software testing ONLY. Upload broker XAUUSD CSV or execute via local MT5 terminal for historical metals testing.',
    tickCount: 0,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 0,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 2.2,
    pipSize: 0.01,
    contractSize: 100,
    basePrice: 2642.5,
    volatility: 0.92,
    instrumentSpec: {
      contractSize: 100,
      tickSize: 0.01,
      tickValue: 1.0,
      pipSize: 0.01,
      marginLeverage: 100,
      stopOutLevelPct: 50,
      swapLongPerLot: -18.5,
      swapShortPerLot: 4.1,
      accountCurrency: 'USD',
      baseCurrency: 'XAU',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  {
    symbol: 'BTCUSDT',
    name: 'Bitcoin / Tether Spot (Direct Binance Syncable)',
    assetClass: 'Crypto',
    provenanceType: 'synthetic',
    quoteProvenance: 'synthetic_simulator',
    isSynthetic: true,
    isIncomplete: true,
    provider: 'MEVO Synthetic Simulator (Click Sync Live History for real Binance Spot bars)',
    licenseNote:
      'Starts in synthetic sandbox mode until you click Sync Live History to fetch real Binance BTCUSDT historical Klines.',
    tickCount: 0,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 0,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 1.5,
    pipSize: 0.1,
    contractSize: 1,
    basePrice: 67850.0,
    volatility: 1.45,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.01,
      tickValue: 0.01,
      pipSize: 0.1,
      marginLeverage: 10,
      stopOutLevelPct: 50,
      swapLongPerLot: -0.5,
      swapShortPerLot: -0.5,
      accountCurrency: 'USD',
      baseCurrency: 'BTC',
      quoteCurrency: 'USD',
      tripleSwapDay: null,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  {
    symbol: 'ETHUSDT',
    name: 'Ethereum / Tether Spot (Direct Binance Syncable)',
    assetClass: 'Crypto',
    provenanceType: 'synthetic',
    quoteProvenance: 'synthetic_simulator',
    isSynthetic: true,
    isIncomplete: true,
    provider: 'MEVO Synthetic Simulator (Click Sync Live History for real Binance Spot bars)',
    licenseNote:
      'Starts in synthetic sandbox mode until you click Sync Live History to fetch real Binance ETHUSDT historical Klines.',
    tickCount: 0,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 0,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 1.5,
    pipSize: 0.01,
    contractSize: 1,
    basePrice: 3150.0,
    volatility: 1.55,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.01,
      tickValue: 0.01,
      pipSize: 0.01,
      marginLeverage: 10,
      stopOutLevelPct: 50,
      swapLongPerLot: -0.4,
      swapShortPerLot: -0.4,
      accountCurrency: 'USD',
      baseCurrency: 'ETH',
      quoteCurrency: 'USD',
      tripleSwapDay: null,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
  },
  {
    symbol: 'NAS100',
    name: 'US Tech 100 Index CFD (Synthetic Sandbox)',
    assetClass: 'Indices',
    provenanceType: 'synthetic',
    quoteProvenance: 'synthetic_simulator',
    isSynthetic: true,
    isIncomplete: true,
    provider: 'MEVO Synthetic Test Simulator (Non-Historical)',
    licenseNote:
      'Synthetic index series for software testing ONLY. Upload authentic broker NAS100 CSV or run via local MT5 terminal.',
    tickCount: 0,
    dateFrom: '2026-09-01',
    dateTo: '2026-10-15',
    qualityScore: 0,
    gapsDetected: 0,
    duplicatesRemoved: 0,
    avgSpreadPips: 1.2,
    pipSize: 0.1,
    contractSize: 1,
    basePrice: 20180.0,
    volatility: 1.05,
    instrumentSpec: {
      contractSize: 1,
      tickSize: 0.01,
      tickValue: 0.01,
      pipSize: 0.1,
      marginLeverage: 20,
      stopOutLevelPct: 50,
      swapLongPerLot: -3.2,
      swapShortPerLot: -0.4,
      accountCurrency: 'USD',
      baseCurrency: 'NAS100',
      quoteCurrency: 'USD',
      tripleSwapDay: 3,
      rolloverHourUtc: 0,
      swapType: 'usd_per_lot',
    },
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
   // Native MT5 Strategy Tester required for genuine compiled execution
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
      pineCompatibility: parsed.compatibility,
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
    'MQL5 Donchian breakout Expert Advisor requiring local Windows MT5 Strategy Tester execution.',
    MQL5_TREND_BREAKOUT_CODE
  ),
  buildPresetStrategy(
    'mt5-dual-ema-ea',
    'mt5',
    'MQL5 Dual EMA + RSI Expert Advisor requiring local Windows MT5 Strategy Tester execution.',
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
    phase: 'Phase 1-2',
    title: 'Repository Audit & Data Integrity',
    deliverable: 'Separate synthetic, downloaded, and uploaded ticks with verified broker provenance and missing-period diagnostics.',
    status: 'implemented',
    tasks: [
      'Eliminate fabricated tick counts and broker attributions from synthetic presets',
      'Block cross-instrument substitutions (no EURUSDT->EURUSD or PAXGUSDT->XAUUSD)',
      'Timestamp gap, spread range, and incomplete archive tracking',
    ],
  },
  {
    phase: 'Phase 3-4',
    title: 'Honest MT5 & Pine Execution Integrity',
    deliverable: 'Genuine local MT5 CLI execution adapter (or explicit TEST NOT PERFORMED) and strict Pine compatibility gating.',
    status: 'implemented',
    tasks: [
      'Local Windows terminal64.exe detection, .set SHA-256 parity check, and MT5 HTML report ingestion',
      'Explicit TEST NOT PERFORMED enforcement when local MT5 terminal is unavailable',
      'Pine unsupported-construct detector preventing silent EMA fallback',
    ],
  },
  {
    phase: 'Phase 5-6',
    title: 'Agent 6 Statistical Engine, Monte Carlo & Walk-Forward',
    deliverable: 'Equally-spaced return Sharpe/Sortino, PBO/DSR, objective regimes, 7-mode Monte Carlo, and zero-leakage Walk-Forward.',
    status: 'implemented',
    tasks: [
      'Bar-level Sharpe/Sortino, MAE/MFE, skewness/kurtosis, t-stat, Bayesian win-rate CI, DSR & PBO',
      'Block & Stationary Bootstrap Monte Carlo with drawdown breach vs ruin probability separation',
      'Anchored & rolling chronological walk-forward optimization + untouched holdout slice',
    ],
  },
  {
    phase: 'Phase 7-8',
    title: 'Overfitting Controls & Execution Risk Modelling',
    deliverable: 'Neighborhood stability checks, overnight swaps, gap fills at bar open, margin stop-out, and grid exposure audits.',
    status: 'implemented',
    tasks: [
      'Seeded deduplicated parameter sweeps with min-trade & stability filtering',
      'Gap-fill slippage, overnight financing swaps, and margin stop-out simulation',
      'Grid/Martingale basket layer & adverse move-to-stop-out risk reporting',
    ],
  },
  {
    phase: 'Phase 9-10',
    title: 'ChatGPT Dual-AI Supervision & Regression Suite',
    deliverable: 'Mode A manual Review Package export/import + Mode B server-side OpenAI API supervisor + deterministic test suite.',
    status: 'implemented',
    tasks: [
      'Mode A ChatGPT Free Review Package (.md/.json) & structured Verdict Importer',
      'Mode B server-side OpenAI SDK adapter with spend/token limits & audit logging',
      'Known-answer math, provenance, zero-leakage WF, and security regression tests',
    ],
  },
];

export const TECH_STACK_MATRIX = [
  { layer: 'Frontend', tech: 'React + TypeScript + Vite', role: 'Modular UI, strategy editor, analytics & supervisor workspace' },
  { layer: 'Primary Builder AI', tech: 'Gemini (gemini-4-hydrogen)', role: 'Hypothesis & parameter range suggestion (tested deterministically)' },
  { layer: 'Independent Supervisor', tech: 'ChatGPT (Mode A Manual / Mode B OpenAI SDK)', role: 'Read-only technical, quantitative & security verdict verification' },
  { layer: 'Pine Engine', tech: 'Deterministic Pine v5/v6 Subset + Compatibility Gate', role: 'Executes verified constructs & rejects unsupported syntax honestly' },
  { layer: 'MT5 Execution Adapter', tech: 'Windows terminal64.exe CLI + HTML/XML Parser', role: 'Runs real local MT5 Strategy Tester or reports TEST NOT PERFORMED' },
  { layer: 'Quantitative Engine', tech: 'Agent 6 Statistical, Regime, MC & WF Modules', role: 'Equally-spaced Sharpe/Sortino, DSR, PBO, Block Bootstrap & Rolling WF' },
];

export interface MvpRequirement {
  id: string;
  label: string;
  done: boolean;
}

export const INITIAL_MVP_CHECKLIST: MvpRequirement[] = [
  { id: 'mvp-1', label: 'Synthetic vs Downloaded vs Uploaded data provenance strictly isolated', done: true },
  { id: 'mvp-2', label: 'No cross-instrument substitutions (EURUSDT/PAXGUSDT blocked)', done: true },
  { id: 'mvp-3', label: 'Genuine local MT5 Strategy Tester adapter & honest TEST NOT PERFORMED gate', done: true },
  { id: 'mvp-4', label: 'Pine Script unsupported construct audit (zero silent EMA fallback)', done: true },
  { id: 'mvp-5', label: 'Equally-spaced period Sharpe/Sortino, MAE/MFE, DSR & PBO statistics', done: true },
  { id: 'mvp-6', label: 'Objective market regime classifier (ATR, ADX, Hurst, clustering)', done: true },
  { id: 'mvp-7', label: '7-mode Monte Carlo with breach vs ruin separation & limitations disclosure', done: true },
  { id: 'mvp-8', label: 'Anchored & Rolling chronological Walk-Forward with zero leakage', done: true },
  { id: 'mvp-9', label: 'Execution cost modelling (swaps, gap fills, margin stop-out, grid exposure)', done: true },
  { id: 'mvp-10', label: 'Dual-AI ChatGPT Supervisor (Mode A Review Package + Mode B OpenAI API)', done: true },
];
