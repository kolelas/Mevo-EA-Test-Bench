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
  isAdminUser,
  isCloudEvaluationCatalogInitialized,
  listCloudEvaluationProfiles,
  listCloudEvaluationProfileVersions,
  loadCloudUserEvaluationReports,
  recoverPendingEvaluationProfileSupersessions,
  resolveAdminAccess,
  saveCloudEvaluationProfile,
  saveCloudUserEvaluationReport,
  seedDefaultEvaluationProfilesIfEmpty,
  transitionCloudProfileStatus,
  updateCloudProfileRequestStatus,
  type FirestoreArchiveOps,
} from '../firebase';
import {
  createAdminEditorSubmissionCoordinator,
  createAdminSubmissionSignature,
  detectPendingSupersessionProfiles,
  fetchEvaluationProfilesCatalog,
  recoverAdminPendingSupersessions,
  saveAdminEvaluationProfile,
} from '../utils/propGovernanceClient';
import {
  saveLocalEvaluationProfile,
  updateLocalProfileRequestStatus,
} from '../utils/propGovernanceStore';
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
        if (item.op === 'update' && item.incoming) {
          if (item.incoming.linkedVersionId && !item.incoming.linkedProfileId) {
            throw new Error(
              'PERMISSION_DENIED: request linkedVersionId requires linkedProfileId'
            );
          }
          if (item.incoming.linkedProfileId) {
            const linkedId = String(item.incoming.linkedProfileId);
            const parentDoc = postDocs.get(`evaluation_profiles/${linkedId}`);
            if (!parentDoc) {
              throw new Error(
                `PERMISSION_DENIED: request linkedProfileId "${linkedId}" does not exist after commit`
              );
            }
            if (item.incoming.linkedVersionId) {
              const verId = String(item.incoming.linkedVersionId);
              const verDoc = postDocs.get(`evaluation_profiles/${linkedId}/versions/${verId}`);
              if (!verDoc) {
                throw new Error(
                  `PERMISSION_DENIED: request linkedVersionId "${verId}" does not exist after commit`
                );
              }
              if (item.incoming.completedAtUtc != null) {
                if (
                  parentDoc.status !== 'active' ||
                  parentDoc.versionId !== verId ||
                  verDoc.publicationStatus !== 'published'
                ) {
                  throw new Error(
                    'PERMISSION_DENIED: completed request must link to an active profile and published current version'
                  );
                }
              }
            } else if (item.incoming.completedAtUtc != null) {
              throw new Error('PERMISSION_DENIED: completed request requires linkedVersionId');
            }
          } else if (item.incoming.completedAtUtc != null) {
            throw new Error('PERMISSION_DENIED: completed request requires linkedProfileId');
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
    adminNotes: 'Verified v2 configuration',
    requestId: 'req_atomic_1',
    changeSummary: 'Promoted v2 active',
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

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

test('Batch 12.6.6 HIGH-01 & LOW-01: concurrent overflow recovery transactions stay atomic and saveCloudEvaluationProfile returns real remainingPendingIds', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  // Seed active profile at v6 with 5 prior published versions
  const baseProf = makeProfile('sim_h01', { version: 6, versionId: 'sim_h01_v6', profitObjectivePct: 14 });
  const pendingIds = Array.from({ length: 5 }, (_, idx) => `sim_h01_v${idx + 1}`);
  for (let i = 1; i <= 6; i++) {
    const vid = `sim_h01_v${i}`;
    mem.docs.set(`evaluation_profiles/sim_h01/versions/${vid}`, {
      versionId: vid,
      profileId: 'sim_h01',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...baseProf, version: i, versionId: vid },
      createdAt: i,
      updatedAt: i,
    });
  }
  mem.docs.set('evaluation_profiles/sim_h01', {
    ...baseProf,
    pendingSupersessionVersionIds: pendingIds,
    createdAt: 1,
    updatedAt: 6,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });

  // Two concurrent workers recover overlapping slices safely without corrupting v6 or leaving stale pending IDs
  const [r1, r2] = await Promise.all([
    recoverPendingEvaluationProfileSupersessions({
      adminUid: 'admin_1',
      profileId: 'sim_h01',
      batchSize: 2,
      firestoreDb: db,
      firestoreOps: ops,
    }),
    recoverPendingEvaluationProfileSupersessions({
      adminUid: 'admin_1',
      profileId: 'sim_h01',
      batchSize: 2,
      firestoreDb: db,
      firestoreOps: ops,
    }),
  ]);
  assert.equal(r1.remainingPendingIds.length, 0);
  assert.equal(r2.remainingPendingIds.length, 0);
  const parentAfterConc = mem.docs.get('evaluation_profiles/sim_h01') as unknown as PropEvaluationProfile;
  assert.deepEqual(parentAfterConc.pendingSupersessionVersionIds, []);
  const versConc = await listCloudEvaluationProfileVersions('sim_h01', true, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(versConc.filter((v) => v.publicationStatus === 'published').length, 1);
  assert.equal(versConc.find((v) => v.version === 6)?.publicationStatus, 'published');

  // LOW-01: saveCloudEvaluationProfile returns real remainingPendingIds on profile if overflow recovery leaves concurrent pending IDs
  const low01Prof = makeProfile('sim_low01', { version: 490, versionId: 'sim_low01_v490' });
  for (let i = 1; i <= 490; i++) {
    mem.docs.set(`evaluation_profiles/sim_low01/versions/sim_low01_v${i}`, {
      versionId: `sim_low01_v${i}`,
      profileId: 'sim_low01',
      version: i,
      publicationStatus: 'published',
      publishedAtUtc: '2026-12-01T00:00:00.000Z',
      createdAtUtc: '2026-12-01T00:00:00.000Z',
      publishedByAdminId: 'admin_1',
      snapshot: { ...low01Prof, version: i, versionId: `sim_low01_v${i}` },
      createdAt: i,
      updatedAt: i,
    });
  }
  mem.docs.set('evaluation_profiles/sim_low01', {
    ...low01Prof,
    createdAt: 1,
    updatedAt: 490,
    createdByAdminId: 'admin_1',
    updatedByAdminId: 'admin_1',
  });
  let txCounter = 0;
  const origRunTx = ops.runTransaction as (tDb: unknown, fn: unknown) => Promise<unknown>;
  const wrappedLow01Ops: Partial<FirestoreArchiveOps> = {
    ...ops,
    runTransaction: (async (tDb: unknown, fn: unknown) => {
      txCounter += 1;
      // Inject a concurrently published pending version right before the final cleanup tx of recoverPendingEvaluationProfileSupersessions
      if (txCounter === 3) {
        const curr = mem.docs.get('evaluation_profiles/sim_low01') as Record<string, unknown>;
        mem.docs.set('evaluation_profiles/sim_low01', {
          ...curr,
          pendingSupersessionVersionIds: [
            ...((curr.pendingSupersessionVersionIds as string[]) || []),
            'sim_low01_v999_unrecovered',
          ],
        });
        mem.docs.set('evaluation_profiles/sim_low01/versions/sim_low01_v999_unrecovered', {
          versionId: 'sim_low01_v999_unrecovered',
          profileId: 'sim_low01',
          version: 999,
          publicationStatus: 'published',
          publishedAtUtc: '2026-12-01T00:00:00.000Z',
          createdAtUtc: '2026-12-01T00:00:00.000Z',
          publishedByAdminId: 'admin_1',
          snapshot: { ...low01Prof, version: 999, versionId: 'sim_low01_v999_unrecovered' },
        });
      }
      return origRunTx(tDb, fn);
    }) as FirestoreArchiveOps['runTransaction'],
  };
  const savedLow01 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...low01Prof, profitObjectivePct: 16 },
    mode: 'replace_version',
    previousProfile: low01Prof,
    firestoreDb: db,
    firestoreOps: wrappedLow01Ops,
  });
  assert.deepEqual(savedLow01.profile.pendingSupersessionVersionIds, ['sim_low01_v999_unrecovered']);
});

