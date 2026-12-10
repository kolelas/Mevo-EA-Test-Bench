import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteField,
  serverTimestamp,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Query,
  type Transaction,
} from 'firebase/firestore';
import {
  EvaluationProfileSeedError,
  ProfilePublicationConflictError,
  isCloudEvaluationCatalogInitialized,
  listCloudEvaluationProfiles,
  listCloudEvaluationProfileVersions,
  loadCloudUserEvaluationReports,
  recoverPendingEvaluationProfileSupersessions,
  saveCloudEvaluationProfile,
  saveCloudUserEvaluationReport,
  seedDefaultEvaluationProfilesIfEmpty,
  transitionCloudProfileStatus,
  updateCloudProfileRequestStatus,
  type FirestoreArchiveOps,
} from '../firebase';
import {
  detectPendingSupersessionProfiles,
  fetchEvaluationProfilesCatalog,
  recoverAdminPendingSupersessions,
} from '../utils/propGovernanceClient';
import { DEFAULT_PROP_EVALUATION_PROFILES } from '../engine/propFirmEvaluator';
import type {
  PropEvaluationAuditLogEntry,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  PropEvaluationProfileVersion,
} from '../types/quant';

interface MockAdminAuth {
  uid: string;
  emailVerified: boolean;
  isAdmin: boolean;
}

class InMemoryEvaluationFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  private seq = 0;

  private resolveSentinels(
    payload: Record<string, unknown>,
    existing?: Record<string, unknown>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = existing ? structuredClone(existing) : {};
    const now = ++this.seq;
    for (const [k, v] of Object.entries(payload)) {
      if (v && typeof v === 'object' && '_methodName' in (v as Record<string, unknown>)) {
        const m = (v as { _methodName?: string })._methodName;
        if (m === 'serverTimestamp') {
          out[k] = now;
          continue;
        }
        if (m === 'deleteField') {
          delete out[k];
          continue;
        }
      }
      out[k] = structuredClone(v);
    }
    return out;
  }

  private assertCommitRules(
    auth: MockAdminAuth | null,
    staged: Array<{
      op: 'create' | 'update' | 'delete';
      path: string;
      incoming?: Record<string, unknown>;
      existing?: Record<string, unknown>;
    }>,
    postDocs: Map<string, Record<string, unknown>>
  ) {
    if (!auth || !auth.emailVerified || !auth.isAdmin) {
      throw new Error('PERMISSION_DENIED: verified admin credentials required');
    }
    if (staged.length > 500) {
      throw new Error(`Firestore 500-write transaction/batch limit exceeded (${staged.length} ops).`);
    }

    for (const item of staged) {
      const parts = item.path.split('/');
      if (parts[0] === 'evaluation_profiles' && parts.length === 2) {
        const profileId = parts[1];
        if (item.op === 'delete') {
          throw new Error('PERMISSION_DENIED: evaluation profiles cannot be deleted; archive instead');
        }
        const inc = item.incoming!;
        const versionId = String(inc.versionId || '');
        const verDoc = postDocs.get(`evaluation_profiles/${profileId}/versions/${versionId}`);
        if (!verDoc) {
          throw new Error(
            `PERMISSION_DENIED: evaluation_profiles/${profileId} missing matching versions/${versionId} (existsAfter check failed)`
          );
        }
        if (verDoc.profileId !== profileId || verDoc.version !== inc.version) {
          throw new Error('PERMISSION_DENIED: parent/version mismatch (getAfter check failed)');
        }
        if (inc.status === 'active' && verDoc.publicationStatus !== 'published') {
          throw new Error(
            'PERMISSION_DENIED: active profile must reference version with publicationStatus == published'
          );
        }
        if (item.op === 'update' && item.existing && Number(inc.version) < Number(item.existing.version)) {
          throw new Error('PERMISSION_DENIED: version cannot decrease');
        }
        if (
          item.op === 'update' &&
          item.existing &&
          item.existing.status === 'archived' &&
          inc.status !== 'archived' &&
          Number(inc.version) === Number(item.existing.version)
        ) {
          throw new Error('PERMISSION_DENIED: archived profile cannot transition back without version bump');
        }
      } else if (
        parts[0] === 'evaluation_profiles' &&
        parts.length === 4 &&
        parts[2] === 'versions'
      ) {
        const profileId = parts[1];
        if (item.op === 'delete') {
          throw new Error('PERMISSION_DENIED: immutable version history cannot be deleted');
        }
        const inc = item.incoming!;
        if (item.op === 'create') {
          const parentDoc = postDocs.get(`evaluation_profiles/${profileId}`);
          if (!parentDoc) {
            throw new Error(
              `PERMISSION_DENIED: version created without parent evaluation_profiles/${profileId} (existsAfter failed)`
            );
          }
          if (Number(parentDoc.version) < Number(inc.version)) {
            throw new Error('PERMISSION_DENIED: parent version < version record version');
          }
        } else if (item.op === 'update' && item.existing) {
          const exPub = item.existing.publicationStatus;
          if (exPub !== 'draft') {
            if (
              JSON.stringify(inc.snapshot) !== JSON.stringify(item.existing.snapshot) ||
              inc.publishedByAdminId !== item.existing.publishedByAdminId ||
              (inc.publicationStatus !== 'superseded' && inc.publicationStatus !== 'archived')
            ) {
              throw new Error(
                'PERMISSION_DENIED: published version snapshot is immutable except -> superseded/archived'
              );
            }
          }
        }
      } else if (parts[0] === 'evaluation_profile_requests' && parts.length === 2) {
        if (item.op === 'update' && item.incoming?.linkedProfileId) {
          const linkedId = String(item.incoming.linkedProfileId);
          if (!postDocs.has(`evaluation_profiles/${linkedId}`)) {
            throw new Error(
              `PERMISSION_DENIED: request linkedProfileId "${linkedId}" does not exist after commit`
            );
          }
          if (item.incoming.linkedVersionId) {
            const verId = String(item.incoming.linkedVersionId);
            if (!postDocs.has(`evaluation_profiles/${linkedId}/versions/${verId}`)) {
              throw new Error(
                `PERMISSION_DENIED: request linkedVersionId "${verId}" does not exist after commit`
              );
            }
          }
        }
      } else if (parts[0] === 'evaluation_profile_audit_logs' && parts.length === 2) {
        if (item.op === 'update' || item.op === 'delete') {
          throw new Error('PERMISSION_DENIED: audit logs are append-only');
        }
      }
    }
  }

  createOps(auth: MockAdminAuth | null = { uid: 'admin_1', emailVerified: true, isAdmin: true }): {
    db: Firestore;
    ops: Partial<FirestoreArchiveOps>;
    setAuth: (next: MockAdminAuth | null) => void;
  } {
    let activeAuth = auth;
    const store = this;

    const makeRef = (path: string) =>
      ({
        id: path.split('/').pop() || '',
        path,
      }) as unknown as DocumentReference;

    const makeColRef = (path: string) =>
      ({
        id: path.split('/').pop() || '',
        path,
      }) as unknown as CollectionReference;

    const ops = {
      doc: (_db: unknown, ...segments: string[]) => makeRef(segments.join('/')),
      collection: (_db: unknown, ...segments: string[]) => makeColRef(segments.join('/')),
      where: (field: string, opStr: string, value: unknown) =>
        ({ field, opStr, value }) as unknown as ReturnType<FirestoreArchiveOps['where']>,
      query: (col: unknown, ...constraints: unknown[]) =>
        ({
          colPath: (col as { path: string }).path,
          constraints: constraints as Array<{ field: string; opStr: string; value: unknown }>,
        }) as unknown as Query,
      serverTimestamp,
      deleteField,
      getDoc: async (ref: DocumentReference) => {
        const p = (ref as unknown as { path: string }).path;
        const val = store.docs.get(p);
        return {
          id: ref.id,
          ref,
          exists: () => val !== undefined,
          data: () => (val ? structuredClone(val) : undefined),
        } as unknown as Awaited<ReturnType<FirestoreArchiveOps['getDoc']>>;
      },
      getDocs: async (q: Query) => {
        const meta = q as unknown as {
          colPath: string;
          constraints?: Array<{ field: string; opStr: string; value: unknown }>;
        };
        const prefix = meta.colPath ? `${meta.colPath}/` : '';
        const depth = meta.colPath ? meta.colPath.split('/').length + 1 : 1;
        const matched: Array<{
          id: string;
          ref: DocumentReference;
          data: () => Record<string, unknown>;
        }> = [];

        for (const [docPath, docVal] of store.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          if (docPath.split('/').length !== depth) continue;
          let pass = true;
          for (const c of meta.constraints || []) {
            if (c?.opStr === '==' && docVal[c.field] !== c.value) {
              pass = false;
              break;
            }
          }
          if (pass) {
            const ref = makeRef(docPath);
            matched.push({
              id: ref.id,
              ref,
              data: () => structuredClone(docVal),
            });
          }
        }
        return {
          empty: matched.length === 0,
          size: matched.length,
          docs: matched,
        } as unknown as Awaited<ReturnType<FirestoreArchiveOps['getDocs']>>;
      },
      setDoc: async (ref: DocumentReference, data: Record<string, unknown>) => {
        const p = (ref as unknown as { path: string }).path;
        const existing = store.docs.get(p);
        const resolved = store.resolveSentinels(data, undefined);
        const nextDocs = new Map(store.docs);
        nextDocs.set(p, resolved);
        store.assertCommitRules(
          activeAuth,
          [{ op: existing ? 'update' : 'create', path: p, incoming: resolved, existing }],
          nextDocs
        );
        store.docs.set(p, resolved);
      },
      updateDoc: async (ref: DocumentReference, data: Record<string, unknown>) => {
        const p = (ref as unknown as { path: string }).path;
        const existing = store.docs.get(p);
        if (!existing) throw new Error(`NOT_FOUND: ${p}`);
        const resolved = store.resolveSentinels(data, existing);
        const nextDocs = new Map(store.docs);
        nextDocs.set(p, resolved);
        store.assertCommitRules(
          activeAuth,
          [{ op: 'update', path: p, incoming: resolved, existing }],
          nextDocs
        );
        store.docs.set(p, resolved);
      },
      deleteDoc: async (ref: DocumentReference) => {
        const p = (ref as unknown as { path: string }).path;
        const existing = store.docs.get(p);
        const nextDocs = new Map(store.docs);
        nextDocs.delete(p);
        store.assertCommitRules(activeAuth, [{ op: 'delete', path: p, existing }], nextDocs);
        store.docs.delete(p);
      },
      writeBatch: () => {
        const stagedOps: Array<{
          op: 'create' | 'update' | 'delete';
          path: string;
          payload?: Record<string, unknown>;
        }> = [];
        return {
          set(ref: DocumentReference, data: Record<string, unknown>) {
            stagedOps.push({
              op: 'create',
              path: (ref as unknown as { path: string }).path,
              payload: data,
            });
          },
          update(ref: DocumentReference, data: Record<string, unknown>) {
            stagedOps.push({
              op: 'update',
              path: (ref as unknown as { path: string }).path,
              payload: data,
            });
          },
          delete(ref: DocumentReference) {
            stagedOps.push({
              op: 'delete',
              path: (ref as unknown as { path: string }).path,
            });
          },
          async commit() {
            const nextDocs = new Map(store.docs);
            const resolvedList: Array<{
              op: 'create' | 'update' | 'delete';
              path: string;
              incoming?: Record<string, unknown>;
              existing?: Record<string, unknown>;
            }> = [];
            for (const item of stagedOps) {
              const existing = nextDocs.get(item.path);
              if (item.op === 'delete') {
                nextDocs.delete(item.path);
                resolvedList.push({ op: 'delete', path: item.path, existing });
              } else if (item.op === 'update') {
                if (!existing) throw new Error(`NOT_FOUND in batch: ${item.path}`);
                const resolved = store.resolveSentinels(item.payload!, existing);
                nextDocs.set(item.path, resolved);
                resolvedList.push({ op: 'update', path: item.path, incoming: resolved, existing });
              } else {
                const resolved = store.resolveSentinels(item.payload!, undefined);
                nextDocs.set(item.path, resolved);
                resolvedList.push({
                  op: existing ? 'update' : 'create',
                  path: item.path,
                  incoming: resolved,
                  existing,
                });
              }
            }
            store.assertCommitRules(activeAuth, resolvedList, nextDocs);
            store.docs.clear();
            for (const [k, v] of nextDocs.entries()) {
              store.docs.set(k, v);
            }
          },
        } as unknown as ReturnType<FirestoreArchiveOps['writeBatch']>;
      },
      runTransaction: async <T>(_db: unknown, updateFn: (tx: Transaction) => Promise<T>) => {
        for (let txAttempt = 0; txAttempt < 5; txAttempt++) {
          const txSnapshot = new Map<string, Record<string, unknown>>();
          for (const [k, v] of store.docs.entries()) {
            txSnapshot.set(k, structuredClone(v));
          }
          const readSnapshots = new Map<string, Record<string, unknown> | undefined>();
          const writes: Array<{
            op: 'set' | 'update' | 'delete';
            path: string;
            payload?: Record<string, unknown>;
          }> = [];
          let hasWritten = false;

          const txObj = {
            get: async (ref: DocumentReference) => {
              if (hasWritten) {
                throw new Error(
                  'Firestore transactions require all reads to be executed before all writes.'
                );
              }
              const p = (ref as unknown as { path: string }).path;
              const live = txSnapshot.get(p);
              const snapCopy = live ? structuredClone(live) : undefined;
              if (!readSnapshots.has(p)) {
                readSnapshots.set(p, snapCopy);
              }
              return {
                id: ref.id,
                ref,
                exists: () => snapCopy !== undefined,
                data: () => (snapCopy ? structuredClone(snapCopy) : undefined),
              };
            },
            set: (ref: DocumentReference, data: Record<string, unknown>) => {
              hasWritten = true;
              writes.push({ op: 'set', path: (ref as unknown as { path: string }).path, payload: data });
              return txObj;
            },
            update: (ref: DocumentReference, data: Record<string, unknown>) => {
              hasWritten = true;
              writes.push({
                op: 'update',
                path: (ref as unknown as { path: string }).path,
                payload: data,
              });
              return txObj;
            },
            delete: (ref: DocumentReference) => {
              hasWritten = true;
              writes.push({ op: 'delete', path: (ref as unknown as { path: string }).path });
              return txObj;
            },
          } as unknown as Transaction;

          const result = await updateFn(txObj);

          // Verify optimistic snapshot isolation: none of the read docs changed concurrently
          let conflict = false;
          for (const [p, beforeRead] of readSnapshots.entries()) {
            const nowLive = store.docs.get(p);
            if (JSON.stringify(beforeRead) !== JSON.stringify(nowLive)) {
              conflict = true;
              break;
            }
          }
          if (conflict) {
            if (txAttempt === 4) {
              throw new Error('aborted: transaction lock timeout due to concurrent modifications');
            }
            continue;
          }

          if (writes.length === 0) {
            return result;
          }

          const nextDocs = new Map(store.docs);
          const resolvedList: Array<{
            op: 'create' | 'update' | 'delete';
            path: string;
            incoming?: Record<string, unknown>;
            existing?: Record<string, unknown>;
          }> = [];

          for (const w of writes) {
            const existing = nextDocs.get(w.path);
            if (w.op === 'delete') {
              nextDocs.delete(w.path);
              resolvedList.push({ op: 'delete', path: w.path, existing });
            } else if (w.op === 'update') {
              if (!existing) throw new Error(`NOT_FOUND in tx update: ${w.path}`);
              const resolved = store.resolveSentinels(w.payload!, existing);
              nextDocs.set(w.path, resolved);
              resolvedList.push({ op: 'update', path: w.path, incoming: resolved, existing });
            } else {
              const resolved = store.resolveSentinels(w.payload!, undefined);
              nextDocs.set(w.path, resolved);
              resolvedList.push({
                op: existing ? 'update' : 'create',
                path: w.path,
                incoming: resolved,
                existing,
              });
            }
          }

          store.assertCommitRules(activeAuth, resolvedList, nextDocs);
          store.docs.clear();
          for (const [k, v] of nextDocs.entries()) {
            store.docs.set(k, v);
          }
          return result;
        }
        throw new Error('aborted: transaction exhausted retries');
      },
    } as unknown as Partial<FirestoreArchiveOps>;

    return {
      db: {} as unknown as Firestore,
      ops,
      setAuth: (next: MockAdminAuth | null) => {
        activeAuth = next;
      },
    };
  }
}

