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
