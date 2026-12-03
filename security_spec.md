# MEVO Quant Lab — Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Strict Admin Gate:** Only a verified admin (`email == 'blacquebeat@gmail.com' && email_verified == true`, or a verified user with an existing `/admins/{uid}` document) may create, update, or delete shared `/market_archives/{symbol}` manifests or `/market_archives/{symbol}/chunks/{chunkId}` tick slices, or read/write `/admin_config/{docId}` (Roadmap) and `/supervisor_logs/{logId}` (Supervisor).
2. **No Self-Assigned Admin Escalation:** On `/users/{userId}` creation, standard users may only write `role == 'user'` and `uid == request.auth.uid`, and cannot alter `role`, `uid`, `email`, or `createdAt` on updates.
3. **Owner-Scoped Private Workspaces:** Strategies, backtests, and optimisations under `/users/{userId}/*` require parent `/users/{userId}` existence (Master Gate), `ownerId == request.auth.uid`, and strict `hasAll` / `hasOnly` schema checks.
4. **Shared Archive Consumption Without Upload:** Verified signed-in traders may read published `/market_archives/{symbol}` documents and their `/chunks/{chunkId}` slices when `published == true`, without write privileges.
5. **Pillar 5 Bounded Columnar Ticks & Pillar 3 ID Hardening:** Every path ID validates `^[a-zA-Z0-9_-]+$` (`<= 128` chars), timestamps (`createdAt`, `updatedAt`) enforce `request.time`, and columnar tick arrays (`t`, `b`, `a`, `v`) are bounded (`1..6000`) with matching lengths and numeric index-0 validation.

## 2. Adversarial "Dirty Dozen" Payloads
1. **Unverified Admin Email Spoof:** Authenticated token with `email: 'blacquebeat@gmail.com'`, `email_verified: false` writing `/market_archives/EURUSD` -> **REJECT (`PERMISSION_DENIED`)**.
2. **Self-Assigned Admin Role Escalation:** User creating `/users/{uid}` with `{ role: 'admin', uid, ... }` -> **REJECT (`PERMISSION_DENIED`)**.
3. **Role Mutation on Update:** User updating own `/users/{uid}` with `affectedKeys: ['role']` -> **REJECT (`PERMISSION_DENIED`)**.
4. **Shadow Field Injection:** User creating `/users/{uid}/strategies/{id}` with extra ghost key `isApproved: true` -> **REJECT (`PERMISSION_DENIED`)**.
5. **Cross-Owner Strategy Write:** User A writing `/users/{userB}/strategies/s1` or setting `ownerId: userB` -> **REJECT (`PERMISSION_DENIED`)**.
6. **Non-Admin Market Archive Poisoning:** Standard user creating or deleting `/market_archives/EURUSD/chunks/2024_01_p001` -> **REJECT (`PERMISSION_DENIED`)**.
7. **Non-Admin Supervisor Log Access:** Standard user reading/listing `/supervisor_logs` -> **REJECT (`PERMISSION_DENIED`)**.
8. **Non-Admin Roadmap Config Read/Write:** Standard user reading or modifying `/admin_config/roadmap_checklist` -> **REJECT (`PERMISSION_DENIED`)**.
9. **Oversized ID Poisoning:** Request targeting `/users/{uid}/strategies/${'a'.repeat(512)}` -> **REJECT (`PERMISSION_DENIED`)**.
10. **Columnar Array Mismatch / Overflow:** Chunk doc with `t.size() == 6001` or `b.size() != t.size()` or `t[0]` string -> **REJECT (`PERMISSION_DENIED`)**.
11. **Backdated Client Timestamp Forgery:** Write with `createdAt !== request.time` -> **REJECT (`PERMISSION_DENIED`)**.
12. **PII Cross-User Read / Blanket List:** Non-admin user reading `/users/{otherUid}` or listing `/users` -> **REJECT (`PERMISSION_DENIED`)**.
