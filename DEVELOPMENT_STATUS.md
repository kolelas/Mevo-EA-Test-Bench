# MEVO QUANT LAB — CLOUD-FIRST REMEDIATION & INTEGRATION STATUS

**Primary Builder:** Gemini  
**Independent Supervisor:** ChatGPT (Mode A: Manual Review Package / Mode B: OpenAI API Adapter)  
**Quantitative Authority:** Agent 6 — Quantitative Researcher  
**Runtime Environment:** Hosted Cloud Web Container (Linux) + Firebase Auth & Cloud Firestore (`hardy-handbook-tmn89`)  
**Last Updated:** 2026-12-04 (Batch 9 — Application Workflow Completion, Traceability, Validation & End-to-End Behavioral Verification)  

---

## A. VERIFIED WORKING NOW (LOCAL UNIT/INTEGRATION & FIRESTORE EMULATOR)

These capabilities are verified by deterministic TypeScript unit/integration tests (`npm test`), real Firebase Firestore Emulator tests (`npm run test:emulator`), and production Vite compilation (`npm run build`):

1. **Private Cloud Dataset Integrity & Real Data-Layer Emulator Coverage (`src/firebase.ts`, `src/engine/contentHash.ts`, `src/firebase.emulator.test.ts`)**
   - **Stale Optional Chunk Field Removal:** `saveUserCloudDataset()` (and `saveAdminMarketArchiveBatch()`) explicitly pass `deleteField()` for omitted optional fields (`l`, `quoteProvenance`) during `batch.update()`, preventing old last-price arrays from lingering when a chunk with trade-derived `l` prices is replaced by a Bid/Ask-only dataset.
   - **Replacement Manifest State & Safe Resume:** Before modifying chunks for a new upload or replacing an existing completed dataset, `saveUserCloudDataset()` transitions the manifest to `uploadComplete: false` with the new SHA-256 fingerprint and `plannedChunks` count, checkpoints progress honestly on interruptions, and flips `uploadComplete: true` only after every planned chunk is verified and committed.
   - **Non-Silent Chunk Discovery & Post-Commit Stale Cleanup:** Existing chunk enumeration (`getDocs` on `/users/{uid}/datasets/{symbol}/chunks`) no longer swallows failures into `null`. Discovery errors abort immediately before any manifest or chunk mutations and return an explicit error while keeping existing cloud data intact; orphaned stale chunks are removed only after replacement chunks commit and verify.
   - **Deterministic SHA-256 Content Fingerprints:** `computeTicksFingerprint()` and `computeCloudChunksSha256()` compute synchronous FIPS 180-4 SHA-256 digests (`64`-hex chars) across normalized tick content rather than symbol/count/endpoints, verified in `src/engine/contentHash.test.ts` to distinguish datasets with identical symbols, counts, and endpoints when internal prices or volumes differ.
   - **Real Data-Layer Emulator Integration Tests (`src/firebase.emulator.test.ts`):** Invokes the actual production `saveUserCloudDataset()`, `loadUserCloudDatasets()`, `fetchUserCloudDatasetTicksWindow()`, and `deleteUserCloudDataset()` implementations directly against the Firebase Firestore Emulator (`7/7` tests passed), covering multi-chunk batch uploads, exact tick reconstruction, batch interruption & resume, replacement transition & recovery, discovery-failure preservation, stale chunk cleanup, `l` field deletion regression, full manifest + chunk deletion, and cross-user + admin privacy denial.

2. **Firebase Auth, Workspace Isolation & Security Rules (`firestore.rules`, `firestore.emulator.test.ts`)**
   - `firestore.rules` linted cleanly (`npx eslint firestore.rules`, 0 errors) and verified against the Firebase Firestore Emulator (`9/9` security rule tests passed).
   - Verified enforcement: unauthenticated access denied; unverified emails and spoofed admin claims (`email_verified: false`) rejected; self-assigned admin role escalation and client timestamp forgery blocked; Master-Gated private workspaces (`/users/{uid}/strategies`, `/users/{uid}/projects`, `/users/{uid}/backtests`, `/users/{uid}/optimisations`) strictly isolated per owner; private user datasets (`/users/{uid}/datasets/{symbol}` + `/chunks/{chunkId}`) strictly owner-isolated with **verified admin access explicitly denied**; ordinary traders read only `published == true` shared archives.