function makeProfile(id: string, overrides: Partial<PropEvaluationProfile> = {}): PropEvaluationProfile {
  const base = DEFAULT_PROP_EVALUATION_PROFILES[0];
  return {
    ...structuredClone(base),
    id,
    name: `Fictional Profile ${id}`,
    description: 'Failure-injection integrity test profile',
    affiliateUrl: 'https://partner.example.com/?ref=test',
    status: 'active',
    version: 1,
    versionId: `${id}_v1`,
    ...overrides,
  };
}

function makeRequest(id: string): PropEvaluationProfileRequest {
  return {
    id,
    ownerId: 'trader_1',
    requesterDisplayName: 'Trader One',
    requesterEmail: 'trader1@example.com',
    requestedName: 'Custom Apex Sim',
    reason: 'Need a trailing equity drawdown simulator profile for intraday tests.',
    websiteReference: 'https://example.com/rules',
    additionalInfo: '5% daily / 8% trailing',
    submittedAtUtc: '2026-12-08T10:00:00.000Z',
    updatedAtUtc: '2026-12-08T10:00:00.000Z',
    status: 'approved',
    statusMessageToUser: 'Approved for configuration.',
    linkedProfileId: null,
    linkedVersionId: null,
    completedAtUtc: null,
  };
}

test('Publication Integrity: failures before publication, during version write, during audit write, and during request linking roll back cleanly with zero partial exposure', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  // Baseline active v1 profile + approved request
  const initial = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_atomic', { profitObjectivePct: 8 }),
    mode: 'create',
    changeSummary: 'Initial active v1',
    firestoreDb: db,
    firestoreOps: ops,
  });

  mem.docs.set('evaluation_profile_requests/req_atomic_1', {
    ...makeRequest('req_atomic_1'),
    createdAt: 1,
    updatedAt: 1,
  });

  const auditCountBefore = Array.from(mem.docs.keys()).filter((k) =>
    k.startsWith('evaluation_profile_audit_logs/')
  ).length;

  const failPhases = [
    'precheck_reads',
    'before_transaction_commit',
    'stage_parent_profile',
    'supersede_prior_versions',
    'write_version_record',
    'write_admin_notes',
    'write_audit_log',
    'link_approved_request',
  ] as const;

  for (const phase of failPhases) {
    await assert.rejects(
      () =>
        saveCloudEvaluationProfile({
          adminUid: 'admin_1',
          profile: {
            ...initial.profile,
            profitObjectivePct: 12,
            dailyLossLimitPct: 4,
          },
          mode: 'replace_version',
          previousProfile: initial.profile,
          adminNotes: `Attempt failed at ${phase}`,
          requestId: 'req_atomic_1',
          changeSummary: `Attempt failing at ${phase}`,
          firestoreDb: db,
          firestoreOps: ops,
          beforePhase: (currentPhase) => {
            if (currentPhase === phase) {
              throw new Error(`INJECTED_FAILURE_${phase}`);
            }
          },
        }),
      new RegExp(`INJECTED_FAILURE_${phase}`)
    );

    // Assert zero partial publication at EVERY failed phase:
    // 1. Parent stays strictly at v1 with original parameters
    const liveProfiles = await listCloudEvaluationProfiles(false, {
      firestoreDb: db,
      firestoreOps: ops,
    });
    assert.equal(liveProfiles.length, 1);
    assert.equal(liveProfiles[0].version, 1);
    assert.equal(liveProfiles[0].versionId, 'sim_atomic_v1');
    assert.equal(liveProfiles[0].profitObjectivePct, 8);

    // 2. v1 remains published (NOT orphaned superseded) and v2 does NOT exist
    const publicVersions = await listCloudEvaluationProfileVersions('sim_atomic', false, {
      firestoreDb: db,
      firestoreOps: ops,
    });
    assert.equal(publicVersions.length, 1);
    assert.equal(publicVersions[0].versionId, 'sim_atomic_v1');
    assert.equal(publicVersions[0].publicationStatus, 'published');
    assert.equal(mem.docs.has('evaluation_profiles/sim_atomic/versions/sim_atomic_v2'), false);

    // 3. Audit log count unchanged and no internal note leaked/written
    const auditCountAfter = Array.from(mem.docs.keys()).filter((k) =>
      k.startsWith('evaluation_profile_audit_logs/')
    ).length;
    assert.equal(auditCountAfter, auditCountBefore);
    assert.equal(mem.docs.has('evaluation_profile_admin_notes/profile_sim_atomic'), false);

    // 4. Approved request stays uncompleted until publication succeeds
    const reqAfter = mem.docs.get(
      'evaluation_profile_requests/req_atomic_1'
    ) as unknown as PropEvaluationProfileRequest;
    assert.equal(reqAfter.linkedProfileId, null);
    assert.equal(reqAfter.linkedVersionId, null);
    assert.equal(reqAfter.completedAtUtc, null);
  }

  // Creating a DRAFT from an approved request also must NOT mark the request completed
  const draftRes = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_req_draft', { status: 'draft' }),
    mode: 'create',
    requestId: 'req_atomic_1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(draftRes.profile.status, 'draft');
  const reqStillOpen = mem.docs.get(
    'evaluation_profile_requests/req_atomic_1'
  ) as unknown as PropEvaluationProfileRequest;
  assert.equal(reqStillOpen.completedAtUtc, null);
  assert.equal(reqStillOpen.linkedProfileId, null);

  // Successful replace_version now commits parent + v2 + v1->superseded + audit + request link atomically
  const published = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...initial.profile, profitObjectivePct: 12 },
    mode: 'replace_version',
    previousProfile: initial.profile,
    adminNotes: 'Verified v2 configuration',
    requestId: 'req_atomic_1',
    changeSummary: 'Promoted v2 active',
    idempotencyKey: 'idem_atomic_v2',
    firestoreDb: db,
    firestoreOps: ops,
  });

  assert.equal(published.profile.version, 2);
  assert.equal(published.versionRecord.publicationStatus, 'published');
  const allVersions = await listCloudEvaluationProfileVersions('sim_atomic', true, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(allVersions.length, 2);
  const v1 = allVersions.find((v) => v.version === 1)!;
  const v2 = allVersions.find((v) => v.version === 2)!;
  assert.equal(v1.publicationStatus, 'superseded');
  assert.equal(v1.snapshot.profitObjectivePct, 8); // Immutable historical snapshot preserved
  assert.equal(v2.publicationStatus, 'published');
  assert.equal(v2.snapshot.profitObjectivePct, 12);

  const reqCompleted = mem.docs.get(
    'evaluation_profile_requests/req_atomic_1'
  ) as unknown as PropEvaluationProfileRequest;
  assert.equal(reqCompleted.linkedProfileId, 'sim_atomic');
  assert.equal(reqCompleted.linkedVersionId, 'sim_atomic_v2');
  assert.ok(typeof reqCompleted.completedAtUtc === 'string');

  // Repeated publication retry with the same idempotencyKey does NOT create v3 or duplicate audit logs
  const auditCountPostPublish = Array.from(mem.docs.keys()).filter((k) =>
    k.startsWith('evaluation_profile_audit_logs/')
  ).length;
  const repeated = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...initial.profile, profitObjectivePct: 12 },
    mode: 'replace_version',
    previousProfile: initial.profile,
    requestId: 'req_atomic_1',
    idempotencyKey: 'idem_atomic_v2',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(repeated.profile.version, 2);
  assert.equal(repeated.auditLog.id, published.auditLog.id);
  const auditCountAfterRetry = Array.from(mem.docs.keys()).filter((k) =>
    k.startsWith('evaluation_profile_audit_logs/')
  ).length;
  assert.equal(auditCountAfterRetry, auditCountPostPublish);
});

