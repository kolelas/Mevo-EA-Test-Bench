# MEVO QUANT LAB — CLOUD-FIRST REMEDIATION & INTEGRATION STATUS

**Primary Builder:** Gemini  
**Independent Supervisor:** ChatGPT (Mode A: Manual Review Package / Mode B: OpenAI API Adapter)  
**Quantitative Authority:** Agent 6 — Quantitative Researcher  
**Runtime Environment:** Hosted Cloud Web Container (Linux) — Local Windows 10 MT5 PC Not Connected  
**Last Updated:** 2026-12-01  

---

## A. VERIFIED WORKING NOW (HOSTED CLOUD)

These capabilities execute deterministically inside the hosted cloud workspace with zero local Windows agent or paid external supervisor keys required:

1. **Deterministic Strategy Backtesting (`src/engine/backtestEngine.ts`, `src/engine/pineRuntime.ts`, `src/engine/executionModel.ts`)**
   - Deterministic Pine Script v5 subset verification (`auditPineCompatibility()`) with explicit `pine_unsupported` rejection rather than silent fallback.
   - Full MQL5 EA input extraction (`mql5Parser.ts`), `tester.ini` generation, and optional user-opted-in `ts_research_approximation` research runs (never disguised as native MT5 execution).
   - Realistic FX/Metals/Crypto/Index contract sizing (`USDJPY` pip/margin/swap USD conversion, overnight rollover swaps with Wednesday 3x multiplier, discontinuous bar-open SL/TP gap fills, Bid/Ask spread accounting with single slippage attribution, single-spread Grid short exits, unsorted tick protection, and forced `stop_out` liquidation).

2. **Historical Market Data Provenance & Audit (`src/engine/marketData.ts`, `src/engine/presets.ts`, `src/components/MarketDataView.tsx`)**
   - Strict separation between `synthetic` sandbox presets, `downloaded` OHLC-derived Spot bars (Binance Spot public Klines for `BTCUSDT`/`ETHUSDT`), and `uploaded` authentic broker Bid/Ask CSV feeds.
   - Cross-instrument proxy rejection (`EURUSD` / `XAUUSD` live-sync rejected cleanly with HTTP `400` rather than substituting `EURUSDT` / `PAXGUSDT`).
   - Gap detection, duplicate filtering, defensive chronological tick sorting on bar aggregation, spread min/avg/max computation, and 5 MB CSV upload guards.

3. **Agent 6 Quantitative Statistics & Causal Regimes (`src/engine/statistics.ts`, `src/engine/regimes.ts`, `src/components/AnalyticsView.tsx`)**
   - Equally spaced bar-level Sharpe, Sortino, compounded CAGR Calmar Ratio (`computeCalmarMetrics` with short-window compounding suppression `<30d` and zero/negative equity protection), Ulcer Index, skewness, excess kurtosis, IID and Newey-West HAC t-statistics/p-values, Bayesian Beta win-rate CI, and Bailey & López de Prado Deflated Sharpe Ratio (DSR) with disclosed variance provenance (`single_run`, `empirical_trials`, `fallback_disclosed`).
   - True multi-partition CSCV PBO across symmetric combinatorial splits, explicitly separated Descriptive Historical vs Validated out-of-sample notes, and strictly causal prior-only expanding ATR% / ADX(14) regime classification.

4. **7-Mode Monte Carlo & Chronological Walk-Forward (`src/engine/monteCarlo.ts`, `src/engine/walkForward.ts`, `src/components/MonteCarloPanel.tsx`)**
   - Seeded deterministic `bootstrap`, `block_bootstrap`, `stationary_bootstrap`, `permutation`, `execution_stress`, `parameter_uncertainty` (edge perturbation), and `regime_stress` (causal regime weighting) modes, explicitly separating Peak-to-Trough Drawdown Breach (`drawdownBreachThresholdPct`) from empirical fixed-lot Capital Depletion (`<= 10%` equity) and removing ambiguous `riskOfRuinPct` aliasing.
   - Chronological rolling/anchored Walk-Forward Optimization enforcing strict bar-bucket separation (`trainEndBarBucket < testStartBarBucket`, `lastFoldEndBucket < holdoutStartBucket`), causal indicator warmup bars, untouched holdout slice, and `INSUFFICIENT_DATA` guardrails.