3. **IndexedDB Local Cache, Bundle Splitting & CI Maintenance (`src/utils/userDatasetStore.ts`, `src/App.tsx`, `vite.config.ts`, `.github/workflows/ci.yml`)**
   - Hardened per-`uid` IndexedDB cache (`tx.oncomplete`, `tx.onabort`, `QuotaExceededError`, corrupt record handling) tested with `fake-indexeddb` / mock transaction suites (`userDatasetStore.test.ts`).
   - Lazy-loaded all 9 workspace sections (`React.lazy` + `Suspense`) in `src/App.tsx` and configured Rolldown `output.codeSplitting` vendor groups in `vite.config.ts`, reducing the initial entry chunk from `1,762.09 kB` to `180.85 kB` and bringing every emitted JS chunk below `500 kB` (`firebase-firestore` `495.80 kB`) without raising `chunkSizeWarningLimit`.
   - Upgraded `.github/workflows/ci.yml` to maintained Node 24-compatible action majors (`actions/checkout@v7`, `actions/setup-node@v7`, `oven-sh/setup-bun@v2`, `actions/setup-java@v6`) running both `firestore.emulator.test.ts` and `src/firebase.emulator.test.ts` sequentially via `npm run test:emulator`.

4. **Connected Application Workflows (Batch 9 — `src/App.tsx`, `src/engine/reportExports.ts`, `src/components/*`, `src/engine/workflows.test.ts`)**
   - **Implemented & Automated-Tested (`workflows.test.ts`):** Honest empty states and persisted-record scoping across Dashboard & Analytics (removed unpersisted auto-seed, removed hardcoded `+$6,081.63` report and hardcoded `5`/`10` recoveryFactor fallbacks), saved-strategy + preset selectors in Workspace, `validateBacktestInputs` enforcement blocking empty non-synthetic runs, full traceability metadata in `OptimisationSearchSummary` and CSV/JSON exports with formula-injection protection, dirty-edit / confirmed-delete rollback in Strategy Lab, live-feed disconnection in `MarketDataView`, and full user-state reset on sign-out.
   - **Quantitative Engines & Server Security (`src/engine/*`, `server.ts`, `src/engine/serverIntegration.test.ts`):** Verified deterministic Pine Script v5 subset (`ta.supertrend`, `ta.stoch`, `ta.dmi`, `ta.ema`, `ta.sma`, `ta.bb`, `ta.macd`), MQL5 parser, contract/rollover simulation, Agent 6 statistics, Monte Carlo, Walk-Forward, Mode A Supervisor SHA-256 package binding, and Express API RBAC / payload validation.

---

## B. REMAINING RISKS & MANUAL HOSTED ACCEPTANCE REQUIREMENTS

1. **Hosted Firebase Authentication & Cross-Device Restoration (NOT YET TESTED LIVE):**
   - Live hosted `signInWithPopup` Google authentication, Firebase Console **Authorized domains** enforcement, and interactive multi-browser / cross-device dataset restoration against the deployed Firebase project (`hardy-handbook-tmn89`, database `ai-studio-mevoquantlab-df76e57b-e622-4745-8014-b40e6f078851`) have **not** been tested interactively in this automated environment.
   - **Required Manual Acceptance:** Register both hosted `.run.app` origins under Firebase Console -> Authentication -> Settings -> Authorized domains, then manually sign in as `blacquebeat@gmail.com` (admin) and a second verified non-admin Google account to verify live OAuth popup login, cross-device private dataset sync, and admin access isolation.
2. **Firestore Quota & Local `.data/` Persistence Risks:**
   - Spark free-tier limits (1 GiB storage / 20k daily writes) remain an operational ceiling for multi-year tick archives or frequent bulk user uploads until upgraded to Blaze.
   - When unauthenticated/fallback routes write to `.data/*.json`, container restarts without a persistent volume mount will reset local fallback files.
