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

### Batch 4 — Workflow Continuity, Market Symbol Completeness & Honest Persistence Reporting
- [x] `server.ts` + `App.tsx` + `RoadmapView.tsx`: Replaced silent JSON write error swallowing with atomic temp-file/rename writes that propagate HTTP `500` errors on disk write failure, surfaced non-blocking session save-error & >5,000-tick truncation banners in UI, and added `MEVO_DATA_DIR` support for isolated storage testing.
- [x] `presets.ts` + `MarketDataView.tsx` + `App.tsx`: Added `ETHUSDT` preset dataset (matching `server.ts` & UI live-sync support), enabled uploading Bid/Ask CSV ticks to custom symbols outside presets, restored custom symbols across reloads, and added per-row override reset/delete (`DELETE /api/market/datasets/:symbol`).
- [x] `StrategyLabView.tsx` + `App.tsx`: Surfaced persisted **Saved Strategy Library** selector & delete action (`GET`/`DELETE /api/strategies/:id`) without wiping unrelated `.data/backtests.json` history on strategy switch.
- [x] `AnalyticsView.tsx` + `OptimisationView.tsx` + `D3EquityChart.tsx` + `Sidebar.tsx`: Preserved persisted backtests/imported MT5 reports as active default in Analytics across page reloads, added direct MT5 HTML upload button in Analytics, used custom dataset `pipSize` on the equity curve, fixed `OptimisationView` parameter edit resets wiping hydrated sweeps, increased `D3EquityChart` callout clearance with overlap avoidance, and synced `Sidebar.tsx` with `Supervisor`.

### Batch 5 — Firebase Integration Completion, Emulator Security Rules & Historical Data Integrity
- [x] `firebase.ts` + `AuthGate.tsx` + `App.tsx`: Added verified-email enforcement (`email_verified == true`), actionable Google OAuth domain/network error diagnostics, Master-Gated `users/{uid}` profile restoration, `/users/{uid}/projects/default` workspace state persistence/restoration, index-free user queries (`where('ownerId', '==', uid)` + in-memory sort), and explicit `storageNotice` surfacing on load/save errors instead of silent fallbacks.
- [x] `firestore.rules` + `firebase-blueprint.json` + `firestore.emulator.test.ts`: Added `/users/{userId}/projects/{projectId}` rule block and chunk provenance/bounds/array-length validation; deployed `firestore.rules` cleanly (`npx eslint firestore.rules` = 0 issues) and verified against the real Firestore Emulator (`npm run test:emulator` — 6/6 integration suites).
- [x] `marketData.ts` + `archiveImporters.ts` + `tickArchive.ts` + `presets.ts` + `server.ts` + `AdminArchiveView.tsx` + `MarketDataView.tsx`: Added strict `TickQuoteProvenance` (`authentic_bid_ask`, `executed_trade_estimated_spread`, `ohlc_derived_estimated`, `synthetic_simulator`) across ingestion, columnar chunking, CSV/JSON exports, and UI badges; added server-side `POST /api/admin/archive/validate-csv` + `validateArchiveChunkRecord` enforcement, byte-budgeted chunk splitting (`750 KB`), daily partitioning, `BATCH_SIZE = 10` retries, per-batch manifest checkpointing, and missing-chunk warnings.

### Batch 6 — Hosted Auth UX, Per-User Dataset Persistence, Archive Inspector & Market Workflows
- [x] `AuthGate.tsx` + `firebase.ts` + `App.tsx`: Added exact `window.location.hostname` guidance on `auth/unauthorized-domain`, account-switch/sign-out button for unverified sessions, post-auth `testFirestoreConnection()` health checks, `?section=...` URL + `popstate` continuity across reloads, and non-silent `storageNotice` surfacing across archive streaming and strategy artifact loading.
- [x] `userDatasetStore.ts` + `App.tsx`: Added per-`uid` browser IndexedDB persistence (`mevo_user_datasets_<uid>`) for authenticated users' custom CSV uploads and live-synced market feeds with deterministic cloud-archive merging and explicit write-failure reporting.
- [x] `archiveManagement.ts` + `AdminArchiveView.tsx` + `firebase.ts`: Added archive search/asset/visibility/provenance filters, bulk CSV quote provenance selector + server validation warning/rejection surfacing, expandable Chunk & Coverage Inspector with inter-chunk gap detection, single-chunk removal (`deleteAdminArchiveChunk`), and one-click importer extension pre-fill.
- [x] `MarketDataView.tsx`: Added dataset search/asset-class/provenance filters, explicit CSV validation warning notices, active-window Normalized Ticks CSV / OHLC Bars CSV / JSON exports, and direct **Backtest** & **Optimise** workflow launch actions.

