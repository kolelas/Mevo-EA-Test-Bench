# Security Summary

**Reviewed Files**: 9 (`server.ts`, `src/engine/backtestEngine.ts`, `src/engine/marketData.ts`, `src/engine/indicators.ts`, `src/engine/mt5Bridge.ts`, `src/engine/mt5ReportSummary.ts`, `src/types/quant.ts`, `src/components/MarketDataView.tsx`, `src/components/AnalyticsView.tsx`)  
**Issues Resolved**: 3  
**Dependency Audit (`bun audit` against `bun.lock`)**: 0 advisories across 330 scanned packages.

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| CSV Formula Injection & Quoting | `src/engine/backtestEngine.ts` | 2328 | Exported CSV trade text columns (`id`, `exitReason`, timestamps) were joined directly without RFC 4180 quoting or spreadsheet formula-prefix neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`). | Medium | Fixed | Added `escapeCsvCell()` to prefix non-numeric formula characters with `'` and quote/escape fields containing commas, quotes, or newlines. |
| Unescaped HTML Report Interpolation | `src/engine/backtestEngine.ts` | 2344 | `exportReportHtml()` interpolated strategy names, symbols, engine labels, provider names, trade IDs, and exit reasons directly into raw HTML. | High | Fixed | Added `escapeHtml()` to encode `&`, `<`, `>`, `"`, and `'` across all untrusted string fields before rendering the downloadable HTML report. |
| Permissive API Payload Validation & Uncaught Parser Exceptions | `server.ts` | 445 | `/api/backtests` lacked ID format and `config` structure checks, and `/api/mt5/parse-report` & `/api/data/parse-csv` coerced non-strings via `String(...)` without `try/catch` guards. | Medium | Fixed | Enforced strict ID regex (`[a-zA-Z0-9._-]{1,80}`), `config` object/engine schema checks, `typeof === 'string'` type checks, and `try/catch` 422 error responses. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Secrets | `server.ts`, `.env.example` | `GEMINI_API_KEY`, `OPENAI_API_KEY`, and `MT5_AGENT_PAIRING_SECRET` remain strictly server-side in `process.env` and are redacted in error messages (`sanitizeServerError`). |
| Path Traversal & Sandbox Confinement | `server.ts` | `resolveSandboxedPath()` resolves targets under `MT5_SANDBOX_DIR` and enforces `full.startsWith(resolvedRoot + path.sep)` before writing `.mq5`/`.set`/`.ini` files. |
| MQL5 DLL Execution Block | `server.ts` | `/api/mt5/execute` rejects any EA containing `#import "*.dll"` with HTTP `400` and enforces SHA-256 parity between client and server payloads. |
| Cross-Instrument Proxy Prevention | `server.ts` | `/api/market/live-klines` allowlists only direct spot pairs (`BTCUSDT`, `ETHUSDT`) and returns HTTP `400` for disallowed symbols (`EURUSD`, `XAUUSD`). |
| Destructive Ledger Protection | `server.ts` | Bulk `DELETE /api/backtests` requires `X-Confirm-Destructive: true`, while single-item deletes validate `[a-zA-Z0-9._-]{1,80}`. |
| React Rendering Safety | `src/components/*.tsx` | UI components use standard React JSX text interpolation without `dangerouslySetInnerHTML`, `innerHTML`, or dynamic script injection. |

---

## PoC Verification

### 1. Unescaped HTML Interpolation in Strategy Report Exports
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Site Scripting in downloadable HTML reports |
| Impact | High |
| Affected File | `src/engine/backtestEngine.ts:2344` |
| Test Scenario | Imported strategy named `<script>alert("xss")</script>` with provider `<img src=x onerror=alert(2)>` and trade ID `+SUM(1,1)<img src=x onerror=alert(1)>` passed to `exportReportHtml(result)`. |

#### How It Was Fixed
Added an `escapeHtml()` helper in `src/engine/backtestEngine.ts` that encodes `&`, `<`, `>`, `"`, and `'` into safe HTML entities on every dynamic string (`strategyName`, `symbol`, `engineVersion`, `timeframe`, `modeLabel`, `provider`, `trade.id`, `direction`, `entryIso`, `exitIso`, `exitReason`).

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Imported EA/CSV metadata enters `exportReportHtml(result)` via `result.config.strategyName`, `result.dataQuality.provider`, and `result.trades[].id` | Untrusted strings enter report builder |
| 2 | `escapeHtml()` processes every string slot at `src/engine/backtestEngine.ts:2383-2428` | `<`, `>`, and quotes convert to `&lt;`, `&gt;`, `&quot;`, `&#39;` |
| 3 | Output HTML string verified in `src/engine/qaHardening.test.ts` | **Handled Safely** — raw `<script>`, `<svg>`, and `<img>` tags are absent from output |