test('Batch 12.6.6 HIGH-02: submission coordinator generates deterministic per-submission idempotency keys, rotates on edits, and deduplicates cloud & local saves', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();
  const adminCtx = {
    actor: { uid: 'admin_1', email: 'admin@example.com', displayName: 'Admin', isAdmin: true },
    useCloud: true,
  };

  let seq = 0;
  const coord = createAdminEditorSubmissionCoordinator(() => `adm_key_${++seq}`);
  const draft = makeProfile('sim_h02', { status: 'draft', profitObjectivePct: 9 });
  const sig1 = createAdminSubmissionSignature({
    mode: 'create',
    profile: draft,
    changeSummary: 'Initial draft',
    adminNotes: 'Note A',
  });
  const key1 = coord.resolveKey(sig1);
  // Retrying same submission payload reuses identical key
  assert.equal(coord.resolveKey(sig1), key1);

  // Material change rotates to a fresh key
  const sigEdited = createAdminSubmissionSignature({
    mode: 'create',
    profile: { ...draft, profitObjectivePct: 11 },
    changeSummary: 'Initial draft',
    adminNotes: 'Note A',
  });
  const key2 = coord.resolveKey(sigEdited);
  assert.notEqual(key2, key1);
  assert.equal(coord.resolveKey(sigEdited), key2);

  // Cloud: simultaneous duplicate saves with same coordinator key create exactly 1 profile & 1 audit log
  const [s1, s2] = await Promise.all([
    saveAdminEvaluationProfile(
      adminCtx,
      {
        profile: { ...draft, profitObjectivePct: 11 },
        mode: 'create',
        changeSummary: 'Initial draft',
        adminNotes: 'Note A',
        idempotencyKey: key2,
      },
      { firestoreDb: db, firestoreOps: ops }
    ),
    saveAdminEvaluationProfile(
      adminCtx,
      {
        profile: { ...draft, profitObjectivePct: 11 },
        mode: 'create',
        changeSummary: 'Initial draft',
        adminNotes: 'Note A',
        idempotencyKey: key2,
      },
      { firestoreDb: db, firestoreOps: ops }
    ),
  ]);
  assert.equal(s1.auditLog.id, s2.auditLog.id);
  assert.equal(
    Array.from(mem.docs.keys()).filter((k) => k.startsWith('evaluation_profile_audit_logs/')).length,
    1
  );

  // Local store: repeated saveLocalEvaluationProfile with same idempotencyKey deduplicates & rejects payload conflict
  const storage = createMemoryStorage();
  const localProf = makeProfile('sim_h02_local', { status: 'draft', profitObjectivePct: 9 });
  const l1 = saveLocalEvaluationProfile({
    actor: adminCtx.actor,
    profile: localProf,
    mode: 'create',
    changeSummary: 'Local init',
    adminNotes: 'Local note',
    idempotencyKey: 'local_key_1',
    storageOverride: storage,
  });
  const l2 = saveLocalEvaluationProfile({
    actor: adminCtx.actor,
    profile: localProf,
    mode: 'create',
    changeSummary: 'Local init',
    adminNotes: 'Local note',
    idempotencyKey: 'local_key_1',
    storageOverride: storage,
  });
  assert.equal(l1.auditLog.id, l2.auditLog.id);
  assert.throws(
    () =>
      saveLocalEvaluationProfile({
        actor: adminCtx.actor,
        profile: { ...localProf, profitObjectivePct: 12 },
        mode: 'create',
        changeSummary: 'Local init',
        adminNotes: 'Local note',
        idempotencyKey: 'local_key_1',
        storageOverride: storage,
      }),
    /ProfilePublicationConflictError|altered/i
  );

  coord.reset();
  assert.equal(coord.getCurrent(), null);
});