### Batch 7 — Cloud Dataset Persistence, CI Emulator Automation & Workflow Reliability
- [x] **Authoritative Private Cloud Datasets (`firestore.rules`, `firebase-blueprint.json`, `src/firebase.ts`, `src/types/quant.ts`)**: Persisted authenticated users' uploaded CSV and live-synced datasets in `/users/{uid}/datasets/{symbol}` + `/chunks/{chunkId}` using daily columnar compression, resumable checkpointed batches (`BATCH_SIZE = 10`), quota/partial-upload handling, cross-device auto-restoration on sign-in, full chunk + manifest deletion, and **strict owner-only Firestore rules with NO admin bypass**.
- [x] **IndexedDB Transaction & Failure Hardening (`src/utils/userDatasetStore.ts`, `src/utils/userDatasetStore.test.ts`)**: Awaited `tx.oncomplete` (never `req.onsuccess`), surfaced `tx.onabort`, `QuotaExceededError`, corrupt cached entries, and unavailable storage cleanly (`{ ok: false, errorCode }`), retaining IndexedDB strictly as a local cache alongside Cloud Firestore.
- [x] **CI Firestore Emulator Workflow (`package.json`, `bun.lock`, `.github/workflows/ci.yml`)**: Pinned `firebase-tools@^15.38.1` in `devDependencies`/`bun.lock` and added Temurin Java `21` + `npm run test:emulator` to CI.
- [x] **Navigation & Cross-Screen Continuity (`src/engine/navigation.ts`, `src/App.tsx`, `src/components/MarketDataView.tsx`)**: Added deterministic `pushState`/`replaceState` history sync preventing duplicate entries, enforcing admin gating on `popstate`, restoring strategy context when loading dashboard ledger results, adding date-window validation/Apply/Reset Bounds controls, displaying `cloud_persisted` / `browser_cached` / `session_only` / `shared_archive` / `synthetic_preset` badges, and ensuring explicit provenance & estimated/synthetic flags in all exports.

### Batch 8 — Final Data Integrity, SHA-256 Content Hashing, Cloud Data-Layer Emulator Suite & Bundle/CI Maintenance
- [x] **Stale Optional Chunk Field Removal (`src/firebase.ts`)**: Used `deleteField()` on `batch.update()` for omitted optional fields (`l`, `quoteProvenance`) in `saveUserCloudDataset()` and `saveAdminMarketArchiveBatch()`, preventing legacy last-price data from surviving chunk replacements.
- [x] **Replacement Manifest State & Non-Silent Discovery (`src/firebase.ts`)**: Removed silent `.catch(() => null)` chunk discovery fallback; discovery errors now abort before mutations while preserving existing data. Replacement uploads transition the manifest to `uploadComplete: false` with the new SHA-256 fingerprint and `plannedChunks` before writing chunks, delete orphaned stale chunks only after replacement commits verify, and restore `uploadComplete: true` strictly at final completion.
- [x] **Deterministic SHA-256 Dataset Fingerprinting (`src/engine/contentHash.ts`, `src/engine/marketData.ts`, `src/engine/contentHash.test.ts`, `src/App.tsx`)**: Replaced 16-hex hashing with deterministic 64-hex FIPS 180-4 SHA-256 fingerprints across normalized ticks and columnar cloud chunks, verified to differentiate datasets with identical symbols, counts, and endpoint timestamps when internal prices differ.
- [x] **Real Cloud Persistence Emulator Suite (`src/firebase.emulator.test.ts`, `package.json`)**: Added DI-backed integration tests invoking `saveUserCloudDataset()`, `loadUserCloudDatasets()`, `fetchUserCloudDatasetTicksWindow()`, and `deleteUserCloudDataset()` directly against the Firestore Emulator (`7/7` passed alongside `9/9` rule tests in `firestore.emulator.test.ts`).
- [x] **Bundle Splitting & CI Action Upgrades (`src/App.tsx`, `vite.config.ts`, `.github/workflows/ci.yml`)**: Lazy-loaded all 9 workspace section views, added Rolldown vendor `codeSplitting` groups (all chunks `< 500 kB`, entry `180.85 kB`), and upgraded `.github/workflows/ci.yml` actions to `checkout@v7`, `setup-node@v7`, `setup-bun@v2`, and `setup-java@v6`.