test('Concurrency & Historical Immutability: concurrent admins cannot overwrite each other and 485+ prior versions stay within Firestore 500-op transaction bounds', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  const v1 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_race', { profitObjectivePct: 8 }),
    mode: 'create',
    firestoreDb: db,
    firestoreOps: ops,
  });

  // Scenario A: Interleaved concurrent update detected inside transaction
  let adminBTriggered = false;
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...v1.profile, profitObjectivePct: 15 },
        mode: 'replace_version',
        previousProfile: v1.profile,
        changeSummary: 'Admin A stale v2',
        firestoreDb: db,
        firestoreOps: ops,
        beforePhase: async (phase) => {
          if (phase === 'precheck_reads' && !adminBTriggered) {
            adminBTriggered = true;
            // Admin B sneaks in v2 before Admin A commits
            await saveCloudEvaluationProfile({
              adminUid: 'admin_2',
              profile: { ...v1.profile, profitObjectivePct: 11 },
              mode: 'replace_version',
              previousProfile: v1.profile,
              changeSummary: 'Admin B winner v2',
              firestoreDb: db,
              firestoreOps: ops,
            });
          }
        },
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // Verify Admin B's v2 stayed intact and Admin A did NOT overwrite it with 15%
  const activeAfterRace = (
    await listCloudEvaluationProfiles(true, { firestoreDb: db, firestoreOps: ops })
  )[0];
  assert.equal(activeAfterRace.version, 2);
  assert.equal(activeAfterRace.profitObjectivePct, 11);
  assert.equal(activeAfterRace.updatedByAdminId, 'admin_2');

  // Scenario B: Parallel Promise.all race between two admins starting from the exact same v2 snapshot
  const [r1, r2] = await Promise.allSettled([
    saveCloudEvaluationProfile({
      adminUid: 'admin_1',
      profile: { ...activeAfterRace, dailyLossLimitPct: 3 },
      mode: 'replace_version',
      previousProfile: activeAfterRace,
      firestoreDb: db,
      firestoreOps: ops,
    }),
    saveCloudEvaluationProfile({
      adminUid: 'admin_2',
      profile: { ...activeAfterRace, dailyLossLimitPct: 4.5 },
      mode: 'replace_version',
      previousProfile: activeAfterRace,
      firestoreDb: db,
      firestoreOps: ops,
    }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].status === 'rejected' && rejected[0].reason instanceof ProfilePublicationConflictError);

  // Scenario C: Parallel Promise.all create race on same profileId
  const [c1, c2] = await Promise.allSettled([
    saveCloudEvaluationProfile({
      adminUid: 'admin_1',
      profile: makeProfile('sim_dup_create'),
      mode: 'create',
      firestoreDb: db,
      firestoreOps: ops,
    }),
    saveCloudEvaluationProfile({
      adminUid: 'admin_2',
      profile: makeProfile('sim_dup_create'),
      mode: 'create',
      firestoreDb: db,
      firestoreOps: ops,
    }),
  ]);
  assert.equal([c1, c2].filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal([c1, c2].filter((r) => r.status === 'rejected').length, 1);

  // Scenario D: Pathological 490 legacy simultaneously-published versions respects Firestore 500-op tx limit
  const bulkProfile = makeProfile('sim_many_vers', { version: 491, versionId: 'sim_many_vers_v491' });
  mem.docs.set('evaluation_profiles/sim_many_vers', {
    ...bulkProfile,
    createdAt: 1,
    updatedAt: 1,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  for (let i = 1; i <= 491; i++) {
    mem.docs.set(`evaluation_profiles/sim_many_vers/versions/sim_many_vers_v${i}`, {
      versionId: `sim_many_vers_v${i}`,
      profileId: 'sim_many_vers',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...bulkProfile, version: i, versionId: `sim_many_vers_v${i}` },
      createdAt: i,
      updatedAt: i,
    } as Record<string, unknown>);
  }
  let overflowBatches = 0;
  const v492 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...bulkProfile, profitObjectivePct: 14 },
    mode: 'replace_version',
    previousProfile: bulkProfile,
    firestoreDb: db,
    firestoreOps: ops,
    beforePhase: (phase) => {
      if (phase === 'overflow_supersede_batch') overflowBatches += 1;
    },
  });
  assert.equal(v492.profile.version, 492);
  assert.equal(overflowBatches, 1);
  const postVersions = await listCloudEvaluationProfileVersions('sim_many_vers', true, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(postVersions.filter((v) => v.publicationStatus === 'published').length, 1);
  assert.equal(postVersions.filter((v) => v.publicationStatus === 'superseded').length, 491);
});

