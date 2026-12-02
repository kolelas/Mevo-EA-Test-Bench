# MEVO QUANT LAB — CLOUD-FIRST REMEDIATION & INTEGRATION STATUS

**Primary Builder:** Gemini  
**Independent Supervisor:** ChatGPT (Mode A: Manual Review Package / Mode B: OpenAI API Adapter)  
**Quantitative Authority:** Agent 6 — Quantitative Researcher  
**Runtime Environment:** Hosted Cloud Web Container (Linux) — Local Windows 10 MT5 PC Not Connected  
**Baseline Reference:** `800c7788b49dcaf1ca9da4dfd4aed8030ff8e969` (Note: no `.git` metadata directory is present inside the hosted Linux container)  
**Last Updated:** 2026-12-01 (Verification Gate Pass Complete)  

---

## A. VERIFIED WORKING NOW (HOSTED CLOUD)

These capabilities execute deterministically inside the hosted cloud workspace with zero local Windows agent or paid external supervisor keys required:

1. **Deterministic Strategy Backtesting (`src/engine/backtestEngine.ts`, `src/engine/pineRuntime.ts`, `src/engine/executionModel.ts`)**
   - Deterministic Pine Script v5 subset verification (`auditPineCompatibility()`) with explicit `pine_unsupported` rejection rather than silent fallback.
   - Full MQL5 EA input extraction (`mql5Parser.ts`), `tester.ini` generation, and optional user-opted-in `ts_research_approximation` research runs (never disguised as native MT5 execution).
   - Realistic FX/Metals/Crypto/Index contract sizing (`USDJPY` pip/margin/swap USD conversion, overnight rollover swaps with Wednesday 3x multiplier, discontinuous bar-open SL/TP gap fills, Bid/Ask spread accounting with single slippage attribution, single-spread Grid short exits, unsorted tick protection, non-double-skipped Grid `evalWindow` warmup bars, and forced `stop_out` liquidation).

2. **Historical Market Data Provenance & Audit (`src/engine/marketData.ts`, `src/engine/presets.ts`, `src/components/MarketDataView.tsx`)**
   - Strict separation between `synthetic` sandbox presets, `downloaded` OHLC-derived Spot bars (Binance Spot public Klines for `BTCUSDT`/`ETHUSDT`), and `uploaded` authentic broker Bid/Ask CSV feeds.
   - Cross-instrument proxy rejection (`EURUSD` / `XAUUSD` live-sync rejected cleanly with HTTP `400` rather than substituting `EURUSDT` / `PAXGUSDT`).
   - Gap detection, duplicate filtering, pre-sort finite positive-timestamp/quote validation (`validateAndNormalizeTicks`, `aggregateTicksToBars`) preventing `NaN` comparator sort corruption, malformed `<3`-column CSV row accounting (`badQuotesRemoved` / `qualityScore`), spread min/avg/max computation, and 5 MB CSV upload guards.

3. **Agent 6 Quantitative Statistics & Causal Regimes (`src/engine/statistics.ts`, `src/engine/regimes.ts`, `src/components/AnalyticsView.tsx`)**
   - Equally spaced bar-level Sharpe, Sortino, compounded CAGR Calmar Ratio (`computeCalmarMetrics` with short-window compounding suppression `<30d`, `firstTs > 0` epoch-0 guard, IEEE-754 overflow fallback, and zero/negative equity protection), finite-safe Ulcer Index & linear-fit $R^2$, skewness, excess kurtosis, IID and Newey-West HAC t-statistics/p-values, duplicate/non-monotonic timestamp spacing detection (`isRegular = false`), Bayesian Beta win-rate CI, and Bailey & López de Prado Deflated Sharpe Ratio (DSR) with disclosed variance provenance (`single_run`, `empirical_trials`, `fallback_disclosed`).
   - True multi-partition CSCV PBO across symmetric combinatorial splits, explicitly separated Descriptive Historical vs Validated out-of-sample notes, and strictly causal prior-only expanding ATR% / ADX(14) regime classification.

4. **7-Mode Monte Carlo & Chronological Walk-Forward (`src/engine/monteCarlo.ts`, `src/engine/walkForward.ts`, `src/components/MonteCarloPanel.tsx`)**
   - Seeded deterministic `bootstrap`, `block_bootstrap`, `stationary_bootstrap`, `permutation`, `execution_stress`, `parameter_uncertainty` (edge perturbation), and `regime_stress` (causal regime weighting) modes, explicitly separating Peak-to-Trough Drawdown Breach (`drawdownBreachThresholdPct`) from empirical fixed-lot Capital Depletion (`<= 10%` equity), removing ambiguous `riskOfRuinPct` aliasing, guarding `initialCapital <= 0`, deduplicating `n = 1` `percentileBands` step indices, and clamping non-negative spread/slippage cost metadata.
   - Chronological rolling/anchored Walk-Forward Optimization enforcing pre-sort finite/positive tick validation, strict bar-bucket separation (`trainEndBarBucket < testStartBarBucket`, `lastFoldEndBucket < holdoutStartBucket`), causal indicator warmup bars, untouched holdout slice, and `INSUFFICIENT_DATA` guardrails.

5. **Multi-Thousand Sweep Optimisation & Gemini Combination Director (`src/components/OptimisationView.tsx`, `server.ts`)**
   - Deduplicated seeded parameter grid sweeps up to thousands of runs with DSR & CSCV PBO overfitting checks.
   - Server-proxied Gemini combination suggestions labeled `Research Hypothesis (Untested Until Swept)` until executed.