### Batch 9 — Application Workflow Completion & End-to-End Behavioral Verification
- [x] **Dashboard & Analytics Persistence (`DashboardView.tsx`, `AnalyticsView.tsx`, `mt5ReportSummary.ts`, `App.tsx`)**: Removed unpersisted login auto-seed backtests, removed hardcoded `EXACT_MT5_UPLOADED_REPORT` (`+$6,081.63`) benchmark fallback from Analytics (displaying an honest empty state until real records exist), scoped Dashboard optimisation KPIs via `doesOptimisationMatchContext`, eliminated hardcoded `10` / `5` recoveryFactor fallbacks and `1.2` spread heuristic, added completed-record switching in Analytics, and wired Top 10 / Archive navigation actions.
- [x] **Strategy Lab & Workspace Workflows (`StrategyLabView.tsx`, `WorkspaceView.tsx`, `App.tsx`)**: Connected Workspace saved-strategy + preset-template selectors, synced parameter edits across Workspace and Strategy Lab, added dirty-edit tracking and two-step confirmed delete with Firestore rollback, removed unnecessary write-on-select calls, validated empty imports, enforced `validateBacktestInputs`, and blocked silent synthetic tick fallback on non-synthetic datasets.
- [x] **Optimisation, Exports & Market Workflow (`OptimisationView.tsx`, `MarketDataView.tsx`, `backtestEngine.ts`, `reportExports.ts`, `quant.ts`)**: Added full traceability metadata (`strategyId`, `strategyName`, `symbol`, `timeframe`, `dateFrom`, `dateTo`, `provider`, `provenanceType`, `isSyntheticData`, `datasetFingerprint`, `createdAt`) to `OptimisationSearchSummary`, fixed `autoRunTrigger` effect dependencies, upgraded CSV & JSON exports across backtests and optimisations with dataset provenance and deferred URL revocation (`downloadTextFile`), disconnected live market feed triggers from UI, and reset complete session state on sign-out.
- [x] **Behavioral Workflow Test Suite (`src/engine/workflows.test.ts`, `package.json`)**: Added end-to-end automated behavioral tests for Strategy Lab `.mq5`/`.pine`/`.set`, non-synthetic validation & CSV backtests, traced Optimisation & Dashboard scoping, zero-drawdown Analytics honesty, formula-safe CSV/JSON exports, and navigation/admin isolation (`npm test`: `90/90` passed).

### Batch 10 — Major Upgrade: Interactive Backtesting Loop & Optimisation Workspace (`InteractiveWorkspaceView.tsx`)
- [x] **Section A — AI Assistant Panel**: Real-time telemetry on loop state (`running`, `paused`, `completed`, `cancelled`, `failed`, `exhausted`), pass progress tracking, config fingerprint traceability (`configFingerprint`), and stale result warnings.
- [x] **Section B — Main Chart Panel**: Interactive switchable view between high-performance equity curves with drawdown sub-panes and candlestick price + trade annotation charts.
- [x] **Section C — Symbols & Dataset Watchlist**: Compact dataset watchlist with validation status, date bounds, data quality scores, and provenance badges.
- [x] **Section D — Backtest Results & Optimisation Passes**: Comprehensive results table ranking passes by profit-to-drawdown ratio, trade stats, parameter application, and CSV export.
- [x] **Manual & Automated Test-Harness Loop**: Functional manual configuration with stale result detection and AbortController-driven async loop execution, pause, resume, and cancellation.

