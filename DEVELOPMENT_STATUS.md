# MEVO QUANT LAB — CLOUD-FIRST REMEDIATION & INTEGRATION STATUS

**Primary Builder:** Gemini  
**Independent Supervisor:** ChatGPT (Mode A: Manual Review Package / Mode B: OpenAI API Adapter)  
**Quantitative Authority:** Agent 6 — Quantitative Researcher  
**Runtime Environment:** Hosted Cloud Web Container (Linux) + Firebase Auth & Cloud Firestore (`hardy-handbook-tmn89`)  
**Last Updated:** 2026-12-03 (Batch 7 — Authoritative Private Cloud Datasets, IndexedDB Hardening, CI Emulator Suite & Navigation Continuity)  

---

## A. VERIFIED WORKING NOW (HOSTED CLOUD & LOCAL EMULATOR)

These capabilities are verified by deterministic TypeScript unit/integration tests (`npm test`) and real Firestore Emulator rule verification (`npm run test:emulator`):

1. **Firebase Auth, Workspace Isolation & Security Rules (`firestore.rules`, `src/firebase.ts`, `firestore.emulator.test.ts`)**
   - Real `firestore.rules` deployed to database `ai-studio-mevoquantlab-df76e57b-e622-4745-8014-b40e6f078851`, linted cleanly (`npx eslint firestore.rules`), and tested against the real Firebase Firestore Emulator (`@firebase/rules-unit-testing@^6.0.0`, **9/9 integration tests passed**).
   - Verified enforcement: unauthenticated access denied; unverified emails and spoofed admin claims (`email_verified: false`) rejected; self-assigned admin role escalation and client timestamp forgery blocked; Master-Gated private workspaces (`/users/{uid}/strategies`, `/users/{uid}/projects`, `/users/{uid}/backtests`, `/users/{uid}/optimisations`) strictly isolated per owner; private user datasets (`/users/{uid}/datasets/{symbol}` + `/chunks/{chunkId}`) strictly owner-isolated with **verified admin access explicitly denied**; ordinary traders can read only `published == true` archives and are blocked from draft archives, `admin_config`, `supervisor_logs`, and all archive mutations.
   - Index-free workspace queries (`where('ownerId', '==', uid)` + deterministic in-memory descending sort) prevent silent missing-composite-index failures.
   - Authoritative personal dataset persistence in private Cloud Firestore (`/users/{uid}/datasets/{symbol}` + `/chunks/{chunkId}`) with daily columnar chunking, checkpointed resume (`uploadComplete`), cross-device auto-restoration on sign-in, safe full chunk + manifest deletion, and hardened IndexedDB local caching (`tx.oncomplete` strict resolution, `tx.onabort` / `QuotaExceededError` / corrupt record detection).
   - Workspace project configuration (`UserProjectConfigRecord` at `users/{uid}/projects/default`), backtest/strategy/optimisation histories, duplicate-free `?section=...` browser Back/Forward continuity (`syncBrowserSectionHistory` + `popstate` + `replaceState` admin redirect gating), and post-auth `testFirestoreConnection()` health checks restore automatically on sign-in and surface non-silent `storageNotice` alerts on failure.
   - `AuthGate` surfaces exact `window.location.hostname` troubleshooting instructions for `auth/unauthorized-domain` and provides a direct sign-out/account-switch escape button when an unverified Google account is active.

2. **Historical Market Data Provenance, Archive Management & Export Workflows (`src/engine/marketData.ts`, `src/engine/archiveManagement.ts`, `src/components/AdminArchiveView.tsx`, `src/components/MarketDataView.tsx`)**
   - Strict `TickQuoteProvenance` preserved from ingestion through Firestore columnar chunking, retrieval, UI badges, and CSV/JSON exports (`quote_provenance` / `quoteProvenance`):
     - `authentic_bid_ask` — Authentic L1 Bid/Ask broker CSVs & Dukascopy `.bi5` archives.
     - `executed_trade_estimated_spread` — Binance Vision `aggTrades` (preserves optional `last` prices `l` and warns explicitly that Bid/Ask quotes carry an estimated spread).
     - `ohlc_derived_estimated` — Binance Spot live OHLC-synthesized ticks (never mislabeled as authentic broker quotes).
     - `synthetic_simulator` — Built-in sandbox presets (`presets.ts`).
   - Explicit warning surfaced whenever an uploaded CSV has `Ask == Bid` across all accepted ticks (zero-spread feed).
   - Monotonic deduplication across chunks, `missingChunks` tracking in `fetchMarketArchiveTicksWindow`, `750 KB` byte-budgeted chunk splitting under Firestore's 1 MiB document ceiling, daily chunk-ID partitioning, `BATCH_SIZE = 10` writes with transient retry backoff, and per-batch manifest checkpointing.
   - Server-side chunk validation enforced both on Express (`POST /api/admin/archive/validate-csv` and `POST /api/admin/archive/import-batch` via `validateArchiveChunkRecord`) and in `firestore.rules` (array lengths matching `count`, positive Bid, `Ask >= Bid`, `t[0] >= fromUtc`, `t[last] <= toUtc`, `t[last] >= t[0]`, valid `quoteProvenance`).
   - `AdminArchiveView` provides search & asset/visibility/provenance filters, selectable bulk CSV provenance + surfaced server validation warnings, expandable per-archive Chunk & Coverage Gap inspection (`computeChunkCoverageGaps`), individual chunk deletion (`deleteAdminArchiveChunk`), and one-click importer extension pre-fill.
   - `MarketDataView` provides dataset search & asset/provenance filters, explicit CSV validation warning notices, active-window Normalized Ticks CSV / OHLC Bars CSV / JSON exports, and direct **Backtest** / **Optimise** launch navigation.