test('Batch 12.6.6 MED-HIGH-01: canonical fingerprint covers all inputs, audit log ID mapping is injective, and replay checks committed state', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  // 1. Explicit effectiveDateUtc collisions & metadata sensitivity (changeSummary, adminNotes, adminUid)
  const prof = makeProfile('sim_mh01', {
    status: 'active',
    effectiveDateUtc: '2026-12-20T00:00:00.000Z',
  });
  const first = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: prof,
    mode: 'create',
    changeSummary: 'Summary One',
    adminNotes: 'Internal One',
    idempotencyKey: 'mh01_create',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(first.profile.effectiveDateUtc, '2026-12-20T00:00:00.000Z');

  // Altered effectiveDateUtc -> conflict
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...prof, effectiveDateUtc: '2026-12-21T00:00:00.000Z' },
        mode: 'create',
        changeSummary: 'Summary One',
        adminNotes: 'Internal One',
        idempotencyKey: 'mh01_create',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  // Altered changeSummary -> conflict
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: prof,
        mode: 'create',
        changeSummary: 'Summary Two',
        adminNotes: 'Internal One',
        idempotencyKey: 'mh01_create',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  // Altered adminNotes -> conflict
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: prof,
        mode: 'create',
        changeSummary: 'Summary One',
        adminNotes: 'Internal Two',
        idempotencyKey: 'mh01_create',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
  // Different adminUid -> conflict
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_2',
        profile: prof,
        mode: 'create',
        changeSummary: 'Summary One',
        adminNotes: 'Internal One',
        idempotencyKey: 'mh01_create',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 2. Active create with omitted effectiveDateUtc populates timestampUtc; replay with EITHER omitted OR populated effectiveDateUtc succeeds
  const profAutoEff = makeProfile('sim_mh01_eff', { status: 'active', effectiveDateUtc: undefined });
  const createdAuto = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: profAutoEff,
    mode: 'create',
    changeSummary: 'Auto eff',
    idempotencyKey: 'mh01_auto_eff',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const replayPopulated = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...profAutoEff, effectiveDateUtc: createdAuto.auditLog.timestampUtc },
    mode: 'create',
    changeSummary: 'Auto eff',
    idempotencyKey: 'mh01_auto_eff',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(replayPopulated.auditLog.id, createdAuto.auditLog.id);

  // 3. replace_version retry without previousProfile succeeds for v1->v2 retry, while v2->v3 rejects as conflict
  const repV2 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...first.profile, profitObjectivePct: 14 },
    mode: 'replace_version',
    previousProfile: first.profile,
    changeSummary: 'Bump v2',
    idempotencyKey: 'mh01_v2',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const repV2RetryNoPrev = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: { ...first.profile, profitObjectivePct: 14 },
    mode: 'replace_version',
    changeSummary: 'Bump v2',
    idempotencyKey: 'mh01_v2',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(repV2RetryNoPrev.profile.version, 2);
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: { ...repV2.profile, profitObjectivePct: 14 },
        mode: 'replace_version',
        previousProfile: repV2.profile,
        changeSummary: 'Bump v2',
        idempotencyKey: 'mh01_v2',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );

  // 4. Injective audit log ID mapping: 'foo' vs 'audit_foo' and long keys >122 chars do NOT collide
  const pFoo = makeProfile('sim_inj_1', { status: 'draft' });
  const pAuditFoo = makeProfile('sim_inj_2', { status: 'draft' });
  const a1 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: pFoo,
    mode: 'create',
    idempotencyKey: 'foo_inj',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const a2 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: pAuditFoo,
    mode: 'create',
    idempotencyKey: 'audit_foo_inj',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.notEqual(a1.auditLog.id, a2.auditLog.id);

  const longPrefix = 'k'.repeat(123);
  const b1 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_inj_3', { status: 'draft' }),
    mode: 'create',
    idempotencyKey: `${longPrefix}A`,
    firestoreDb: db,
    firestoreOps: ops,
  });
  const b2 = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_inj_4', { status: 'draft' }),
    mode: 'create',
    idempotencyKey: `${longPrefix}B`,
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.notEqual(b1.auditLog.id, b2.auditLog.id);

  // 5. Post-commit state divergence (parent mutated without changing version/status) fails replay
  const pParent = mem.docs.get('evaluation_profiles/sim_inj_1') as Record<string, unknown>;
  mem.docs.set('evaluation_profiles/sim_inj_1', { ...pParent, profitObjectivePct: 99 });
  await assert.rejects(
    () =>
      saveCloudEvaluationProfile({
        adminUid: 'admin_1',
        profile: pFoo,
        mode: 'create',
        idempotencyKey: 'foo_inj',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    (err) => err instanceof ProfilePublicationConflictError
  );
});