### Batch 11 — Complete Optimisation Workspace Upgrade & Retired Legacy Fixed Limits
- [x] **Retire Fixed 2,000–10,000 Run Limits (`App.tsx`, `DashboardView.tsx`, `WorkspaceView.tsx`, `InteractiveWorkspaceView.tsx`)**: Deleted legacy `src/components/OptimisationView.tsx`, removed `PASS_BUDGET_PRESETS`, `onRunMultiThousandTests`, and `/ 2,000+` denominators/bars, replacing them with space-driven Testing Loop run caps bounded by `TESTING_LOOP_SAFETY_CAP` (`50,000`).
- [x] **Central Testing Loop, Checkpoints & Traceability (`src/engine/testingLoop.ts`, `src/engine/backtestEngine.ts`, `src/engine/tickArchive.ts`, `src/engine/reportExports.ts`)**: Added strict configuration-space validation, deterministic `configFingerprint` deduplication, cooperative `shouldPause`/`shouldCancel` checkpointing (`TestingLoopCheckpoint`) surviving cloud compaction, honest `completed` vs `exhausted` separation, and per-run traceability (`testRunId`, `configId`, `configFingerprint`, `datasetId`, `datasetVersion`, `executedAtUtc`, `status`, `appVersion`).
- [x] **Workspace Theme, Manual Mode & Honest Sync (`InteractiveWorkspaceView.tsx`, `workspaceHelpers.ts`, `DailyWeekdayCharts.tsx`, `SparklineSvg.tsx`, `src/index.css`)**: Applied Mevo purple/violet dark-glass theme, cleared stale `Pass #...` badges on manual runs, added Manual Mode delta comparison + rollback (`computeManualComparisonDelta`), synchronized `Full Window | In-Sample | Out of Sample` across charts/KPIs/logs, and removed fabricated prices from unhydrated Watchlist items.
- [x] **Regression & Loop Integration Suite (`src/engine/testingLoop.test.ts`, `workspaceHelpers.test.ts`, `workflows.test.ts`)**: Verified legacy retirement guard, configuration validation, Pause -> Resume checkpointing without duplicate configs across Grid & Genetic modes, non-synthetic empty-tick rejection, Watchlist hydration honesty, and CSV/JSON traceability columns.

---

## 3. External Connections Awaiting User Configuration / Hardware Pairing

These modules have complete server/client contracts and UI status badges, and cleanly report disconnected/unconfigured states until credentials or hardware are supplied:
1. **Local Windows 10 MT5 Agent (`MT5_AGENT_PAIRING_SECRET` + `mevo-mt5-agent.mjs`)**: Required because cloud Linux hosting cannot execute Windows `terminal64.exe` on the user's PC.
2. **OpenAI Supervisor Mode B (`OPENAI_API_KEY`)**: Server secret only. Mode A manual ChatGPT review works without any key.
3. **Gemini Combination Director (`GEMINI_API_KEY`)**: Server secret only when enabled in server Secrets (`server.ts`); Genetic, Monte Carlo, and Grid sweeps work without any key.
4. **Institutional Historical Broker Tick Vendor (`historical_tick_provider`)**: Interface contract ready; authentic Bid/Ask CSV upload and Admin Dukascopy/Binance archive importers work without any paid subscription (live feed sync remains disconnected in Research Lab mode).
5. **Firebase Hosted Console & Quota Configuration**:
   - **Authorized Domains**: Both `ais-dev-...` and `ais-pre-...` preview/shared hostnames must be added under Firebase Console -> Authentication -> Settings -> Authorized domains for Google Sign-In popups to work in the hosted browser.
   - **Firestore Plan & Optional Admin SDK Service Account**: Current client-SDK + ID-token verification (`verifyIdToken`) runs without a private service-account JSON key; scaling shared tick archives across multi-year history requires Blaze quota beyond Spark's 1 GiB / 20k writes/day tier, and adding future server-side Admin SDK Firestore writes would require `GOOGLE_APPLICATION_CREDENTIALS` / IAM permissions.

---

## 4. Remaining Verification Items Before Declaring Production Complete

1. **Interactive Hosted Google Sign-In & Cross-Device Restoration Acceptance Test (Unverified Live):** Sign in manually via Google popup on both the `ais-dev-...` and `ais-pre-...` URLs as `blacquebeat@gmail.com` (admin) and a standard verified Google account (ordinary trader) to confirm Firebase Console Authorized Domains, live private dataset restoration across browsers/devices, and live admin exclusion.
2. **Deployed Container `.data/` Durability Verification:** Verify whether the deployed Cloud Run container mounts persistent disk storage across container restarts/redeploys for local fallback JSON logs.
3. **External Hardware & Key Acceptance Tests:** Execute one end-to-end live paired Windows 10 `terminal64.exe` backtest via `mevo-mt5-agent.mjs` and verify Mode B OpenAI / Gemini API calls once user credentials are provisioned.
4. **GitHub Push Sync:** Because this container environment lacks a `.git` repository directory, commit and push the Batch 9 workspace changes to `https://github.com/kolelas/Mevo-EA-Test-Bench` via your synced local/exported repo.



