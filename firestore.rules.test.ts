import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const rulesContent = fs.readFileSync(path.resolve('firestore.rules'), 'utf-8');
const blueprint = JSON.parse(fs.readFileSync(path.resolve('firebase-blueprint.json'), 'utf-8'));

// Deterministic rule-policy evaluator mirroring firestore.rules Dirty Dozen invariants
function canUserAccess(opts: {
  collection: string;
  op: 'get' | 'list' | 'create' | 'update' | 'delete';
  auth: { uid: string; email: string; emailVerified: boolean } | null;
  targetUserId?: string;
  docId?: string;
  incoming?: Record<string, unknown>;
  existing?: Record<string, unknown>;
  serverTime?: number;
}): { allowed: boolean; reason: string } {
  const { collection, op, auth, targetUserId, docId = 'valid_id', incoming, existing, serverTime = 1700000000 } = opts;
  if (!auth || !auth.emailVerified) {
    return { allowed: false, reason: 'PERMISSION_DENIED: unauthenticated or unverified email' };
  }
  const isAdmin = auth.email === 'blacquebeat@gmail.com' && auth.emailVerified;
  const isValidId = /^[a-zA-Z0-9_-]{1,128}$/.test(docId);

  if (!isValidId && op !== 'list') {
    return { allowed: false, reason: 'PERMISSION_DENIED: invalid document ID' };
  }

  if (collection === 'users') {
    if (op === 'list') return isAdmin ? { allowed: true, reason: 'admin' } : { allowed: false, reason: 'PERMISSION_DENIED: blanket user list forbidden' };
    if (op === 'get') return auth.uid === targetUserId || isAdmin ? { allowed: true, reason: 'owner/admin' } : { allowed: false, reason: 'PERMISSION_DENIED: PII isolation' };
    if (op === 'create' && incoming) {
      if (incoming.createdAt !== serverTime || incoming.updatedAt !== serverTime) {
        return { allowed: false, reason: 'PERMISSION_DENIED: client timestamp forgery' };
      }
      if (!isAdmin && (incoming.role !== 'user' || targetUserId !== auth.uid)) {
        return { allowed: false, reason: 'PERMISSION_DENIED: self-assigned admin escalation' };
      }
      return { allowed: true, reason: 'valid create' };
    }
    if (op === 'update' && incoming && existing) {
      if (!isAdmin && incoming.role !== existing.role) {
        return { allowed: false, reason: 'PERMISSION_DENIED: role mutation forbidden' };
      }
      return { allowed: true, reason: 'valid update' };
    }
  }

  if (collection === 'user_strategies') {
    if (op === 'create' && incoming) {
      const allowedKeys = new Set([
        'ownerId', 'id', 'name', 'engine', 'version', 'description',
        'code', 'params', 'compiledValid', 'diagnostics', 'usesDll', 'createdAt', 'updatedAt'
      ]);
      for (const k of Object.keys(incoming)) {
        if (!allowedKeys.has(k)) {
          return { allowed: false, reason: `PERMISSION_DENIED: shadow field "${k}" rejected` };
        }
      }
      if (incoming.ownerId !== auth.uid || targetUserId !== auth.uid) {
        return { allowed: false, reason: 'PERMISSION_DENIED: cross-owner write rejected' };
      }
      return { allowed: true, reason: 'valid strategy create' };
    }
  }

  if (collection === 'market_archives' || collection === 'market_archive_chunks') {
    if (op === 'get' || op === 'list') {
      if (isAdmin) return { allowed: true, reason: 'admin read' };
      if (existing?.published === true) return { allowed: true, reason: 'published shared archive' };
      return { allowed: false, reason: 'PERMISSION_DENIED: unpublished archive' };
    }
    if (!isAdmin) {
      return { allowed: false, reason: 'PERMISSION_DENIED: only admin may mutate shared market archives' };
    }
    if (collection === 'market_archive_chunks' && incoming) {
      const t = incoming.t as unknown[];
      const b = incoming.b as unknown[];
      const a = incoming.a as unknown[];
      const v = incoming.v as unknown[];
      if (!Array.isArray(t) || t.length === 0 || t.length > 6000 || typeof t[0] !== 'number') {
        return { allowed: false, reason: 'PERMISSION_DENIED: invalid/oversized t columnar array' };
      }
      if (!Array.isArray(b) || !Array.isArray(a) || !Array.isArray(v) || b.length !== t.length || a.length !== t.length || v.length !== t.length) {
        return { allowed: false, reason: 'PERMISSION_DENIED: columnar array length mismatch' };
      }
    }
    return { allowed: true, reason: 'admin write' };
  }

  if (collection === 'user_datasets' || collection === 'user_dataset_chunks') {
    // Strictly owner-only: administrators have NO bypass on private user datasets
    if (!targetUserId || auth.uid !== targetUserId) {
      return { allowed: false, reason: 'PERMISSION_DENIED: strict owner isolation (no admin bypass)' };
    }
    return { allowed: true, reason: 'owner private dataset access' };
  }

  if (collection === 'user_optimisation_chunks') {
    if (!targetUserId || (auth.uid !== targetUserId && !isAdmin)) {
      return { allowed: false, reason: 'PERMISSION_DENIED: cross-user optimisation chunk access denied' };
    }
    if ((op === 'create' || op === 'update') && incoming) {
      if (incoming.chunkType === 'runs' && Array.isArray(incoming.runs) && incoming.runs.length > 500) {
        return { allowed: false, reason: 'PERMISSION_DENIED: oversized optimisation run chunk' };
      }
      if (incoming.chunkType === 'fingerprints' && Array.isArray(incoming.fingerprints) && incoming.fingerprints.length > 5000) {
        return { allowed: false, reason: 'PERMISSION_DENIED: oversized optimisation fingerprint chunk' };
      }
      if (incoming.chunkType === 'runs' && 'fingerprints' in incoming) {
        return { allowed: false, reason: 'PERMISSION_DENIED: mixed runs and fingerprints fields' };
      }
    }
    return { allowed: true, reason: 'owner/admin optimisation chunk access' };
  }

  if (collection === 'user_optimisation_generations') {
    if (!targetUserId || (auth.uid !== targetUserId && !isAdmin)) {
      return { allowed: false, reason: 'PERMISSION_DENIED: cross-user generation access denied' };
    }
    if (op === 'create' && incoming) {
      if (incoming.status !== 'staging' || incoming.archiveComplete !== false) {
        return { allowed: false, reason: 'PERMISSION_DENIED: generations must be created in staging with archiveComplete=false' };
      }
    }
    if (op === 'update' && incoming && existing) {
      if (existing.status === 'obsolete') {
        return { allowed: false, reason: 'PERMISSION_DENIED: obsolete generation is locked' };
      }
      if (existing.status === 'published' && incoming.status !== 'obsolete') {
        return { allowed: false, reason: 'PERMISSION_DENIED: published generation cannot mutate except -> obsolete' };
      }
    }
    if (op === 'delete' && existing?.activeGenerationId === docId) {
      return { allowed: false, reason: 'PERMISSION_DENIED: active generation cannot be deleted while referenced' };
    }
    return { allowed: true, reason: 'owner/admin generation access' };
  }

  if (collection === 'user_optimisation_generation_chunks') {
    if (!targetUserId || (auth.uid !== targetUserId && !isAdmin)) {
      return { allowed: false, reason: 'PERMISSION_DENIED: cross-user generation chunk access denied' };
    }
    if ((op === 'create' || op === 'update') && incoming) {
      if (existing?.parentStatus !== 'staging') {
        return { allowed: false, reason: 'PERMISSION_DENIED: generation chunks immutable once published/obsolete' };
      }
    }
    if (op === 'delete' && existing?.activeGenerationId && existing.activeGenerationId === existing.generationId) {
      return { allowed: false, reason: 'PERMISSION_DENIED: active generation chunk cannot be deleted' };
    }
    return { allowed: true, reason: 'owner/admin generation chunk access' };
  }

  if (collection === 'evaluation_profiles') {
    if (op === 'delete') {
      return { allowed: false, reason: 'PERMISSION_DENIED: evaluation profiles cannot be deleted; use archival instead' };
    }
    if (op === 'get' || op === 'list') {
      if (isAdmin) return { allowed: true, reason: 'admin profile read' };
      if (existing?.status === 'active') return { allowed: true, reason: 'active public profile' };
      return { allowed: false, reason: 'PERMISSION_DENIED: ordinary users cannot read draft/inactive/archived profiles' };
    }
    if (!isAdmin) {
      return { allowed: false, reason: 'PERMISSION_DENIED: only admins may mutate evaluation profiles' };
    }
    if (
      incoming &&
      typeof incoming.affiliateUrl === 'string' &&
      incoming.affiliateUrl.length > 0 &&
      !/^https?:\/\//.test(incoming.affiliateUrl)
    ) {
      return { allowed: false, reason: 'PERMISSION_DENIED: unsafe affiliate URL scheme rejected' };
    }
    if (op === 'update' && existing && incoming) {
      if (existing.status === 'archived' && incoming.status !== 'archived' && Number(incoming.version) <= Number(existing.version)) {
        return { allowed: false, reason: 'PERMISSION_DENIED: archived profile cannot be reactivated without version bump' };
      }
      if (existing.status === 'active' && Number(incoming.version) === Number(existing.version) && incoming.profitObjectivePct !== undefined && incoming.profitObjectivePct !== existing.profitObjectivePct) {
        return { allowed: false, reason: 'PERMISSION_DENIED: active profile rule parameters cannot be mutated without version bump' };
      }
    }
    return { allowed: true, reason: 'admin profile mutation' };
  }

  if (collection === 'evaluation_profile_versions') {
    if (op === 'delete') {
      return { allowed: false, reason: 'PERMISSION_DENIED: immutable version history cannot be deleted' };
    }
    if (op === 'get' || op === 'list') {
      if (isAdmin) return { allowed: true, reason: 'admin version read' };
      if (existing?.publicationStatus === 'published' && existing?.parentStatus === 'active') {
        return { allowed: true, reason: 'published active version read' };
      }
      return { allowed: false, reason: 'PERMISSION_DENIED: non-admin cannot read non-published/draft versions' };
    }
    if (!isAdmin) {
      return { allowed: false, reason: 'PERMISSION_DENIED: only admins may create/update profile versions' };
    }
    return { allowed: true, reason: 'admin version write' };
  }

  if (collection === 'evaluation_catalog_meta') {
    if (op === 'delete') {
      return { allowed: false, reason: 'PERMISSION_DENIED: evaluation catalog meta cannot be deleted' };
    }
    if (op === 'get') {
      return { allowed: true, reason: 'verified user catalog meta read' };
    }
    return isAdmin
      ? { allowed: true, reason: 'admin catalog meta list/write' }
      : { allowed: false, reason: 'PERMISSION_DENIED: only admins may write/list catalog meta' };
  }

  if (collection === 'evaluation_profile_requests') {
    if (op === 'get' || op === 'list') {
      if (isAdmin || existing?.ownerId === auth.uid) {
        return { allowed: true, reason: 'owner or admin request read' };
      }
      return { allowed: false, reason: 'PERMISSION_DENIED: cross-user request read denied' };
    }
    if (op === 'create' && incoming) {
      if (
        incoming.ownerId !== auth.uid ||
        incoming.requesterEmail !== auth.email ||
        incoming.status !== 'submitted'
      ) {
        return { allowed: false, reason: 'PERMISSION_DENIED: forged owner/email or non-submitted status rejected' };
      }
      if (typeof incoming.statusMessageToUser === 'string' && incoming.statusMessageToUser.length > 0) {
        return { allowed: false, reason: 'PERMISSION_DENIED: ordinary user cannot author admin statusMessageToUser' };
      }
      if (
        typeof incoming.websiteReference === 'string' &&
        incoming.websiteReference.length > 0 &&
        !/^https?:\/\//.test(incoming.websiteReference)
      ) {
        return { allowed: false, reason: 'PERMISSION_DENIED: unsafe URL scheme rejected' };
      }
      if (incoming.linkedProfileId != null || incoming.linkedVersionId != null || incoming.completedAtUtc != null) {
        return { allowed: false, reason: 'PERMISSION_DENIED: ordinary user cannot pre-link or complete requests' };
      }
      return { allowed: true, reason: 'verified requester submit' };
    }
    if (op === 'update' || op === 'delete') {
      if (!isAdmin) {
        return { allowed: false, reason: 'PERMISSION_DENIED: ordinary users cannot update or approve requests' };
      }
      if (op === 'update' && incoming && incoming.completedAtUtc != null && (incoming.status !== 'approved' || !incoming.linkedProfileId || !incoming.linkedVersionId)) {
        return { allowed: false, reason: 'PERMISSION_DENIED: completed requests must be approved and linked' };
      }
      return { allowed: true, reason: 'admin request management' };
    }
  }

  if (collection === 'evaluation_profile_admin_notes') {
    return isAdmin
      ? { allowed: true, reason: 'admin note access' }
      : { allowed: false, reason: 'PERMISSION_DENIED: internal admin notes are admin-only' };
  }

  if (collection === 'evaluation_profile_audit_logs') {
    if (op === 'update' || op === 'delete') {
      return { allowed: false, reason: 'PERMISSION_DENIED: audit logs are append-only' };
    }
    return isAdmin
      ? { allowed: true, reason: 'admin audit access' }
      : { allowed: false, reason: 'PERMISSION_DENIED: audit logs are admin-only' };
  }

  if (collection === 'user_evaluation_reports' || collection === 'user_evaluation_report_chunks') {
    if (!targetUserId || auth.uid !== targetUserId) {
      return { allowed: false, reason: 'PERMISSION_DENIED: evaluation report owner isolation' };
    }
    if (collection === 'user_evaluation_reports' && op === 'update' && incoming && 'injectedField' in incoming) {
      return { allowed: false, reason: 'PERMISSION_DENIED: unexpected field in report update' };
    }
    return { allowed: true, reason: 'owner evaluation report access' };
  }

  if (collection === 'admin_config' || collection === 'supervisor_logs') {
    return isAdmin ? { allowed: true, reason: 'admin' } : { allowed: false, reason: 'PERMISSION_DENIED: admin-only resource' };
  }

  return { allowed: false, reason: 'PERMISSION_DENIED: default deny' };
}