#### Conclusion
**Fix Verified** — Malicious HTML or script payloads imported from third-party strategy files or CSV feeds cannot execute when opening exported HTML reports.

---

### 2. CSV Formula Injection in Trade Ledger Exports
#### Summary
| Field | Value |
|---|---|
| Issue Type | Spreadsheet Formula Injection |
| Impact | Medium |
| Affected File | `src/engine/backtestEngine.ts:2328` |
| Test Scenario | Trade IDs `=cmd\|' /C calc'!A0` and `+SUM(1,1)<img src=x onerror=alert(1)>` passed to `exportReportCsv(result)`. |

#### How It Was Fixed
Added `escapeCsvCell()` implementing RFC 4180 comma/quote escaping alongside OWASP-recommended single-quote (`'`) prefix neutralization for string cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Crafted trade ID enters `exportReportCsv(result)` | String reaches CSV serialization |
| 2 | `escapeCsvCell(t.id)` matches `/^[=+\-@\t\r]/` and checks RFC 4180 delimiters | Prepends `'` and wraps comma-containing cells in quotes (`"'+SUM(1,1)..."`) |
| 3 | Numeric PnL columns remain clean numeric literals while formula strings are neutralized | **Handled Safely** |

#### Conclusion
**Fix Verified** — Spreadsheet software treats neutralized string fields as literal text rather than executable formulas.

---

### 3. Permissive Upload & Backtest Storage Validation in Express Backend
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Type/Schema Validation on HTTP API Endpoints |
| Impact | Medium |
| Affected File | `server.ts:445-533` |
| Test Scenario | `POST /api/backtests` with `{ id: "../escape", config: { symbol: "" } }`, `POST /api/data/parse-csv` with `{ csv: { notAString: true } }`, and `POST /api/mt5/parse-report` with `{ html: 42 }`. |

#### How It Was Fixed
Added strict regex (`^[a-zA-Z0-9._-]{1,80}$`) and `config` schema validation on `POST /api/backtests`, explicit `typeof === 'string'` type checks on CSV and HTML upload payloads, and `try/catch` handlers returning sanitized HTTP `422` errors if parser exceptions occur.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Malformed payloads arrive at `/api/backtests`, `/api/data/parse-csv`, or `/api/mt5/parse-report` | Entered route validator |
| 2 | Strict regex/schema guard at `server.ts:449-461` or `typeof !== 'string'` check at `server.ts:480` / `server.ts:504` rejects input | Immediately returns HTTP `400` JSON error before touching storage or parsers |
| 3 | Live HTTP integration assertions verified in `src/engine/serverIntegration.test.ts` | **Handled Safely** |

#### Conclusion
**Fix Verified** — Malformed IDs, invalid backtest objects, and non-string upload payloads are cleanly rejected with HTTP `400` without crashing or corrupting state.

---

## Batch 12.6.6 — Firestore Governance Security, Idempotency & Data-Integrity Remediation