5. **Multi-Thousand Sweep Optimisation & Gemini Combination Director (`src/components/OptimisationView.tsx`, `server.ts`)**
   - Deduplicated seeded parameter grid sweeps up to thousands of runs with DSR & CSCV PBO overfitting checks.
   - Server-proxied Gemini combination suggestions labeled `Research Hypothesis (Untested Until Swept)` until executed.

6. **MT5 HTML Report Import & Reconciled Deal Verification (`src/engine/mt5Adapter.ts`, `server.ts`)**
   - `POST /api/mt5/parse-report` parses real exported MetaTrader 5 Strategy Tester HTML reports, pairs `in` + `out` deals by position ID, reconciles commission/swap/profit, and rejects orphan or incomplete reports cleanly.

7. **Mode A ChatGPT Independent Supervision (`src/engine/supervisor.ts`, `src/components/SupervisorView.tsx`)**
   - Real `/api/supervisor/git-context` inspection (truthfully reports `UNAVAILABLE` when `.git` is absent in hosted runtime).
   - Cryptographic SHA-256 / package-hash & commit binding on imported ChatGPT verdicts (`MATCHED` / `MISMATCH` / `UNBOUND`), strips untrusted `resolved: true` claims on import, and auto-blocks `APPROVE` when any `CRITICAL`/`HIGH` finding remains open.

8. **Persistence & Security Guards (`server.ts`, `src/engine/storage.ts`)**
   - Local `.data/` persistence for strategy library & backtest ledger, 512 KB JSON / 5 MB CSV payload guards (`HTTP 413`), `#import "*.dll"` sandbox rejection, and `X-Confirm-Destructive: true` check on ledger deletion.

---

## B. PREPARED INTEGRATION CONTRACTS (NOT CONNECTED / NOT CONFIGURED)

1. **Windows MetaTrader 5 Local Agent (`GET /api/mt5/status`, `POST /api/mt5/execute`)**
   - **Current Cloud State:** `MT5 Native Execution: NOT CONNECTED — Local Agent Required.`
   - Hosted cloud backend explicitly refuses to execute `terminal64.exe` or substitute TypeScript simulations for native MT5 runs (`status: "not_performed"`, `verifiedParity: false`), and `validateMt5BridgeResponseEnvelope` enforces zero compile errors plus `.ex5` SHA-256 parity.
   - Architecture is prepared via modular `Mt5ExecutionBackend` contract (`src/engine/mt5Bridge.ts`) and `/api/integrations/status` readiness registry for future pairing with an outbound-connecting Windows PC Agent.

2. **OpenAI Mode B Automated Supervisor (`GET /api/supervisor/status`, `POST /api/supervisor/review`)**
   - **Current State:** `NOT_CONFIGURED` unless `OPENAI_API_KEY` is provided in server secrets (`Mode A` manual supervision active without keys). Zero silent Gemini fallback.

3. **Institutional Tick Data Provider (`GET /api/integrations/status`)**
   - **Current State:** `NOT_CONNECTED` (ready for future broker/vendor connector without changing strategy or statistical pipelines).

---

## C. UNTESTED ON LOCAL WINDOWS PC & VERIFIED CLOUD CHECKS

- Actual `terminal64.exe` / MetaEditor compilation, `.ex5` artifact hash matching, and automated Windows Strategy Tester execution have **not** been tested on the user's Windows 10 PC inside this hosted cloud environment.
- Note on repository metadata: this hosted cloud workspace contains no `.git` directory (`git status` unavailable).
- Verified automated cloud checks after final code changes:
  - `npx --yes tsx --test src/engine/engine.test.ts src/engine/quantFoundation.test.ts` — **45/45 passed**
  - `npm run lint` (`tsc --noEmit`) — **0 errors**
  - `npm run build` (`vite build`) — **clean build**
  - Targeted UI verification in headless Chromium (`playwright-cli`) confirming `Peak-to-Trough DD Breach` and `Capital Depletion` rendering in `MonteCarloPanel` with zero console errors.