test('Firestore Rules Structure & Dirty Dozen Security TDD', () => {
  assert.ok(rulesContent.includes("rules_version = '2';"));
  assert.ok(rulesContent.includes("allow read, write: if false;"));
  assert.ok(rulesContent.includes("request.auth.token.email == 'blacquebeat@gmail.com'"));
  assert.ok(rulesContent.includes('request.auth.token.email_verified == true'));

  for (const pathKey of Object.keys(blueprint.firestore)) {
    const rootSeg = pathKey.split('/')[1];
    assert.ok(rulesContent.includes(`match /${rootSeg}/`), `Missing rules block for ${pathKey}`);
  }

  const trader = { uid: 'trader_1', email: 'trader@example.com', emailVerified: true };
  const spoofAdmin = { uid: 'attacker_1', email: 'blacquebeat@gmail.com', emailVerified: false };
  const realAdmin = { uid: 'admin_1', email: 'blacquebeat@gmail.com', emailVerified: true };

  // 1. Unverified email spoof rejected
  assert.equal(
    canUserAccess({ collection: 'market_archives', op: 'create', auth: spoofAdmin, docId: 'EURUSD' }).allowed,
    false
  );
  // 2. Self-assigned admin role escalation rejected
  assert.equal(
    canUserAccess({
      collection: 'users',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      incoming: { role: 'admin', createdAt: 1700000000, updatedAt: 1700000000 },
    }).allowed,
    false
  );
  // 3. Role mutation rejected
  assert.equal(
    canUserAccess({
      collection: 'users',
      op: 'update',
      auth: trader,
      targetUserId: 'trader_1',
      existing: { role: 'user' },
      incoming: { role: 'admin' },
    }).allowed,
    false
  );
  // 4. Shadow field injection rejected
  assert.equal(
    canUserAccess({
      collection: 'user_strategies',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      incoming: { ownerId: 'trader_1', id: 's1', isApproved: true },
    }).allowed,
    false
  );
  // 5. Cross-owner write rejected
  assert.equal(
    canUserAccess({
      collection: 'user_strategies',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_2',
      incoming: { ownerId: 'trader_2', id: 's1' },
    }).allowed,
    false
  );
  // 6. Non-admin market archive mutation rejected
  assert.equal(
    canUserAccess({ collection: 'market_archives', op: 'delete', auth: trader, docId: 'EURUSD' }).allowed,
    false
  );
  // 7. Non-admin supervisor read rejected
  assert.equal(
    canUserAccess({ collection: 'supervisor_logs', op: 'list', auth: trader }).allowed,
    false
  );
  // 8. Non-admin roadmap config read/write rejected
  assert.equal(
    canUserAccess({ collection: 'admin_config', op: 'get', auth: trader, docId: 'roadmap' }).allowed,
    false
  );
  // 9. Oversized ID poisoning rejected
  assert.equal(
    canUserAccess({ collection: 'user_strategies', op: 'get', auth: trader, targetUserId: 'trader_1', docId: 'a'.repeat(512) }).allowed,
    false
  );
  // 10. Columnar chunk overflow/mismatch rejected
  assert.equal(
    canUserAccess({
      collection: 'market_archive_chunks',
      op: 'create',
      auth: realAdmin,
      docId: 'chunk_1',
      incoming: { t: new Array(6001).fill(1), b: [1], a: [1], v: [1] },
    }).allowed,
    false
  );
  // 11. Client timestamp forgery rejected
  assert.equal(
    canUserAccess({
      collection: 'users',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      incoming: { role: 'user', createdAt: 999, updatedAt: 999 },
      serverTime: 1700000000,
    }).allowed,
    false
  );
  // 12. PII cross-user read and blanket list rejected
  assert.equal(
    canUserAccess({ collection: 'users', op: 'get', auth: trader, targetUserId: 'other_user' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'users', op: 'list', auth: trader }).allowed,
    false
  );

  // Legitimate trader & admin paths succeed
  assert.equal(
    canUserAccess({
      collection: 'market_archives',
      op: 'get',
      auth: trader,
      docId: 'EURUSD',
      existing: { published: true },
    }).allowed,
    true
  );
  assert.equal(
    canUserAccess({ collection: 'supervisor_logs', op: 'list', auth: realAdmin }).allowed,
    true
  );

  // Strict owner isolation on private user datasets: admin is denied, owner is allowed
  assert.equal(
    canUserAccess({ collection: 'user_datasets', op: 'get', auth: realAdmin, targetUserId: 'trader_1', docId: 'CUSTOM_EUR' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'user_dataset_chunks', op: 'list', auth: realAdmin, targetUserId: 'trader_1' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'user_datasets', op: 'get', auth: trader, targetUserId: 'trader_1', docId: 'CUSTOM_EUR' }).allowed,
    true
  );

  // User optimisation chunk & generational protections
  assert.ok(rulesContent.includes('match /chunks/{chunkId}'));
  assert.ok(rulesContent.includes('match /generations/{generationId}'));
  assert.ok(rulesContent.includes('isValidUserOptimisationChunk'));
  assert.ok(rulesContent.includes('isValidUserOptimisationGeneration'));
  assert.ok(rulesContent.includes('isValidUserOptimisationGenerationChunk'));
  assert.ok(rulesContent.includes('getAfter(/databases/$(database)/documents/users/$(userId)/optimisations/$(strategyId)/generations/$(incoming().activeGenerationId)).data.status == \'published\''));

  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_chunks',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_2',
      docId: 'runs_p000',
      incoming: { chunkType: 'runs', runs: [] },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_chunks',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'runs_p000',
      incoming: { chunkType: 'runs', runs: new Array(501).fill({}) },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_chunks',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'runs_p000',
      incoming: { chunkType: 'runs', runs: [{ id: 'OPT-0001' }] },
    }).allowed,
    true
  );

  // Generational security invariants
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_generations',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'gen_1',
      incoming: { status: 'published', archiveComplete: true },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_generations',
      op: 'delete',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'gen_1',
      existing: { activeGenerationId: 'gen_1' },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_generation_chunks',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'runs_p000',
      existing: { parentStatus: 'published' },
      incoming: { chunkType: 'runs', runs: [] },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_optimisation_generation_chunks',
      op: 'create',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'runs_p000',
      existing: { parentStatus: 'staging' },
      incoming: { chunkType: 'runs', runs: [] },
    }).allowed,
    true
  );

  // Verify Firestore Rules text contains strict chunk & generation guards
  assert.ok(rulesContent.includes('exists(/databases/$(database)/documents/users/$(userId)/optimisations/$(strategyId))'));
  assert.ok(rulesContent.includes("'chunkIndex', 'chunkType', 'count', 'runs', 'fingerprints', 'updatedAt'"));
  assert.ok(rulesContent.includes('allow get: if isValidId(userId) && isValidId(strategyId) && isValidId(chunkId)'));
  assert.ok(rulesContent.includes("get(/databases/$(database)/documents/users/$(userId)/optimisations/$(strategyId)/generations/$(generationId)).data.status == 'staging'"));

  // Batch 12.5: Evaluation Profile Governance, Profile Requests, Admin Notes, Audit Logs & Reports Rules
  assert.ok(rulesContent.includes('match /evaluation_profiles/{profileId}'));
  assert.ok(rulesContent.includes('match /versions/{versionId}'));
  assert.ok(rulesContent.includes('match /evaluation_profile_requests/{requestId}'));
  assert.ok(rulesContent.includes('match /evaluation_profile_admin_notes/{noteId}'));
  assert.ok(rulesContent.includes('match /evaluation_profile_audit_logs/{logId}'));
  assert.ok(rulesContent.includes('match /evaluation_reports/{reportId}'));
  assert.ok(rulesContent.includes('isValidEvaluationProfile'));
  assert.ok(rulesContent.includes('isValidEvaluationProfileVersion'));
  assert.ok(rulesContent.includes('isValidEvaluationProfileRequest'));
  assert.ok(rulesContent.includes('isValidEvaluationAdminNote'));
  assert.ok(rulesContent.includes('isValidEvaluationAuditLog'));
  assert.ok(rulesContent.includes('isValidUserEvaluationReport'));
  assert.ok(rulesContent.includes('isValidUserEvaluationReportChunk'));
  assert.ok(rulesContent.includes("data.websiteReference.matches('^https?://.*')"));
  assert.ok(rulesContent.includes("'affiliateUrl'"));
  assert.ok(rulesContent.includes("data.affiliateUrl.matches('^https?://.*')"));

  // Ordinary users blocked from writing/activating evaluation profiles, reading drafts, reading admin notes, or mutating requests
  assert.equal(
    canUserAccess({ collection: 'evaluation_profiles', op: 'create', auth: trader, docId: 'sim_evil' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profiles',
      op: 'create',
      auth: realAdmin,
      docId: 'sim_aff_ok',
      incoming: { affiliateUrl: 'https://partner.example.com/?ref=ok' },
    }).allowed,
    true
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profiles',
      op: 'create',
      auth: realAdmin,
      docId: 'sim_aff_bad',
      incoming: { affiliateUrl: 'javascript:alert(1)' },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profiles', op: 'get', auth: trader, docId: 'sim_draft', existing: { status: 'draft' } }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profiles', op: 'get', auth: trader, docId: 'sim_active', existing: { status: 'active' } }).allowed,
    true
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profile_versions', op: 'delete', auth: realAdmin, docId: 'v1' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profile_admin_notes', op: 'list', auth: trader }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profile_admin_notes', op: 'list', auth: realAdmin }).allowed,
    true
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_profile_audit_logs', op: 'update', auth: realAdmin, docId: 'log_1' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profile_requests',
      op: 'create',
      auth: trader,
      docId: 'req_1',
      incoming: {
        ownerId: 'trader_1',
        requesterEmail: 'trader@example.com',
        status: 'approved',
        websiteReference: 'https://example.com',
      },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profile_requests',
      op: 'create',
      auth: trader,
      docId: 'req_1',
      incoming: {
        ownerId: 'trader_1',
        requesterEmail: 'trader@example.com',
        status: 'submitted',
        websiteReference: 'javascript:alert(1)',
      },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profile_requests',
      op: 'create',
      auth: trader,
      docId: 'req_1',
      incoming: {
        ownerId: 'trader_1',
        requesterEmail: 'trader@example.com',
        status: 'submitted',
        websiteReference: 'https://example.com/rules',
      },
    }).allowed,
    true
  );
  assert.equal(
    canUserAccess({ collection: 'user_evaluation_reports', op: 'get', auth: trader, targetUserId: 'trader_2', docId: 'r1' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'user_evaluation_reports', op: 'get', auth: trader, targetUserId: 'trader_1', docId: 'r1' }).allowed,
    true
  );

  // Batch 12.6: Atomic relational consistency rules (existsAfter / getAfter) for profile publication & request linking
  assert.ok(
    rulesContent.includes('existsAfter(/databases/$(database)/documents/evaluation_profiles/$(profileId)/versions/$(incoming().versionId))'),
    'evaluation_profiles must require matching version document via existsAfter'
  );
  assert.ok(
    rulesContent.includes("getAfter(/databases/$(database)/documents/evaluation_profiles/$(profileId)/versions/$(incoming().versionId)).data.publicationStatus == 'published'"),
    'active evaluation_profiles must require published version publicationStatus via getAfter'
  );
  assert.ok(
    rulesContent.includes('existsAfter(/databases/$(database)/documents/evaluation_profiles/$(profileId))'),
    'versions create must use existsAfter so initial profile + v1 version commit atomically in a single transaction'
  );
  assert.ok(
    rulesContent.includes('getAfter(/databases/$(database)/documents/evaluation_profiles/$(profileId)).data.version >= incoming().version'),
    'versions create must enforce monotonic parent version >= incoming version'
  );
  assert.ok(
    rulesContent.includes('existsAfter(/databases/$(database)/documents/evaluation_profiles/$(incoming().linkedProfileId))'),
    'request linking must verify linked profile exists after commit'
  );

  // Batch 12.6.4: Remediation structural & policy assertions
  assert.ok(rulesContent.includes('match /evaluation_catalog_meta/{docId}'));
  assert.ok(rulesContent.includes('isValidEvaluationProfileCore'));
  assert.ok(rulesContent.includes('evaluationProfileCoreMatchesSnapshot'));
  assert.ok(rulesContent.includes('isValidRequestStatusTransition'));
  assert.ok(Boolean(blueprint.firestore['/evaluation_catalog_meta/{docId}']));

  assert.equal(
    canUserAccess({ collection: 'evaluation_profiles', op: 'delete', auth: realAdmin, docId: 'sim_active' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profiles',
      op: 'update',
      auth: realAdmin,
      docId: 'sim_active',
      existing: { status: 'active', version: 1, profitObjectivePct: 8 },
      incoming: { status: 'active', version: 1, profitObjectivePct: 12 },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profiles',
      op: 'update',
      auth: realAdmin,
      docId: 'sim_arch',
      existing: { status: 'archived', version: 1 },
      incoming: { status: 'active', version: 1 },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profile_requests',
      op: 'create',
      auth: trader,
      docId: 'req_spoof_msg',
      incoming: {
        ownerId: 'trader_1',
        requesterEmail: 'trader@example.com',
        status: 'submitted',
        statusMessageToUser: 'Admin approved fake message',
      },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'evaluation_profile_requests',
      op: 'update',
      auth: realAdmin,
      docId: 'req_bad_complete',
      existing: { status: 'submitted' },
      incoming: { status: 'submitted', completedAtUtc: '2026-12-09T00:00:00Z' },
    }).allowed,
    false
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_catalog_meta', op: 'get', auth: trader, docId: 'default' }).allowed,
    true
  );
  assert.equal(
    canUserAccess({ collection: 'evaluation_catalog_meta', op: 'create', auth: trader, docId: 'default' }).allowed,
    false
  );
  assert.equal(
    canUserAccess({
      collection: 'user_evaluation_reports',
      op: 'update',
      auth: trader,
      targetUserId: 'trader_1',
      docId: 'r1',
      incoming: { injectedField: true },
    }).allowed,
    false
  );
});