### Summary of Hardened Controls
| Finding | File(s) | Status | How It Was Fixed |
|---|---|---|---|
| HIGH-01 Concurrent Overflow Recovery | `src/firebase.ts` | Fixed | Replaced write-batch cleanup in `recoverPendingEvaluationProfileSupersessions` with transactional `supersedePublishedVersionSliceTx`, reading parent & version documents before mutating `'published'` priors and skipping the live `versionId`. |
| HIGH-02 Submission-Scoped Idempotency Key | `src/utils/propGovernanceClient.ts`, `src/utils/propGovernanceStore.ts`, `src/components/AdminEvaluationView.tsx` | Fixed | Added `createAdminEditorSubmissionCoordinator` + `createAdminSubmissionSignature`, synchronous `editorSubmittingRef` double-submit lock in `AdminEvaluationView.tsx`, and `LocalIdempotencyRecord` conflict detection in `saveLocalEvaluationProfile`. |
| MED-HIGH-01 Canonical Fingerprint & Injective Audit IDs | `src/firebase.ts` | Fixed | Included `adminUid`, `mode`, `nextStatus`, `changeSummary`, `adminNotes`, normalized `effectiveDateUtc`, `requestId`, `expectedPreviousVersion`, `targetVersion`, and full normalized profile in `operationFingerprint`; added `resolveAuditLogIdForIdempotencyKey` SHA-256 fallback for `audit_`/`h_`-prefixed and `>122`-char keys; verified replay parent/version/core parity. |
| MED-01 Request Completion Linkage | `firestore.rules`, `src/firebase.ts`, `src/utils/propGovernanceStore.ts` | Fixed | Rejected `linkedVersionId` without `linkedProfileId`; required `linkedProfile.status == 'active'`, `linkedProfile.versionId == linkedVersionId`, and `linkedVersion.publicationStatus == 'published'` when `completedAtUtc != null` / `markCompleted: true`. |
| MED-02 Resilient Admin Catalog Seeding | `src/utils/propGovernanceClient.ts`, `src/components/AdminEvaluationView.tsx` | Fixed | Preserved strict `EvaluationProfileSeedError` in `seedDefaultEvaluationProfilesIfEmpty`, while `fetchEvaluationProfilesCatalog` invokes `onSeedError` and returns existing profiles so `AdminEvaluationView` renders a non-blocking warning banner instead of bricking governance tabs. |
| LOW-01 Real Overflow Pending Return | `src/firebase.ts` | Fixed | `saveCloudEvaluationProfile` returns `recoveryRes.remainingPendingIds` instead of hardcoded `[]`. |
| LOW-02 Inactive Prior-Published Supersession Rule | `firestore.rules` | Fixed | Tightened Case 1 `evaluation_profiles` `allow update` so `status != 'active'` parents whose prior `existing().versionId` still has `publicationStatus == 'published'` must atomically supersede it (`getAfter` `'superseded'`/`'archived'`). |
| LOW-03 Multi-Batch Report Chunk Rollback | `firestore.rules`, `src/firebase.ts` | Fixed | Enforced `chunkCount == activeChunkIds.size()` consistency in rules; tracked committed staged chunk IDs in `saveCloudUserEvaluationReport` to clean up staged chunks/manifest on failure without touching active chunks and without masking original/cleanup errors. |
| LOW-04 Exact Admin Claim & Legacy Chunk Validation | `firestore.rules`, `src/firebase.ts` | Fixed | Guarded `'email' in request.auth.token` and aligned client `isAdminUser` (`===`) strictly with rules; hardened legacy chunk fallback in `loadCloudUserEvaluationReports` (`chSnap.docs.length === expectedChunkCount`, known `profileId`, contiguous `0..n-1` `chunkIndex`). |

### PoC Verification (Batch 12.6.6)
1. **Concurrent Overflow Recovery & Inactive-Parent Prior-Published Rule (`src/firebase.emulator.test.ts`, `src/engine/evaluationGovernanceIntegrity.test.ts`)**: Two simultaneous `recoverPendingEvaluationProfileSupersessions` workers against a 6-version profile safely converge to `pendingSupersessionVersionIds: []` with only `v6` published and zero `PERMISSION_DENIED` errors; bumping an `inactive` profile whose `v1` remained `published` without superseding `v1` fails `assertFails`, while `replace_version` succeeds cleanly.
2. **Completion Linkage & Admin Claim Hardening (`firestore.rules`, `src/firebase.emulator.test.ts`)**: Linking `linkedVersionId` without `linkedProfileId` or setting `completedAtUtc` on a `draft`/`inactive` profile fails `assertFails` and `updateCloudProfileRequestStatus`; tokens with mixed-case `Blacquebeat@gmail.com` or missing `email` claim fail `assertFails` even with forged `/users/{uid}.role == 'admin'`, succeeding only with `/admins/{uid}`.
3. **Report Multi-Batch Rollback & Coordinator Deduplication (`src/firebase.emulator.test.ts`, `src/engine/evaluationGovernanceIntegrity.test.ts`)**: Failure injected on chunk batch #2 rolls back batch #1 chunks and manifest cleanly (and preserves both batch & cleanup failure messages if rollback fails); concurrent `saveAdminEvaluationProfile` calls sharing `createAdminEditorSubmissionCoordinator` produce a single profile and audit record while conflicting payloads throw `ProfilePublicationConflictError`.