6. **MT5 HTML Report Import & Reconciled Deal Verification (`src/engine/mt5Adapter.ts`, `server.ts`)**
   - `POST /api/mt5/parse-report` parses real exported MetaTrader 5 Strategy Tester HTML reports, pairs `in` + `out` deals by position ID, reconciles commission/swap/profit, and rejects orphan or incomplete reports cleanly.

7. **Mode A ChatGPT Independent Supervision (`src/engine/supervisor.ts`, `src/components/SupervisorView.tsx`)**
   - Real `/api/supervisor/git-context` inspection (truthfully reports `UNAVAILABLE` when `.git` is absent in hosted runtime).
   - Cryptographic SHA-256 / package-hash & commit binding on imported ChatGPT verdicts (`MATCHED` / `MISMATCH` / `UNBOUND`), strips untrusted `resolved: true` claims on import, and auto-blocks `APPROVE` when any `CRITICAL`/`HIGH` finding remains open.

8. **Persistence & Security Guards (`server.ts`, `App.tsx`, `RoadmapView.tsx`)**
   - Atomic temp-file JSON persistence in `.data/` (configurable via `MEVO_DATA_DIR`) for strategy library, custom/synced market datasets, backtest ledger, optimisation sweeps, and roadmap checklist; write failures propagate HTTP `500` and surface non-blocking session banners instead of silent swallowing, alongside 512 KB JSON / 5 MB CSV payload guards (`HTTP 413`), `#import "*.dll"` sandbox rejection, and `X-Confirm-Destructive: true` check on ledger deletion.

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

## C. VERIFICATION GATE REMEDIATIONS & UNVERIFIED EXTERNAL INTEGRATIONS

### Reproducible Defects Corrected in Verification Gate Pass
1. **`src/engine/marketData.ts`**: Fixed `validateAndNormalizeTicks` sorting `NaN` timestamps prior to filtering (corrupted V8 TimSort order), guarded `aggregateTicksToBars` against non-finite `timestampUtc`/`bid`/`ask`/`volume`, and accounted malformed `<3`-column CSV rows in `badQuotesRemoved` / `qualityScore`.
2. **`src/engine/statistics.ts`**: Fixed `computeBarReturnSeries` accepting `Infinity` prior equity, `analyzeTimestampSpacing` ignoring duplicate/backward intervals (`dt <= 0`) when setting `isRegular`, `computeCalmarMetrics` accepting epoch `0` first timestamp and overflowing `Math.pow` to `Infinity`, and `computeAdvancedQuantStats` poisoning `ulcerIndex` / `returnConsistencyR2` on non-finite equity entries.
3. **`src/engine/walkForward.ts` & `src/engine/backtestEngine.ts`**: Filtered invalid/non-finite ticks before sorting in `runWalkForwardValidation`, and prevented Grid Bot runs under `evalWindow` from double-skipping OOS bars after prepended causal warmup bars.
4. **`src/engine/monteCarlo.ts`**: Guarded `initialCapital <= 0` cleanly, removed duplicate `step: 1` slot in `percentileBands` when `tradeCount === 1`, and clamped `spreadCost`/`slippageCost` non-negatively.

### Untested on Local Windows PC & Cloud Verification Summary
- **Not Verified Externally:** Native `terminal64.exe` / MetaEditor compilation, `.ex5` SHA-256 verification, live Windows Strategy Tester runs, OpenAI Mode B API requests, Gemini Combination Director live API requests, and institutional broker tick connectors remain disconnected/untested in this hosted Linux container.
- **Verified Automated Cloud Checks (Post-QA Hardening Pass):**
  - `src/engine/marketData.ts`: Fixed ISO-8601 headerless CSV row-0 retention bug; added explicit `recordsReceived`, `recordsAccepted`, `recordsRejected`, `recordsNormalized`, structured `rejectionReasons` (`malformedRow`, `invalidTimestamp`, `invalidQuote`, `crossedSpread`, `duplicate`), `validationWarnings`, deterministic `fingerprint`, and `validatedAtUtc`, surfaced in `MarketDataView.tsx` and `AnalyticsView.tsx`.
  - `src/engine/indicators.ts`, `src/engine/mt5Bridge.ts`, `src/engine/mt5ReportSummary.ts`, `src/engine/backtestEngine.ts`: Hardened `calcSMA`/`calcEMA`/`calcRSI`/`calcATR`/`calcBollingerBands` against `NaN`/`Infinity` poisoning; guarded `mt5ReportSummary` against `entryTime <= 0`/`NaN`; bound `IndicatorCache` to bar-series signatures; added `metricValidity` flags distinguishing undefined metrics; neutralized CSV formula prefixes & escaped HTML exports; tightened `server.ts` API schema validation + `createApp()` factory; added `npm test` (`engine.test.ts`, `quantFoundation.test.ts`, `qaHardening.test.ts`, `serverIntegration.test.ts`), `test:coverage`, `verify`, and `.github/workflows/ci.yml`.
  - `bun audit`: **0 advisories** across 330 packages.
  - `npm run test:coverage` — **61/61 tests passed (90.65% line coverage across tested modules)**
  - `npm run lint` (`tsc --noEmit`) — **0 errors**
  - `npm run build` (`vite build`) — **clean production bundle**
  - Headless Chromium browser verification (`playwright-cli`) across `?section=market-data` and `?section=analytics` with zero console errors.