test('Batch 12.6.6 MED-01 & MED-02: strict request completion linkage & resilient admin catalog seeding warning', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  // MED-01: Create draft profile and test request linkage invariants
  const draftRes = await saveCloudEvaluationProfile({
    adminUid: 'admin_1',
    profile: makeProfile('sim_med01', { status: 'draft' }),
    mode: 'create',
    firestoreDb: db,
    firestoreOps: ops,
  });
  mem.docs.set('evaluation_profile_requests/req_med01', {
    ...makeRequest('req_med01'),
    createdAt: 1,
    updatedAt: 1,
  });

  // linkedVersionId without linkedProfileId rejected
  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: 'admin_1',
        requestId: 'req_med01',
        nextStatus: 'approved',
        linkedVersionId: 'sim_med01_v1',
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /without linkedProfileId/i
  );

  // markCompleted against draft profile rejected
  await assert.rejects(
    () =>
      updateCloudProfileRequestStatus({
        adminUid: 'admin_1',
        requestId: 'req_med01',
        nextStatus: 'approved',
        linkedProfileId: 'sim_med01',
        linkedVersionId: 'sim_med01_v1',
        markCompleted: true,
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /is active|published/i
  );

  // Non-completed approved link to draft succeeds, then completion succeeds once activated
  const linkedDraft = await updateCloudProfileRequestStatus({
    adminUid: 'admin_1',
    requestId: 'req_med01',
    nextStatus: 'approved',
    linkedProfileId: 'sim_med01',
    linkedVersionId: 'sim_med01_v1',
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(linkedDraft.completedAtUtc, null);

  await transitionCloudProfileStatus({
    adminUid: 'admin_1',
    profile: draftRes.profile,
    nextStatus: 'active',
    firestoreDb: db,
    firestoreOps: ops,
  });
  const completedReq = await updateCloudProfileRequestStatus({
    adminUid: 'admin_1',
    requestId: 'req_med01',
    nextStatus: 'approved',
    markCompleted: true,
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.ok(completedReq.completedAtUtc);

  // Local store parity for MED-01
  const storage = createMemoryStorage();
  const localDraft = saveLocalEvaluationProfile({
    actor: { uid: 'admin_1', email: 'admin@example.com', displayName: 'Admin', isAdmin: true },
    profile: makeProfile('sim_med01_local', { status: 'draft' }),
    mode: 'create',
    storageOverride: storage,
  });
  const rawDb = JSON.parse(storage.getItem('mevo_prop_eval_governance_v1')!);
  rawDb.requests['req_local_med01'] = makeRequest('req_local_med01');
  storage.setItem('mevo_prop_eval_governance_v1', JSON.stringify(rawDb));
  assert.throws(
    () =>
      updateLocalProfileRequestStatus({
        actor: { uid: 'admin_1', email: 'admin@example.com', displayName: 'Admin', isAdmin: true },
        requestId: 'req_local_med01',
        nextStatus: 'approved',
        linkedProfileId: localDraft.profile.id,
        linkedVersionId: localDraft.profile.versionId!,
        markCompleted: true,
        storageOverride: storage,
      }),
    /is active/i
  );

  // MED-02: Partial preset missing v1 triggers EvaluationProfileSeedError on direct seed,
  // while fetchEvaluationProfilesCatalog invokes onSeedError and still returns valid catalog profiles
  const brokenPresetId = DEFAULT_PROP_EVALUATION_PROFILES[0].id;
  const v2Preset = makeProfile(brokenPresetId, { version: 2, versionId: `${brokenPresetId}_v2` });
  mem.docs.set(`evaluation_profiles/${brokenPresetId}`, { ...v2Preset, createdAt: 1, updatedAt: 1 });
  mem.docs.set(`evaluation_profiles/${brokenPresetId}/versions/${brokenPresetId}_v2`, {
    versionId: `${brokenPresetId}_v2`,
    profileId: brokenPresetId,
    version: 2,
    publicationStatus: 'published',
    publishedAtUtc: '2026-12-01T00:00:00.000Z',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    publishedByAdminId: 'admin_1',
    snapshot: v2Preset,
  });

  let capturedSeedError: unknown = null;
  const adminCtx = {
    actor: { uid: 'admin_1', email: 'admin@example.com', displayName: 'Admin', isAdmin: true },
    useCloud: true,
  };
  const catalog = await fetchEvaluationProfilesCatalog(adminCtx, {
    firestoreDb: db,
    firestoreOps: ops,
    onSeedError: (err) => {
      capturedSeedError = err;
    },
  });
  assert.ok(capturedSeedError instanceof EvaluationProfileSeedError);
  assert.ok(catalog.length >= DEFAULT_PROP_EVALUATION_PROFILES.length);
  assert.equal(mem.docs.has(`evaluation_profiles/${brokenPresetId}/versions/${brokenPresetId}_v1`), false);
});

test('Batch 12.6.6 LOW-03 & LOW-04: report chunk rollback preserves original/cleanup diagnostics and legacy loader & exact admin email checks fail closed', async () => {
  const mem = new InMemoryEvaluationFirestore();
  const { db, ops } = mem.createOps();

  // Build report large enough to produce 2+ chunk batches (2200+ points across 6 profiles = 12 chunks -> 2 batches of 10 + 2)
  const mkPts = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      timestamp: `2026-12-01T00:${String(idx % 60).padStart(2, '0')}:00.000Z`,
      equity: 100_000 + idx,
      balance: 100_000 + idx,
      drawdownPct: 0,
      dailyLossPct: 0,
      dailyLimitPct: 5,
    }));
  const multiBatchReport = {
    id: 'rep_low03_multi',
    strategyId: 'strat_low03',
    sourceConfigFingerprint: 'cfg_fp',
    datasetFingerprint: 'ds_fp',
    evaluatedAtUtc: '2026-12-09T00:00:00.000Z',
    results: Array.from({ length: 6 }, (_, i) => ({
      profileId: `prof_${i}`,
      profileName: `Prof ${i}`,
      profileVersion: 1,
      profileVersionId: `prof_${i}_v1`,
      verdict: 'passed' as const,
      summaryMetrics: {
        initialBalance: 100_000,
        finalBalance: 105_000,
        finalEquity: 105_000,
        totalReturnPct: 5,
        maxDailyLossPct: 1,
        maxOverallLossPct: 2,
        tradingDays: 5,
        totalTrades: 10,
      },
      events: [],
      dailyLedger: [],
      timeline: mkPts(2200),
    })),
  };

  // Batch 2 commit fails on initial create -> batch 1 chunks AND parent manifest are rolled back cleanly
  await assert.rejects(
    () =>
      saveCloudUserEvaluationReport('admin_1', multiBatchReport as never, {
        firestoreDb: db,
        firestoreOps: ops,
        beforeChunkBatchCommit: (batchIdx) => {
          if (batchIdx === 1) throw new Error('CHUNK_BATCH_2_NET_DROP');
        },
      }),
    /CHUNK_BATCH_2_NET_DROP/
  );
  assert.equal(mem.docs.has('users/admin_1/evaluation_reports/rep_low03_multi'), false);
  assert.equal(
    Array.from(mem.docs.keys()).filter((k) =>
      k.startsWith('users/admin_1/evaluation_reports/rep_low03_multi/chunks/')
    ).length,
    0
  );

  // If cleanup delete ALSO fails, error preserves BOTH original batch failure AND incomplete cleanup info
  await assert.rejects(
    () =>
      saveCloudUserEvaluationReport('admin_1', multiBatchReport as never, {
        firestoreDb: db,
        firestoreOps: ops,
        beforeChunkBatchCommit: (batchIdx) => {
          if (batchIdx === 1) throw new Error('ORIG_BATCH_FAIL');
        },
        beforeCleanupDelete: ({ phase }) => {
          if (phase === 'chunks') throw new Error('CLEANUP_DENIED');
        },
      }),
    (err) =>
      err instanceof Error &&
      /ORIG_BATCH_FAIL/.test(err.message) &&
      /CLEANUP_DENIED/.test(err.message)
  );
  // Clean up leftover partial docs from forced cleanup failure test
  for (const k of Array.from(mem.docs.keys())) {
    if (k.startsWith('users/admin_1/evaluation_reports/rep_low03_multi')) {
      mem.docs.delete(k);
    }
  }

  // Save cleanly, then fail on update batch 2 -> original active manifest & v1 chunks stay untouched while newly staged chunks are cleaned
  await saveCloudUserEvaluationReport('admin_1', multiBatchReport as never, {
    firestoreDb: db,
    firestoreOps: ops,
  });
  const liveBeforeUpdate = mem.docs.get('users/admin_1/evaluation_reports/rep_low03_multi') as {
    activeChunkIds: string[];
  };
  await assert.rejects(
    () =>
      saveCloudUserEvaluationReport('admin_1', multiBatchReport as never, {
        firestoreDb: db,
        firestoreOps: ops,
        beforeChunkBatchCommit: (batchIdx) => {
          if (batchIdx === 1) throw new Error('UPDATE_BATCH_2_FAIL');
        },
      }),
    /UPDATE_BATCH_2_FAIL/
  );
  const liveAfterFailedUpdate = mem.docs.get('users/admin_1/evaluation_reports/rep_low03_multi') as {
    activeChunkIds: string[];
  };
  assert.deepEqual(liveAfterFailedUpdate.activeChunkIds, liveBeforeUpdate.activeChunkIds);
  for (const cid of liveBeforeUpdate.activeChunkIds) {
    assert.equal(mem.docs.has(`users/admin_1/evaluation_reports/rep_low03_multi/chunks/${cid}`), true);
  }

  // LOW-04: strict exact email match (mixed-case rejected unless /admins/{uid} exists)
  assert.equal(
    isAdminUser({ emailVerified: true, email: 'Blacquebeat@gmail.com' } as never),
    false
  );
  assert.equal(
    isAdminUser({ emailVerified: true, email: 'blacquebeat@gmail.com' } as never),
    true
  );
  mem.docs.set('admins/u_mixed', { uid: 'u_mixed', email: 'Blacquebeat@gmail.com' });
  assert.equal(
    await resolveAdminAccess(
      { uid: 'u_mixed', emailVerified: true, email: 'Blacquebeat@gmail.com' } as never,
      { firestoreDb: db, firestoreOps: ops }
    ),
    true
  );

  // LOW-04: Legacy chunk fallback validation (absent activeChunkIds)
  mem.docs.set('users/admin_1/evaluation_reports/rep_legacy_valid', {
    ownerId: 'admin_1',
    id: 'rep_legacy_valid',
    strategyId: 'strat_leg',
    chunkCount: 2,
    reportPayload: {
      id: 'rep_legacy_valid',
      strategyId: 'strat_leg',
      results: [{ profileId: 'prof_0', timeline: [] }],
    },
  });
  mem.docs.set('users/admin_1/evaluation_reports/rep_legacy_valid/chunks/c0', {
    ownerId: 'admin_1',
    reportId: 'rep_legacy_valid',
    profileId: 'prof_0',
    chunkIndex: 0,
    timelineSlice: [{ equity: 100 }],
  });
  mem.docs.set('users/admin_1/evaluation_reports/rep_legacy_valid/chunks/c1', {
    ownerId: 'admin_1',
    reportId: 'rep_legacy_valid',
    profileId: 'prof_0',
    chunkIndex: 1,
    timelineSlice: [{ equity: 101 }],
  });
  const loadedValid = await loadCloudUserEvaluationReports('admin_1', 'strat_leg', {
    firestoreDb: db,
    firestoreOps: ops,
  });
  assert.equal(loadedValid[0].results[0].timeline.length, 2);

  // Gapped/mismatched legacy chunks fail closed
  mem.docs.set('users/admin_1/evaluation_reports/rep_legacy_valid/chunks/c1', {
    ownerId: 'admin_1',
    reportId: 'rep_legacy_valid',
    profileId: 'prof_0',
    chunkIndex: 2, // gap!
    timelineSlice: [{ equity: 101 }],
  });
  await assert.rejects(
    () =>
      loadCloudUserEvaluationReports('admin_1', 'strat_leg', {
        firestoreDb: db,
        firestoreOps: ops,
      }),
    /Incomplete or duplicate chunk sequence|Corrupt/i
  );
});