test('Recoverable Default Seeding: recovers partial seeding, preserves existing customized profiles, heals missing v1 records, and handles concurrent initializers idempotently', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  const thirdPresetId = DEFAULT_PROP_EVALUATION_PROFILES[2].id;
  const firstPresetId = DEFAULT_PROP_EVALUATION_PROFILES[0].id;

  // 1. Interrupted seeding fails deterministically at preset #3
  await assert.rejects(
    () =>
      seedDefaultEvaluationProfilesIfEmpty('admin_1', {
        firestoreDb: db,
        firestoreOps: ops,
        beforeProfileSeed: (profileId, phase) => {
          if (profileId === thirdPresetId && phase === 'inside_transaction_before_write') {
            throw new Error('SIMULATED_NETWORK_DROP');
          }
        },
      }),
    (err) => {
      assert.ok(err instanceof EvaluationProfileSeedError);
      assert.equal(err.report.createdProfileIds.length, 4); // presets 0,1,3,4 created; #2 failed
      assert.deepEqual(err.report.failedProfiles, [
        { profileId: thirdPresetId, error: 'SIMULATED_NETWORK_DROP' },
      ]);
      assert.equal(err.report.complete, false);
      return true;
    }
  );
  // Preset #3 has zero partial/orphan docs
  assert.equal(mem.docs.has(`evaluation_profiles/${thirdPresetId}`), false);
  assert.equal(mem.docs.has(`evaluation_profiles/${thirdPresetId}/versions/${thirdPresetId}_v1`), false);

  // Admin customizes preset #1 BEFORE recovery runs, and simulate missing _v1 on preset #2
  const secondPresetId = DEFAULT_PROP_EVALUATION_PROFILES[1].id;
  const existingFirst = mem.docs.get(
    `evaluation_profiles/${firstPresetId}`
  ) as unknown as PropEvaluationProfile;
  const editedFirst = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...existingFirst, name: 'Admin Customized Baseline', dailyLossLimitPct: 3.5 },
    mode: 'replace_version',
    previousProfile: existingFirst,
    firestoreDb: db,
    firestoreOps: ops,
  });
  // Simulate orphaned preset #2 parent missing its initial _v1 version doc
  mem.docs.delete(`evaluation_profiles/${secondPresetId}/versions/${secondPresetId}_v1`);

  // 2. Re-running seeding recovers missing preset #3 AND missing _v1 on preset #2 WITHOUT overwriting preset #1
  const recovery = await seedDefaultEvaluationProfilesIfEmpty('admin_2', {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(recovery.complete, true);
  assert.deepEqual(recovery.createdProfileIds, [thirdPresetId]);
  assert.deepEqual(recovery.recoveredVersionProfileIds, [secondPresetId]);
  assert.equal(recovery.failedProfiles.length, 0);

  // Customized preset #1 untouched at v2
  const reloadedFirst = mem.docs.get(
    `evaluation_profiles/${firstPresetId}`
  ) as unknown as PropEvaluationProfile;
  assert.equal(reloadedFirst.version, 2);
  assert.equal(reloadedFirst.name, 'Admin Customized Baseline');
  assert.equal(reloadedFirst.dailyLossLimitPct, 3.5);
  assert.equal(editedFirst.profile.version, 2);

  // Recovered _v1 exists for preset #2
  const recoveredV1 = mem.docs.get(
    `evaluation_profiles/${secondPresetId}/versions/${secondPresetId}_v1`
  ) as unknown as PropEvaluationProfileVersion;
  assert.ok(recoveredV1);
  assert.equal(recoveredV1.publicationStatus, 'published');

  // 3. Repeated idempotent run does zero writes
  const noop = await seedDefaultEvaluationProfilesIfEmpty('admin_1', {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(noop.seeded, false);
  assert.equal(noop.createdProfileIds.length, 0);
  assert.equal(noop.recoveredVersionProfileIds.length, 0);
  assert.equal(noop.skippedExistingProfileIds.length, DEFAULT_PROP_EVALUATION_PROFILES.length);

  // 4. Concurrent initialization by multiple admins on a fresh DB creates exact 5 profiles without conflict
  const freshMem = new InMemoryEvaluationFirestore();
  const fresh = freshMem.createOps();
  const [s1, s2, s3] = await Promise.all([
    seedDefaultEvaluationProfilesIfEmpty('admin_a', {
      firestoreDb: fresh.db,
      firestoreOps: fresh.ops,
    }),
    seedDefaultEvaluationProfilesIfEmpty('admin_b', {
      firestoreDb: fresh.db,
      firestoreOps: fresh.ops,
    }),
    seedDefaultEvaluationProfilesIfEmpty('admin_c', {
      firestoreDb: fresh.db,
      firestoreOps: fresh.ops,
    }),
  ]);
  assert.equal(s1.complete && s2.complete && s3.complete, true);
  const totalCreatedAcrossAdmins =
    s1.createdProfileIds.length + s2.createdProfileIds.length + s3.createdProfileIds.length;
  assert.equal(totalCreatedAcrossAdmins, DEFAULT_PROP_EVALUATION_PROFILES.length);
  const catalog = await listCloudEvaluationProfiles(true, {
    firestoreDb: fresh.db,
    firestoreOps: fresh.ops,
  });
  assert.equal(catalog.length, DEFAULT_PROP_EVALUATION_PROFILES.length);
});

test('Transactional status transitions & request updates keep versions/requests/audit consistent', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  const created = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_status_tx', { status: 'draft' }),
    mode: 'create',
    firestoreDb: db,
    firestoreOps: ops,
  });

  // Activate draft atomically transitions parent -> active & version -> published
  const activated = await transitionCloudProfileStatus({
    adminUid: 'admin_1',
    profile: created.profile,
    nextStatus: 'active',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(activated.status, 'active');
  const versActive = await listCloudEvaluationProfileVersions('sim_status_tx', true, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(versActive[0].publicationStatus, 'published');

  // Deactivate keeps historical published snapshot immutable while hiding parent from ordinary users
  const deactivated = await transitionCloudProfileStatus({
    adminUid: 'admin_1',
    profile: activated,
    nextStatus: 'inactive',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(deactivated.status, 'inactive');
  assert.equal(
    (await listCloudEvaluationProfiles(false, { firestoreDb: db, firestoreOps: ops })).length,
    0
  );

  // Linking request to missing profile rejects cleanly without writing audit log
  mem.docs.set('evaluation_profile_requests/req_tx_1', {
    ...makeRequest('req_tx_1'),
    createdAt: 1,
    updatedAt: 1,
  });
  const auditsBefore = Array.from(mem.docs.keys()).filter((k) =>
    k.startsWith('evaluation_profile_audit_logs/')
  ).length;
  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: 'admin_1',
        requestId: 'req_tx_1',
        nextStatus: 'approved',
        linkedProfileId: 'nonexistent_profile',
        markCompleted: true,
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /missing evaluation profile|cannot be marked completed/i
  );
  const auditsAfter = Array.from(mem.docs.keys()).filter((k) =>
    k.startsWith('evaluation_profile_audit_logs/')
  ).length;
  assert.equal(auditsAfter, auditsBefore);
});

test('Batch 12.6.4: idempotency key fingerprint conflict, overflow recovery, catalog meta fallback, seeding safety, archived guards, and chunked reports', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops, setAuth } = mem.createOps();

  // 1. Uninitialized cloud catalog falls back to defaults for ordinary user; once initialized & deactivated, returns []
  const uninitUserCatalog = await fetchEvaluationProfilesCatalog(
    {
      actor: { uid: 'trader_1', email: 't1@example.com', displayName: 'T1', isAdmin: false },
      useCloud: true,
    },
    { firestoreDb: db, firestoreOps: ops }
  );
  assert.equal(uninitUserCatalog.length, DEFAULT_PROP_EVALUATION_PROFILES.length);
  assert.equal(await isCloudEvaluationCatalogInitialized({ firestoreDb: db, firestoreOps: ops }), false);

  await seedDefaultEvaluationProfilesIfEmpty('admin_1', { firestoreDb: db, firestoreOps: ops });
  assert.equal(await isCloudEvaluationCatalogInitialized({ firestoreDb: db, firestoreOps: ops }), true);

  const seededProfiles = await listCloudEvaluationProfiles(true, { firestoreDb: db, firestoreOps: ops });
  for (const p of seededProfiles) {
    await transitionCloudProfileStatus({
      adminUid: 'admin_1',
      profile: p,
      nextStatus: 'inactive',
      firestoreDb: db,
      firestoreOps: ops,
    });
  }
  const emptiedUserCatalog = await fetchEvaluationProfilesCatalog(
    {
      actor: { uid: 'trader_1', email: 't1@example.com', displayName: 'T1', isAdmin: false },
      useCloud: true,
    },
    { firestoreDb: db, firestoreOps: ops }
  );
  assert.deepEqual(emptiedUserCatalog, []);

  // 2. Idempotency key reuse with altered payload or mode throws ProfilePublicationConflictError
  const p1 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_fp_guard', { profitObjectivePct: 8 }),
    mode: 'create',
    idempotencyKey: 'idem_fp_1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  // Exact replay succeeds
  const p1Replay = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_fp_guard', { profitObjectivePct: 8 }),
    mode: 'create',
    idempotencyKey: 'idem_fp_1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(p1Replay.profile.versionId, p1.profile.versionId);
  // Altered payload with same key fails
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: makeProfile('sim_fp_guard', { profitObjectivePct: 12 }),
        mode: 'create',
        idempotencyKey: 'idem_fp_1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 3. Overflow supersession failure leaves recoverable pendingSupersessionVersionIds and recoverPendingEvaluationProfileSupersessions cleans up
  const overflowProf = makeProfile('sim_overflow_rec', {
    version: 490,
    versionId: 'sim_overflow_rec_v490',
  });
  mem.docs.set('evaluation_profiles/sim_overflow_rec', {
    ...overflowProf,
    createdAt: 1,
    updatedAt: 1,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  for (let i = 1; i <= 490; i++) {
    mem.docs.set(`evaluation_profiles/sim_overflow_rec/versions/sim_overflow_rec_v${i}`, {
      versionId: `sim_overflow_rec_v${i}`,
      profileId: 'sim_overflow_rec',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...overflowProf, version: i, versionId: `sim_overflow_rec_v${i}` },
      createdAt: i,
      updatedAt: i,
    });
  }
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...overflowProf, profitObjectivePct: 15 },
        mode: 'replace_version',
        previousProfile: overflowProf,
        firestoreDb: db,
        firestoreOps: ops,
        beforePhase: (phase) => {
          if (phase === 'overflow_supersede_batch') throw new Error('OVERFLOW_BATCH_DROPPED');
        },
      }),
    /OVERFLOW_BATCH_DROPPED/
  );
  const parentWithPending = mem.docs.get('evaluation_profiles/sim_overflow_rec') as Record<string, unknown>;
  assert.ok(Array.isArray(parentWithPending.pendingSupersessionVersionIds));
  assert.ok((parentWithPending.pendingSupersessionVersionIds as string[]).length > 0);

  const recoveredSup = await recoverPendingEvaluationProfileSupersessions({
    adminUid: 'admin_1',
    profileId: 'sim_overflow_rec',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.ok(recoveredSup.supersededVersionIds.length > 0);
  const clearedParent = mem.docs.get('evaluation_profiles/sim_overflow_rec') as Record<string, unknown>;
  assert.deepEqual(clearedParent.pendingSupersessionVersionIds, []);
  const postOverflowVers = await listCloudEvaluationProfileVersions('sim_overflow_rec', true, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(postOverflowVers.filter((v) => v.publicationStatus === 'published').length, 1);

  // 4. Seeding refuses to synthesize fake v1 for v>1 preset missing v1
  const secondPresetId = DEFAULT_PROP_EVALUATION_PROFILES[1].id;
  const customizedPreset2 = makeProfile(secondPresetId, {
    name: 'Replaced v2 Without v1',
    version: 2,
    versionId: `${secondPresetId}_v2`,
  });
  mem.docs.set(`evaluation_profiles/${secondPresetId}`, {
    ...customizedPreset2,
    createdAt: 1,
    updatedAt: 1,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  mem.docs.set(`evaluation_profiles/${secondPresetId}/versions/${secondPresetId}_v2`, {
    versionId: `${secondPresetId}_v2`,
    profileId: secondPresetId,
    version: 2,
    publicationStatus: 'published',
    publishedAtUtc: '2026-12-01T00:00:00.000Z',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    publishedByAdminId: 'admin_1',
    snapshot: customizedPreset2,
  });
  mem.docs.delete(`evaluation_profiles/${secondPresetId}/versions/${secondPresetId}_v1`);

  await assert.rejects(
    () => seedDefaultEvaluationProfilesIfEmpty('admin_1', { firestoreDb: db, firestoreOps: ops }),
    (err) =>
      err instanceof EvaluationProfileSeedError &&
      err.report.failedProfiles.some((f) => f.profileId === secondPresetId)
  );
  assert.equal(
    mem.docs.has(`evaluation_profiles/${secondPresetId}/versions/${secondPresetId}_v1`),
    false
  );

  // 5. Archived profile direct transition blocked; replace_version allowed; draft with sourceRequestId completes on activate
  mem.docs.set('evaluation_profile_requests/req_draft_act', {
    ...makeRequest('req_draft_act'),
    createdAt: 1,
    updatedAt: 1,
  });
  const reqDraft = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_req_draft', { status: 'draft' }),
    mode: 'create',
    requestId: 'req_draft_act',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const reqAfterDraft = mem.docs.get(
    'evaluation_profile_requests/req_draft_act'
  ) as unknown as PropEvaluationProfileRequest;
  assert.equal(reqAfterDraft.linkedProfileId, null);
  assert.equal(reqAfterDraft.completedAtUtc, null);

  const reqActivated = await transitionCloudProfileStatus({
    adminUid: 'admin_1',
    profile: reqDraft.profile,
    nextStatus: 'active',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const reqAfterActivate = mem.docs.get(
    'evaluation_profile_requests/req_draft_act'
  ) as unknown as PropEvaluationProfileRequest;
  assert.equal(reqAfterActivate.linkedProfileId, 'sim_req_draft');
  assert.equal(reqAfterActivate.linkedVersionId, 'sim_req_draft_v1');
  assert.ok(reqAfterActivate.completedAtUtc);

  const archived = await transitionCloudProfileStatus({
    adminUid: 'admin_1',
    profile: reqActivated,
    nextStatus: 'archived',
    firestoreDb: db,
    firestoreOps: ops,
  });
  await assert.rejects(
    () =>
      transitionCloudProfileStatus({
        adminUid: 'admin_1',
        profile: archived,
        nextStatus: 'active',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /archived profile/i
  );
  const replacedFromArchived = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...archived, status: 'active', profitObjectivePct: 11 },
    mode: 'replace_version',
    previousProfile: archived,
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(replacedFromArchived.profile.version, 2);
  assert.equal(replacedFromArchived.profile.status, 'active');

  // Invalid request transition blocked
  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: 'admin_1',
        requestId: 'req_draft_act',
        nextStatus: 'rejected',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /transition|approved/i
  );

  // 6. Chunked evaluation report overwrite cleanly replaces generation chunks & shrinks cleanly
  setAuth({ uid: 'admin_1', emailVerified: true, isAdmin: true });
  const makeTimeline = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      timestampUtc: new Date(Date.UTC(2026, 11, 1) + idx * 3600_000).toISOString(),
      balance: 100_000 + idx * 10,
      equity: 100_000 + idx * 10,
      dailyLossFloor: 95_000,
      overallLossFloor: 90_000,
      profitTargetLevel: 108_000,
      dailyDrawdownPct: 0.5,
      overallDrawdownPct: 0.5,
    }));
  const largeReport = {
    id: 'rep_chunk_test_1',
    ownerId: 'trader_1',
    strategyId: 'strat_1',
    strategyName: 'Strat One',
    symbol: 'EURUSD',
    timeframe: 'H1',
    datasetProvider: 'Synth',
    isSyntheticData: true,
    evaluatedAtUtc: '2026-12-09T01:00:00.000Z',
    batchHash: 'h1',
    summary: {
      totalProfilesTested: 3,
      simulatedPasses: 2,
      simulatedFails: 1,
      compliantEndedCount: 2,
    },
    results: Array.from({ length: 3 }, (_, i) => ({
      profileId: `p_${i}`,
      profileName: `Profile ${i}`,
      timeline: makeTimeline(1200),
    })),
  } as unknown as Parameters<typeof saveCloudUserEvaluationReport>[1];

  await saveCloudUserEvaluationReport('trader_1', largeReport, { firestoreDb: db, firestoreOps: ops });
  const gen1Manifest = mem.docs.get('users/trader_1/evaluation_reports/rep_chunk_test_1') as Record<string, unknown>;
  const gen1Chunks = gen1Manifest.activeChunkIds as string[];
  assert.ok(Array.isArray(gen1Chunks) && gen1Chunks.length > 0);
  const loadedGen1 = await loadCloudUserEvaluationReports('trader_1', 'strat_1', {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(loadedGen1[0].results.length, 3);
  assert.equal(loadedGen1[0].results[0].timeline.length, 1200);

  // Shrink report down to 1 small result (0 chunks, inline)
  const smallReport = {
    ...largeReport,
    batchHash: 'h2',
    results: [{ profileId: 'p_only', profileName: 'Only Profile', timeline: makeTimeline(5) }],
  } as unknown as Parameters<typeof saveCloudUserEvaluationReport>[1];
  await saveCloudUserEvaluationReport('trader_1', smallReport, { firestoreDb: db, firestoreOps: ops });
  const loadedGen2 = await loadCloudUserEvaluationReports('trader_1', 'strat_1', {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(loadedGen2[0].results.length, 1);
  assert.equal((loadedGen2[0].results[0] as unknown as { profileId: string }).profileId, 'p_only');
  assert.equal(loadedGen2[0].results[0].timeline.length, 5);
  // Verify all old gen1 chunk docs were deleted
  for (const oldChunkId of gen1Chunks) {
    assert.equal(
      mem.docs.has(`users/trader_1/evaluation_reports/rep_chunk_test_1/chunks/${oldChunkId}`),
      false
    );
  }
});

test('Batch 12.6.5 P0 #1: fail-closed legacy idempotency rejects unverifiable audit logs and all key collisions without mutating history', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  mem.docs.set('evaluation_profile_requests/req_b1265', {
    ...makeRequest('req_b1265'),
    createdAt: 1,
    updatedAt: 1,
  });
  mem.docs.set('evaluation_profile_requests/req_b1265_other', {
    ...makeRequest('req_b1265_other'),
    createdAt: 1,
    updatedAt: 1,
  });

  const v1 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 8, status: 'active' }),
    mode: 'create',
    requestId: 'req_b1265',
    idempotencyKey: 'idem_b1265_v1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.ok(v1.auditLog.operationFingerprint);
  assert.equal(v1.auditLog.operationMode, 'create');

  // 1. Exact retry with complete matching metadata succeeds cleanly
  const exactRetry = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 8, status: 'active' }),
    mode: 'create',
    requestId: 'req_b1265',
    idempotencyKey: 'idem_b1265_v1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(exactRetry.profile.versionId, v1.profile.versionId);

  // 2. Collision: altered payload
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 14, status: 'active' }),
        mode: 'create',
        requestId: 'req_b1265',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 3. Collision: altered mode
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...v1.profile, profitObjectivePct: 8 },
        mode: 'replace_version',
        previousProfile: v1.profile,
        requestId: 'req_b1265',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 4. Collision: altered profileId
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: makeProfile('sim_b1265_other', { profitObjectivePct: 8, status: 'active' }),
        mode: 'create',
        requestId: 'req_b1265',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 5. Collision: altered/omitted requestId
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 8, status: 'active' }),
        mode: 'create',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 8, status: 'active' }),
        mode: 'create',
        requestId: 'req_b1265_other',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 6. Collision: different adminUid
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_2',
        profile: makeProfile('sim_b1265_idem', { profitObjectivePct: 8, status: 'active' }),
        mode: 'create',
        requestId: 'req_b1265',
        idempotencyKey: 'idem_b1265_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 7. Collision: replace_version key reused across versions (v1->v2 key reused for v2->v3)
  const v2 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...v1.profile, profitObjectivePct: 11 },
    mode: 'replace_version',
    previousProfile: v1.profile,
    idempotencyKey: 'idem_b1265_v2',
    firestoreDb: db,
    firestoreOps: ops,
  });
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...v2.profile, profitObjectivePct: 11 },
        mode: 'replace_version',
        previousProfile: v2.profile,
        idempotencyKey: 'idem_b1265_v2',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 8. Legacy audit log WITHOUT operationFingerprint MUST fail closed and never mutate audit/profile
  const legacyProf = makeProfile('sim_legacy_b1265', { profitObjectivePct: 8, status: 'active' });
  mem.docs.set('evaluation_profiles/sim_legacy_b1265', {
    ...legacyProf,
    createdAt: 1,
    updatedAt: 1,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  mem.docs.set('evaluation_profiles/sim_legacy_b1265/versions/sim_legacy_b1265_v1', {
    versionId: 'sim_legacy_b1265_v1',
    profileId: 'sim_legacy_b1265',
    version: 1,
    publicationStatus: 'published',
    publishedAtUtc: '2026-12-01T00:00:00.000Z',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    publishedByAdminId: 'admin_1',
    snapshot: legacyProf,
  });
  const legacyAuditBefore: Record<string, unknown> = {
    id: 'audit_legacy_no_fp',
    adminUid: 'admin_1',
    action: 'profile_created',
    profileId: 'sim_legacy_b1265',
    profileName: legacyProf.name,
    previousVersion: null,
    newVersion: 1,
    changedParameters: ['created'],
    timestampUtc: '2026-12-01T00:00:00.000Z',
    publicationStatus: 'active',
  };
  mem.docs.set('evaluation_profile_audit_logs/audit_legacy_no_fp', structuredClone(legacyAuditBefore));

  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: legacyProf,
        mode: 'create',
        idempotencyKey: 'legacy_no_fp',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  // Historical audit log and parent profile remained untouched
  assert.deepEqual(mem.docs.get('evaluation_profile_audit_logs/audit_legacy_no_fp'), legacyAuditBefore);
  assert.equal((mem.docs.get('evaluation_profiles/sim_legacy_b1265') as Record<string, unknown>).version, 1);
});