3. **Disconnected External Integrations:**
   - Windows MT5 Local Agent (`mevo-mt5-agent.mjs` + `MT5_AGENT_PAIRING_SECRET`), OpenAI Supervisor Mode B (`OPENAI_API_KEY`), Gemini Combination Director (`GEMINI_API_KEY`), and live market data feeds remain disconnected until user credentials / hardware pairing are supplied.
4. **GitHub Repository Sync Limitation in Container:**
   - This AI Studio execution workspace does not include a `.git` repository directory, so committing and pushing Batch 9 changes directly to `https://github.com/kolelas/Mevo-EA-Test-Bench` must be performed from the synced git checkout / export pipeline.

---

## C. BATCH 11 — COMPLETE OPTIMISATION WORKSPACE & TESTING LOOP (`src/components/InteractiveWorkspaceView.tsx`, `src/engine/testingLoop.ts`)

1. **Retired Fixed-Run Mechanism & Deleted Legacy View:** Removed legacy fixed `2,000+` / `10,000` run presets, `PASS_BUDGET_PRESETS`, `onRunMultiThousandTests`, `/ 2,000+` KPI denominators, and unused `src/components/OptimisationView.tsx`. All configuration testing now flows through the central space-driven Testing Loop.
2. **Central Testing Loop Architecture & Traceability (`src/engine/testingLoop.ts`, `src/engine/backtestEngine.ts`, `src/engine/reportExports.ts`):**
   - Validates compiled strategy status, enabled tunable axes, bounds (`end >= start`, `step > 0`), non-empty configuration spaces, non-synthetic empty-tick guards, and bounded resource ceilings (`TESTING_LOOP_SAFETY_CAP = 50,000`).
   - Enforces deterministic `configFingerprint` deduplication and full traceability (`testRunId`, `configId`, `configFingerprint`, `datasetId`, `datasetVersion`, `executedAtUtc`, `status`, `appVersion`) across runs, cloud checkpoint compaction (`compactOptimisationForCloud`), and CSV/JSON exports.
   - Supports genuine cooperative `Pause -> Resume -> Exhausted/Completed` checkpointing across Grid (`slow_complete`), Genetic, Monte Carlo, and Gemini AI searches (`TestingLoopCheckpoint`), cleanly separating `completed` (run cap finished cleanly with untested combinations remaining) from `exhausted` (`remainingCombinations === 0`), `paused`, `cancelled`, and `failed`.
3. **Interactive Workspace 4-Section Design, Purple/Violet Theme & Manual Mode Parity:**
   - **Section A — Testing Loop & Plan Assistant:** Mevo Quant Lab purple/violet dark-glass theme, live status (`IDLE`, `RUNNING`, `PAUSING...`, `PAUSED`, `RESUMING...`, `DONE`, `EXHAUSTED`, `CANCELLED`, `FAILED`), checkpoint resume/reset controls, IS/OOS score ring, split sparkline with violet divider, and explicitly labeled untested Gemini AI Hypothesis card.
   - **Section B — Main Chart & Manual Mode:** Clears selected optimisation pass badges on manual runs, displays compact Manual Delta comparison (`computeManualComparisonDelta`) with `Restore Previous`, synchronizes `Full Window | In-Sample | Out of Sample` across D3 Equity, 5 KPI cards, Daily P&L, Weekday Performance, Candlestick, and Trades Log, plus `Reset Draft` & `Recalculate` controls when stale.
   - **Section C — Symbols Watchlist:** Searchable, filterable instrument watchlist (`All`, `Archives`, `Cloud`, `Synth`) using `buildWatchlistSparkline` to report `--` + `Needs Sync`/`Incomplete` honestly when unhydrated non-synthetic ticks are absent.
   - **Section D — Results & Monte Carlo:** Strategies table, Trades Log, and Monte Carlo robustness panel with CSV/JSON/MT5 `.set` exports.
4. **Verification Boundary Note:** `.git` directory is absent in the execution container (git commits/pushes must run from the synced checkout); live hosted Google OAuth popup sign-in, cross-device Firestore sync, and physical Windows `terminal64.exe` pairing remain hosted-unverified outside unit/emulator/local Chromium checks.