3. **Deterministic Strategy Backtesting, Agent 6 Statistics, Monte Carlo & Walk-Forward (`src/engine/*`)**
   - Pine Script v5 subset verification (`auditPineCompatibility()`), MQL5 EA input parsing (`mql5Parser.ts`), realistic FX/Metals/Crypto/Index contract & rollover/stop-out simulation, equal-spaced Sharpe/Sortino/CAGR-Calmar/HAC t-stats, CSCV PBO, Bailey & López de Prado DSR, causal expanding regimes, 7-mode Monte Carlo, chronological Walk-Forward + untouched holdout, MT5 HTML reconciled deal parsing, and SHA-256-bound Mode A Supervisor verification.

4. **Server Security & Payload Guards (`server.ts`)**
   - Admin-gated Express archive endpoints verify Firebase Auth ID tokens (`verifyIdToken` for `blacquebeat@gmail.com` with `email_verified: true`) plus route-level rate limiting and `<= 5 MB` upload limits (`<= 3.5 MB` newline-safe client slicing for bulk CSV validation).

---

## B. HOSTED CONFIGURATION REQUIREMENTS & HONEST LIMITATIONS

1. **Hosted Google Sign-In (`Authorized Domains`)**
   - Client popup authentication (`signInWithPopup`) requires both `ais-dev-qfx4adije6kvwtdehvy4dg-560806435055.europe-west2.run.app` and `ais-pre-qfx4adije6kvwtdehvy4dg-560806435055.europe-west2.run.app` to be registered under **Firebase Console -> Authentication -> Settings -> Authorized domains**.
   - Interactive Google OAuth consent cannot be automated in headless browser checks without an authenticated Google account session; live popup sign-in and cross-browser persistence in the hosted `.run.app` origins require interactive verification by the admin and an ordinary user.

2. **Firebase Admin SDK / Service Account Scope & Storage Quota**
   - Current backend endpoints use `firebase-admin/auth` solely for `verifyIdToken` verification, which operates against Firebase public JWKS certificates with `FIREBASE_PROJECT_ID` (`hardy-handbook-tmn89`) and does **not** require a private service-account JSON key file.
   - If future background server jobs need `firebase-admin/firestore` direct database writes, a service-account credential (`GOOGLE_APPLICATION_CREDENTIALS`) with IAM `roles/datastore.user` will be required.
   - Cloud storage capacity for `market_archive_chunks` depends on the Firebase project billing plan (Spark free tier enforces 1 GiB storage / 20k writes/day; Blaze pay-as-you-go removes Spark storage caps).

3. **Prepared Disconnected External Integrations**
   - **Windows MetaTrader 5 Local Agent (`GET /api/mt5/status`, `POST /api/mt5/execute`)**: Remains `not_performed` / `NOT CONNECTED` on Linux cloud until paired with an outbound Windows 10 agent (`mevo-mt5-agent.mjs` + `MT5_AGENT_PAIRING_SECRET`).
   - **OpenAI Mode B (`OPENAI_API_KEY`) & Gemini Combination Director (`GEMINI_API_KEY`)**: Server-side optional features; Mode A supervision and Genetic/Grid/Monte Carlo sweeps operate without keys.

---

## C. AUTOMATED VERIFICATION SUMMARY

- `npm run lint` (`tsc --noEmit`) — **0 errors**
- `npx eslint firestore.rules` — **0 warnings / 0 errors**
- `npm test` — **82/82 unit & HTTP integration tests passed** (`engine.test.ts`, `quantFoundation.test.ts`, `qaHardening.test.ts`, `archiveAndTickEngine.test.ts`, `navigation.test.ts`, `userDatasetStore.test.ts`, `firestore.rules.test.ts`, `serverIntegration.test.ts`)
- `npm run test:emulator` — **9/9 real Firebase Firestore Emulator rule tests passed** (`firestore.emulator.test.ts`, also configured with Java 21 in `.github/workflows/ci.yml`)
- `npm run build` (`vite build`) — **clean production bundle**
- Headless Playwright verification (`playwright-cli`) against running `http://localhost:3000` — verified clean desktop (`1440x900`) & mobile (`390x844`) rendering, AuthGate UI, admin route URL/redirect gating, and zero console/runtime errors.

