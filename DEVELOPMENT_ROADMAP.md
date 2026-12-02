# MEVO QUANT LAB — Fast-Track Completion Roadmap

**Environment:** Cloud-hosted Linux runtime (`http://localhost:3000`) with companion outbound Windows 10 MT5 Agent bridge architecture.
**Overall Completion Status:** **Cloud-Hosted Application Feature-Complete (All Core Workflows & External Integration Infrastructure Built; Awaiting User Secrets / Local Windows Agent Pairing)**

---

## 1. Features Already Completed (Baseline Core)

- **Dashboard (`DashboardView.tsx`)**: Single active EA hero strip, recent ledger with delete/load-to-workspace, preset template switcher, quick file import (`.mq5` / `.pine`), one-click Backtest & Optimisation launch.
- **Strategy Lab (`StrategyLabView.tsx`, `strategyImport.ts`)**: MQL5 & Pine Script source editor, input parser (`input.*` / `input`), live diagnostics, `.set` file exporter, `tester.ini` worker preview.
- **Backtest Workspace (`WorkspaceView.tsx`, `backtestEngine.ts`)**: Precision tick & Quick OHLC engine, spread/commission/slippage/swap/margin stop-out simulation, D3 Candlestick + trade overlay chart, Equity/Drawdown chart, bar replay controller, MT5 HTML report import, `.set` / CSV / HTML report export.
- **Market Data & Tick Provenance (`MarketDataView.tsx`, `marketData.ts`)**: Strict isolation between Synthetic Sandbox, OHLC-Derived Spot bars (Binance `BTCUSDT`/`ETHUSDT`), and Uploaded Broker CSV Bid/Ask ticks; cross-instrument proxy blocking; gap/duplicate detection & Data Quality Audit card.
- **Optimisation Lab (`OptimisationView.tsx`, `genericOptimiser.ts`, `MonteCarloPanel.tsx`)**: Genetic, Monte Carlo, Grid (`slow_complete`), and optional Gemini AI Combination Director sweeps up to 25,000 passes; Deflated Sharpe Ratio (DSR), PBO estimation, neighborhood stability, and 7-mode Monte Carlo validation.
- **Analytics & Agent 6 Quant Engine (`AnalyticsView.tsx`, `Mt5FullReportView.tsx`, `statistics.ts`, `regimes.ts`, `walkForward.ts`)**: Simple vs Technical mode toggle, Uploaded MT5 Report vs Active Simulation toggle, bar-level Sharpe/Sortino, Calmar (compound CAGR / annualized MaxDD), HAC t-stat, MAE/MFE, Bayesian win-rate CI, causal market regime classifier, and 3-fold zero-leakage Walk-Forward + untouched holdout slice.
- **Independent Dual-AI Supervisor (`SupervisorView.tsx`, `supervisor.ts`)**: Mode A zero-cost Review Package (`.md`/`.json`) + strict Verdict JSON importer, and Mode B server-side OpenAI SDK adapter (`OPENAI_API_KEY`) with spend caps and audit logging.

---

## 2. Features Completed in Fast-Track Completion Directive (Batches 1–4)

### Batch 1 — External Integration Infrastructure & Local Windows MT5 Agent Bridge
- [x] Server-side outbound Windows MT5 Agent pairing & job dispatch protocol (`/api/mt5/agent/register`, `/api/mt5/agent/heartbeat`, `/api/mt5/agent/poll`, `/api/mt5/agent/submit-result`) secured via `MT5_AGENT_PAIRING_SECRET` (`crypto.timingSafeEqual`).
- [x] `POST /api/mt5/execute` dual-mode support: dispatches to live paired Windows MT5 agent when connected & heartbeating, executes directly if hosted on Windows with `terminal64.exe`, else returns honest `not_performed`.
- [x] Downloadable standalone Windows 10 companion script (`GET /api/mt5/agent/script` → `mevo-mt5-agent.mjs`) for local MetaEditor compile + `.ex5` SHA-256 verification + `terminal64.exe /config:tester.ini` execution.
- [x] `POST /api/integrations/test` safe readiness/connectivity probe for Binance Spot, OpenAI, Gemini, and paired MT5 agent.
- [x] `RoadmapView.tsx`: Interactive External Integrations & Windows Agent Readiness Hub + persisted MVP checklist state (`/api/roadmap/checklist`).

### Batch 2 — Persistent Workbench Storage & Internal Workflow Fixes
- [x] Server-side JSON persistence in `.data/` for Custom Strategies (`/api/strategies`), Custom/Synced Market Datasets (`/api/market/datasets`), and Latest Optimisation Summaries (`/api/optimisations`).
- [x] `App.tsx`: Hydrate saved strategies, custom/synced market datasets, and optimisation summary across reloads; pass active `config.timeframe` dynamically into `/api/market/live-klines`.
- [x] `StrategyLabView.tsx`: Wire `onImportMt5Report` so MT5 HTML uploads inside Strategy Lab promote reconciled trades & metrics into Workspace and Analytics.
- [x] `MarketDataView.tsx`: Export Normalized Ticks CSV & Tick JSON (formula-safe RFC 4180 escaping).

### Batch 3 — Pine Script Subset Completion & Optimisation CSV Export
- [x] `src/engine/indicators.ts` + `src/engine/pineRuntime.ts`: Implemented causal deterministic `ta.supertrend()`, `ta.stoch()`, and `ta.dmi()` support alongside `ta.ema`, `ta.sma`, `ta.bb`, and `ta.macd` (keeping unsupported constructs like `request.security()`, `ta.ichimoku`, `array.*`, `varip`, loops strictly rejected).
- [x] `OptimisationView.tsx`: Bulk **Export Sweep CSV** button for swept parameter combinations and risk metrics.

---

## 3. External Connections Awaiting User Configuration / Hardware Pairing

These modules have complete server/client contracts and UI status badges, and cleanly report disconnected/unconfigured states until credentials or hardware are supplied:
1. **Local Windows 10 MT5 Agent (`MT5_AGENT_PAIRING_SECRET` + `mevo-mt5-agent.mjs`)**: Required because cloud Linux hosting cannot execute Windows `terminal64.exe` on the user's PC.
2. **OpenAI Supervisor Mode B (`OPENAI_API_KEY`)**: Server secret only. Mode A manual ChatGPT review works without any key.
3. **Gemini Combination Director (`GEMINI_API_KEY`)**: Server secret only. Genetic, Monte Carlo, and Grid sweeps work without any key.
4. **Institutional Historical Broker Tick Vendor (`historical_tick_provider`)**: Interface contract ready; authentic Bid/Ask CSV upload and Binance Spot OHLC bars work without any paid subscription.

---

## 4. Known Non-Critical Defects Deferred to Final QA / Polish Phase

1. `D3EquityChart` peak callout label slightly touches the peak marker dot at certain viewport aspect ratios (`AnalyticsView`).
2. Legacy unmounted `src/components/Sidebar.tsx` does not list the `Supervisor` tab (active navigation uses `TopHeader.tsx`).