test('Batch 12.6.5 P0 #2: automatic recoverable overflow supersession resumes after partial failure, handles concurrency safely, and blocks non-admins', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  const adminCtx = {
    actor: { uid: 'admin_1', email: 'admin@example.com', displayName: 'Admin', isAdmin: true },
    useCloud: true,
  };
  const traderCtx = {
    actor: { uid: 'trader_1', email: 't1@example.com', displayName: 'Trader', isAdmin: false },
    useCloud: true,
  };

  // Ordinary users are blocked from invoking admin overflow recovery
  await assert.rejects(
    () => recoverAdminPendingSupersessions(traderCtx, [], { firestoreDb: db, firestoreOps: ops }),
    /PERMISSION_DENIED/i
  );

  // Seed profile at v7 with 6 stale published prior versions pending supersession
  const pendingIds: string[] = [];
  const baseProf = makeProfile('sim_b1265_rec', {
    version: 7,
    versionId: 'sim_b1265_rec_v7',
    profitObjectivePct: 10,
  });
  for (let i = 1; i <= 7; i++) {
    const vid = `sim_b1265_rec_v${i}`;
    if (i < 7) pendingIds.push(vid);
    mem.docs.set(`evaluation_profiles/sim_b1265_rec/versions/${vid}`, {
      versionId: vid,
      profileId: 'sim_b1265_rec',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...baseProf, version: i, versionId: vid, profitObjectivePct: i === 1 ? 8 : 10 },
      createdAt: i,
      updatedAt: i,
    });
  }
  mem.docs.set('evaluation_profiles/sim_b1265_rec', {
    ...baseProf,
    pendingSupersessionVersionIds: pendingIds,
    createdAt: 1,
    updatedAt: 7,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });

  // 1. Mid-recovery failure on batch 2 preserves remaining pending IDs
  let batchCalls = 0;
  const partialSummary = await recoverAdminPendingSupersessions(adminCtx, undefined, {
    batchSize: 2,
    beforeBatch: () => {
      batchCalls += 1;
      if (batchCalls === 2) {
        throw new Error('INTERRUPTED_RECOVERY_BATCH_2');
      }
    },
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.deepEqual(partialSummary.detectedProfileIds, ['sim_b1265_rec']);
  assert.deepEqual(partialSummary.recoveredProfileIds, []);
  assert.equal(partialSummary.failedProfiles.length, 1);
  assert.match(partialSummary.failedProfiles[0].error, /INTERRUPTED_RECOVERY_BATCH_2/);

  // Parent still lists pending IDs while batch 1 (v1, v2) stayed committed
  const midParent = mem.docs.get('evaluation_profiles/sim_b1265_rec') as unknown as PropEvaluationProfile;
  assert.ok((midParent.pendingSupersessionVersionIds?.length ?? 0) > 0);
  assert.equal(
    (mem.docs.get('evaluation_profiles/sim_b1265_rec/versions/sim_b1265_rec_v1') as Record<string, unknown>)
      .publicationStatus,
    'superseded'
  );
  assert.equal(
    (mem.docs.get('evaluation_profiles/sim_b1265_rec/versions/sim_b1265_rec_v3') as Record<string, unknown>)
      .publicationStatus,
    'published'
  );

  // 2. Subsequent admin session resumes recovery in bounded batches and clears pending IDs
  const loadedProfiles = await fetchEvaluationProfilesCatalog(adminCtx, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.deepEqual(
    detectPendingSupersessionProfiles(loadedProfiles).map((p) => p.id),
    ['sim_b1265_rec']
  );

  const resumedSummary = await recoverAdminPendingSupersessions(adminCtx, loadedProfiles, {
    batchSize: 2,
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.deepEqual(resumedSummary.recoveredProfileIds, ['sim_b1265_rec']);
  assert.equal(resumedSummary.failedProfiles.length, 0);
  assert.equal(resumedSummary.totalVersionsSuperseded, 4); // v3..v6

  const postParent = mem.docs.get('evaluation_profiles/sim_b1265_rec') as unknown as PropEvaluationProfile;
  assert.deepEqual(postParent.pendingSupersessionVersionIds, []);
  assert.equal(postParent.profitObjectivePct, 10);
  assert.equal(
    (
      (mem.docs.get('evaluation_profiles/sim_b1265_rec/versions/sim_b1265_rec_v1') as Record<string, unknown>)
        .snapshot as PropEvaluationProfile
    ).profitObjectivePct,
    8
  );

  // Idempotent repeat call does nothing
  const noopSummary = await recoverAdminPendingSupersessions(adminCtx, undefined, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.deepEqual(noopSummary.detectedProfileIds, []);
  assert.equal(noopSummary.totalVersionsSuperseded, 0);

  // 3. Concurrent publish adding new pending ID during cleanup never gets wiped out
  const concProf = makeProfile('sim_b1265_conc', {
    version: 3,
    versionId: 'sim_b1265_conc_v3',
  });
  mem.docs.set('evaluation_profiles/sim_b1265_conc', {
    ...concProf,
    pendingSupersessionVersionIds: ['sim_b1265_conc_v1', 'sim_b1265_conc_v2'],
    createdAt: 1,
    updatedAt: 3,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  for (let i = 1; i <= 3; i++) {
    mem.docs.set(`evaluation_profiles/sim_b1265_conc/versions/sim_b1265_conc_v${i}`, {
      versionId: `sim_b1265_conc_v${i}`,
      profileId: 'sim_b1265_conc',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...concProf, version: i, versionId: `sim_b1265_conc_v${i}` },
      createdAt: i,
      updatedAt: i,
    });
  }

  const concResult = await recoverPendingEvaluationProfileSupersessions({
    adminUid: 'admin_1',
    profileId: 'sim_b1265_conc',
    beforeCleanupTx: () => {
      const curr = mem.docs.get('evaluation_profiles/sim_b1265_conc') as Record<string, unknown>;
      mem.docs.set('evaluation_profiles/sim_b1265_conc', {
        ...curr,
        pendingSupersessionVersionIds: [
          'sim_b1265_conc_v1',
          'sim_b1265_conc_v2',
          'sim_b1265_conc_v99_concurrent',
        ],
      });
    },
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(concResult.clearedPending, false);
  assert.deepEqual(concResult.remainingPendingIds, ['sim_b1265_conc_v99_concurrent']);
  const concParentAfter = mem.docs.get('evaluation_profiles/sim_b1265_conc') as unknown as PropEvaluationProfile;
  assert.deepEqual(concParentAfter.pendingSupersessionVersionIds, ['sim_b1265_conc_v99_concurrent']);
});

