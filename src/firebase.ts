import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
  type Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type {
  AuthUserProfile,
  BacktestConfig,
  BacktestResult,
  DatasetInfo,
  MarketArchiveChunkRecord,
  MarketArchiveSummary,
  OptimisationSearchSummary,
  PropEvaluationAdminNoteRecord,
  PropEvaluationAuditAction,
  PropEvaluationAuditLogEntry,
  PropEvaluationBatchReport,
  PropEvaluationProfile,
  PropEvaluationProfileRequest,
  PropEvaluationProfileStatus,
  PropEvaluationProfileVersion,
  PropEvaluationRequestStatus,
  PropEvaluationTimelinePoint,
  StrategyDefinition,
  TickRecord,
  UserDatasetChunkRecord,
  UserDatasetCloudManifest,
  UserOptimisationArchiveManifest,
  UserOptimisationChunkRecord,
  UserOptimisationGenerationManifest,
  UserProjectConfigRecord,
} from './types/quant';
import {
  chunkOptimisationForCloud,
  chunkTicksColumnar,
  compactBacktestForCloud,
  mergeArchiveChunkIndex,
  reassembleOptimisationFromCloud,
  selectChunksForRange,
  stripUndefinedForFirestore,
  unpackColumnarChunk,
  validateArchiveChunkRecord,
} from './engine/tickArchive';
import { removeChunkFromIndex } from './engine/archiveManagement';
import { canonicalJsonStringify, computeCloudChunksSha256, sha256HexSync } from './engine/contentHash';
import {
  DEFAULT_PROP_EVALUATION_PROFILES,
  diffProfileChangedParameters,
  validateOptionalHttpUrl,
  validateProfileRequestInput,
  validatePropEvaluationProfile,
} from './engine/propFirmEvaluator';
import { sanitizeRequestForOrdinaryUser } from './utils/propGovernanceStore';
import type { MvpRequirement } from './engine/presets';

export const ADMIN_EMAIL = 'blacquebeat@gmail.com';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<{ ok: boolean; error?: string }> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();
    // An ordinary "permission-denied" or "not-found" on /test/connection only happens if rules/doc aren't readable,
    // whereas offline / unavailable / failed-precondition signals broken client connectivity or config.
    if (
      lower.includes('client is offline') ||
      lower.includes('unavailable') ||
      lower.includes('failed-precondition') ||
      lower.includes('network')
    ) {
      return {
        ok: false,
        error: 'Cloud Firestore appears offline or unreachable. Check network connectivity and Firebase configuration.',
      };
    }
    return { ok: true };
  }
}

function toTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (val && typeof val === 'object' && 'toMillis' in val && typeof (val as Timestamp).toMillis === 'function') {
    return (val as Timestamp).toMillis();
  }
  return 0;
}

function isRetryableFirestoreError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('unavailable') ||
    msg.includes('aborted') ||
    msg.includes('deadline-exceeded') ||
    msg.includes('resource-exhausted')
  );
}

async function runWithRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableFirestoreError(err)) {
        throw err;
      }
      attempt += 1;
      await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }
}

export function isAdminUser(user: User | null | undefined): boolean {
  return Boolean(
    user &&
      user.emailVerified === true &&
      typeof user.email === 'string' &&
      user.email === ADMIN_EMAIL
  );
}

export async function resolveAdminAccess(
  user: User | null | undefined,
  options?: EvaluationCloudDeps
): Promise<boolean> {
  if (!user || user.emailVerified !== true) return false;
  if (isAdminUser(user)) return true;
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = {
    ...DEFAULT_FIRESTORE_ARCHIVE_OPS,
    ...(options?.firestoreOps || {}),
  };
  try {
    const adminSnap = await ops.getDoc(ops.doc(targetDb, 'admins', user.uid));
    return adminSnap.exists();
  } catch {
    return false;
  }
}

export async function signInWithGoogle(): Promise<User> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export async function getFreshIdToken(forceRefresh = false): Promise<string | null> {
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken(forceRefresh);
}

export async function ensureUserProfile(
  user: User,
  options?: EvaluationCloudDeps
): Promise<AuthUserProfile> {
  const targetDb = options?.firestoreDb ?? db;
  const path = `users/${user.uid}`;
  const ref = doc(targetDb, 'users', user.uid);
  const adminAccess = await resolveAdminAccess(user, options);
  const role: 'admin' | 'user' = adminAccess ? 'admin' : 'user';
  const displayName = (user.displayName || user.email?.split('@')[0] || 'Trader').slice(0, 120);
  const email = (user.email || '').slice(0, 254);

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email,
        displayName,
        role,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return { uid: user.uid, email, displayName, role };
    }
    const existing = snap.data() as Partial<AuthUserProfile>;
    await updateDoc(ref, {
      displayName,
      updatedAt: serverTimestamp(),
    });
    return {
      uid: user.uid,
      email: existing.email || email,
      displayName,
      role,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// -----------------------------------------------------------------------------
// Shared Multi-Year Market Tick Archives
// -----------------------------------------------------------------------------

export async function listMarketArchives(adminAccess: boolean): Promise<MarketArchiveSummary[]> {
  const path = 'market_archives';
  try {
    const q = adminAccess
      ? query(collection(db, path))
      : query(collection(db, path), where('published', '==', true));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as MarketArchiveSummary);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchMarketArchiveTicksWindow(params: {
  archive: MarketArchiveSummary;
  dateFromUtc: number;
  dateToUtc: number;
  adminAccess?: boolean;
  onProgress?: (loadedChunks: number, totalChunks: number) => void;
}): Promise<{ ticks: TickRecord[]; missingChunks: string[]; requestedChunks: number }> {
  const { archive, dateFromUtc, dateToUtc, adminAccess = false, onProgress } = params;
  const targets = selectChunksForRange(archive.chunkIndex || [], dateFromUtc, dateToUtc);
  if (targets.length === 0) {
    return { ticks: [], missingChunks: [], requestedChunks: 0 };
  }

  const path = `market_archives/${archive.symbol}/chunks`;
  const allTicks: TickRecord[] = [];
  const missingChunks: string[] = [];
  const CONCURRENCY = 6;

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const group = targets.slice(i, i + CONCURRENCY);
    const loaded = await Promise.all(
      group.map(async (entry) => {
        const chunkPath = `${path}/${entry.chunkId}`;
        try {
          const snap = await getDoc(doc(db, path, entry.chunkId));
          if (!snap.exists()) {
            missingChunks.push(entry.chunkId);
            return [] as TickRecord[];
          }
          const data = snap.data() as MarketArchiveChunkRecord;
          if (!adminAccess && !data.published) return [] as TickRecord[];
          return unpackColumnarChunk(data);
        } catch (err) {
          handleFirestoreError(err, OperationType.GET, chunkPath);
        }
      })
    );
    for (const chunkTicks of loaded) {
      for (const tick of chunkTicks) {
        if (tick.timestampUtc >= dateFromUtc && tick.timestampUtc <= dateToUtc) {
          allTicks.push(tick);
        }
      }
    }
    onProgress?.(Math.min(targets.length, i + group.length), targets.length);
  }

  allTicks.sort((a, b) => a.timestampUtc - b.timestampUtc);
  // Deduplicate identical boundary ticks cleanly across sequential chunks
  const deduped: TickRecord[] = [];
  let prevTs = -1;
  let prevBid = -1;
  let prevAsk = -1;
  for (const t of allTicks) {
    if (t.timestampUtc === prevTs && t.bid === prevBid && t.ask === prevAsk) {
      continue;
    }
    deduped.push(t);
    prevTs = t.timestampUtc;
    prevBid = t.bid;
    prevAsk = t.ask;
  }

  return {
    ticks: deduped,
    missingChunks,
    requestedChunks: targets.length,
  };
}

export async function fetchMarketArchiveTicksForRange(params: {
  archive: MarketArchiveSummary;
  dateFromUtc: number;
  dateToUtc: number;
  adminAccess?: boolean;
  onProgress?: (loadedChunks: number, totalChunks: number) => void;
}): Promise<TickRecord[]> {
  const res = await fetchMarketArchiveTicksWindow(params);
  return res.ticks;
}

export async function saveAdminMarketArchiveBatch(params: {
  baseManifest: Omit<
    MarketArchiveSummary,
    'fromUtc' | 'toUtc' | 'totalTicks' | 'chunkCount' | 'chunkIndex'
  >;
  chunks: MarketArchiveChunkRecord[];
  uid: string;
}): Promise<MarketArchiveSummary> {
  const { baseManifest, chunks, uid } = params;
  const symbol = baseManifest.symbol.trim().toUpperCase();
  const manifestPath = `market_archives/${symbol}`;
  const manifestRef = doc(db, 'market_archives', symbol);

  // Preflight client/domain integrity verification before touching Firestore
  for (const chunk of chunks) {
    const check = validateArchiveChunkRecord(chunk);
    if (!check.valid) {
      throw new Error(`Archive chunk "${chunk.chunkId}" failed validation: ${check.errors.join(' ')}`);
    }
  }

  let existingSnap;
  try {
    existingSnap = await getDoc(manifestRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, manifestPath);
  }

  const existingData = existingSnap.exists()
    ? (existingSnap.data() as MarketArchiveSummary)
    : null;
  let committedIndex = existingData?.chunkIndex ? [...existingData.chunkIndex] : [];
  const existingChunkIds = new Set(committedIndex.map((c) => c.chunkId));
  let manifestExists = existingSnap.exists();

  const resolvedQuoteProvenance =
    baseManifest.quoteProvenance ||
    chunks[0]?.quoteProvenance ||
    existingData?.quoteProvenance ||
    'authentic_bid_ask';

  const commitManifestSnapshot = async (
    targetIndex: typeof committedIndex,
    publishedFlag: boolean
  ): Promise<MarketArchiveSummary> => {
    const merged = mergeArchiveChunkIndex(targetIndex, []);
    const summary: MarketArchiveSummary = stripUndefinedForFirestore({
      ...baseManifest,
      symbol,
      provider: baseManifest.provider.slice(0, 120),
      description: (baseManifest.description || '').slice(0, 500),
      quoteProvenance: resolvedQuoteProvenance,
      published: publishedFlag,
      fromUtc: merged.fromUtc || existingData?.fromUtc || chunks[0]?.fromUtc || Date.now(),
      toUtc: merged.toUtc || existingData?.toUtc || chunks[chunks.length - 1]?.toUtc || Date.now(),
      totalTicks: merged.totalTicks,
      chunkCount: merged.chunkCount,
      chunkIndex: merged.chunkIndex,
    });

    try {
      if (!manifestExists) {
        await runWithRetry(() =>
          setDoc(manifestRef, {
            ...summary,
            updatedBy: uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
        manifestExists = true;
      } else {
        await runWithRetry(() =>
          updateDoc(manifestRef, {
            provider: summary.provider,
            archiveSource: summary.archiveSource,
            provenanceType: summary.provenanceType,
            quoteProvenance: summary.quoteProvenance,
            assetClass: summary.assetClass,
            description: summary.description,
            published: summary.published,
            avgSpreadPips: summary.avgSpreadPips,
            pipSize: summary.pipSize,
            contractSize: summary.contractSize,
            fromUtc: summary.fromUtc,
            toUtc: summary.toUtc,
            totalTicks: summary.totalTicks,
            chunkCount: summary.chunkCount,
            chunkIndex: summary.chunkIndex,
            instrumentSpec: summary.instrumentSpec,
            ...(summary.dataQuality ? { dataQuality: summary.dataQuality } : {}),
            updatedBy: uid,
            updatedAt: serverTimestamp(),
          })
        );
      }
      return summary;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, manifestPath);
    }
  };

  // Master Gate: ensure parent manifest exists BEFORE chunk writes without claiming un-uploaded chunks yet
  if (!manifestExists) {
    await commitManifestSnapshot([], false);
  }

  // Write chunks in conservative batches of 10 (safely below Firestore's 500-op and 10 MiB batch caps)
  // and checkpoint the manifest after every batch so partial failures stay consistent & resumable.
  const BATCH_SIZE = 10;
  let latestSummary = await commitManifestSnapshot(
    committedIndex,
    chunks.length === 0 ? baseManifest.published : existingData?.published ?? false
  );

  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const slice = chunks.slice(i, i + BATCH_SIZE);
    const isFinalBatch = i + BATCH_SIZE >= chunks.length;

    try {
      await runWithRetry(async () => {
        const batch = writeBatch(db);
        for (const chunk of slice) {
          const chunkRef = doc(db, 'market_archives', symbol, 'chunks', chunk.chunkId);
          const boundedSource = chunk.source.slice(0, 120);
          const cleanProvenance = chunk.quoteProvenance || resolvedQuoteProvenance;
          const cleanFlags = (chunk.flags || 'BID_ASK').slice(0, 40);
          const optionalLast = Array.isArray(chunk.l) ? { l: chunk.l } : {};

          if (existingChunkIds.has(chunk.chunkId)) {
            batch.update(chunkRef, {
              published: chunk.published,
              source: boundedSource,
              quoteProvenance: cleanProvenance,
              flags: cleanFlags,
              fromUtc: chunk.fromUtc,
              toUtc: chunk.toUtc,
              count: chunk.count,
              t: chunk.t,
              b: chunk.b,
              a: chunk.a,
              v: chunk.v,
              l: Array.isArray(chunk.l) ? chunk.l : deleteField(),
              updatedBy: uid,
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(chunkRef, {
              ...chunk,
              source: boundedSource,
              quoteProvenance: cleanProvenance,
              flags: cleanFlags,
              ...optionalLast,
              updatedBy: uid,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
        await batch.commit();
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `${manifestPath}/chunks`);
    }

    for (const chunk of slice) {
      existingChunkIds.add(chunk.chunkId);
    }

    committedIndex = mergeArchiveChunkIndex(
      committedIndex,
      slice.map((c) => ({
        chunkId: c.chunkId,
        fromUtc: c.fromUtc,
        toUtc: c.toUtc,
        count: c.count,
      }))
    ).chunkIndex;

    // Checkpoint manifest after each committed batch; publish flag flips once all batches succeed
    latestSummary = await commitManifestSnapshot(
      committedIndex,
      isFinalBatch ? baseManifest.published : existingData?.published ?? false
    );
  }

  return latestSummary;
}

export async function deleteAdminArchiveChunk(
  symbol: string,
  chunkId: string,
  uid: string
): Promise<MarketArchiveSummary | null> {
  const upper = symbol.trim().toUpperCase();
  const manifestPath = `market_archives/${upper}`;
  const chunkPath = `${manifestPath}/chunks/${chunkId}`;

  try {
    await deleteDoc(doc(db, 'market_archives', upper, 'chunks', chunkId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, chunkPath);
  }

  try {
    const manifestRef = doc(db, 'market_archives', upper);
    const snap = await getDoc(manifestRef);
    if (!snap.exists()) return null;
    const existingData = snap.data() as MarketArchiveSummary;
    const recomputed = removeChunkFromIndex(existingData.chunkIndex || [], chunkId, {
      fromUtc: existingData.fromUtc,
      toUtc: existingData.toUtc,
    });
    const nextPublished = recomputed.chunkCount > 0 ? existingData.published : false;

    await runWithRetry(() =>
      updateDoc(manifestRef, {
        fromUtc: recomputed.fromUtc,
        toUtc: recomputed.toUtc,
        totalTicks: recomputed.totalTicks,
        chunkCount: recomputed.chunkCount,
        chunkIndex: recomputed.chunkIndex,
        published: nextPublished,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      })
    );

    return {
      ...existingData,
      fromUtc: recomputed.fromUtc,
      toUtc: recomputed.toUtc,
      totalTicks: recomputed.totalTicks,
      chunkCount: recomputed.chunkCount,
      chunkIndex: recomputed.chunkIndex,
      published: nextPublished,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, manifestPath);
  }
}

export async function deleteAdminMarketArchive(symbol: string): Promise<void> {
  const upper = symbol.trim().toUpperCase();
  const manifestPath = `market_archives/${upper}`;
  const chunksCol = collection(db, 'market_archives', upper, 'chunks');

  try {
    const snap = await getDocs(chunksCol);
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 100) {
      const batch = writeBatch(db);
      for (const d of docs.slice(i, i + 100)) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }
    await deleteDoc(doc(db, 'market_archives', upper));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, manifestPath);
  }
}

// -----------------------------------------------------------------------------
// User-Scoped Workspaces (Projects, Strategies, Backtests, Optimisations)
// -----------------------------------------------------------------------------

export async function loadUserProjectConfig(uid: string): Promise<UserProjectConfigRecord | null> {
  const path = `users/${uid}/projects/default`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'projects', 'default'));
    if (!snap.exists()) return null;
    const data = snap.data() as Partial<UserProjectConfigRecord>;
    if (!data.activeStrategyId || !data.config) return null;
    return {
      ownerId: uid,
      projectId: 'default',
      activeStrategyId: data.activeStrategyId,
      config: data.config,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function saveUserProjectConfig(
  uid: string,
  activeStrategyId: string,
  config: BacktestConfig
): Promise<void> {
  const path = `users/${uid}/projects/default`;
  const ref = doc(db, 'users', uid, 'projects', 'default');
  const sanitizedConfig = stripUndefinedForFirestore(config);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        projectId: 'default',
        activeStrategyId: activeStrategyId.slice(0, 128),
        config: sanitizedConfig,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        activeStrategyId: activeStrategyId.slice(0, 128),
        config: sanitizedConfig,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function loadUserStrategies(uid: string): Promise<StrategyDefinition[]> {
  const path = `users/${uid}/strategies`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as StrategyDefinition & {
          ownerId?: string;
          updatedAt?: unknown;
          createdAt?: unknown;
        };
        return {
          sortMs: Math.max(toTimestampMs(data.updatedAt), toTimestampMs(data.createdAt)),
          strategy: {
            id: data.id,
            name: data.name,
            engine: data.engine,
            version: data.version,
            description: data.description,
            code: data.code,
            params: data.params,
            compiledValid: data.compiledValid,
            diagnostics: data.diagnostics,
            ...(typeof data.usesDll === 'boolean' ? { usesDll: data.usesDll } : {}),
          } as StrategyDefinition,
        };
      })
      .sort((a, b) => b.sortMs - a.sortMs)
      .map((item) => item.strategy);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveUserStrategy(uid: string, strategy: StrategyDefinition): Promise<void> {
  const path = `users/${uid}/strategies/${strategy.id}`;
  const ref = doc(db, 'users', uid, 'strategies', strategy.id);
  const cleanName = (strategy.name || 'Untitled Strategy').slice(0, 140);
  const cleanCode = (strategy.code || '// Empty strategy').slice(0, 120_000);
  const cleanParams = stripUndefinedForFirestore((strategy.params || []).slice(0, 64));
  const cleanDiagnostics = stripUndefinedForFirestore((strategy.diagnostics || []).slice(0, 100));
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        id: strategy.id,
        name: cleanName,
        engine: strategy.engine,
        version: (strategy.version || '1.0').slice(0, 40),
        description: (strategy.description || '').slice(0, 600),
        code: cleanCode,
        params: cleanParams,
        compiledValid: Boolean(strategy.compiledValid),
        diagnostics: cleanDiagnostics,
        ...(typeof strategy.usesDll === 'boolean' ? { usesDll: strategy.usesDll } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: cleanName,
        engine: strategy.engine,
        version: (strategy.version || '1.0').slice(0, 40),
        description: (strategy.description || '').slice(0, 600),
        code: cleanCode,
        params: cleanParams,
        compiledValid: Boolean(strategy.compiledValid),
        diagnostics: cleanDiagnostics,
        ...(typeof strategy.usesDll === 'boolean' ? { usesDll: strategy.usesDll } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteUserStrategy(uid: string, strategyId: string): Promise<void> {
  const path = `users/${uid}/strategies/${strategyId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'strategies', strategyId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function loadUserBacktests(uid: string): Promise<BacktestResult[]> {
  const path = `users/${uid}/backtests`;
  try {
    // Query only by ownerId (avoids composite index dependency across environments) and sort in memory.
    const q = query(collection(db, path), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as {
          resultPayload?: BacktestResult;
          updatedAt?: unknown;
          createdAt?: unknown;
        };
        const payload = data.resultPayload;
        const sortMs = Math.max(
          toTimestampMs(data.updatedAt),
          toTimestampMs(data.createdAt),
          toTimestampMs(payload?.createdAt)
        );
        return { payload, sortMs };
      })
      .filter((item): item is { payload: BacktestResult; sortMs: number } => Boolean(item.payload))
      .sort((a, b) => b.sortMs - a.sortMs)
      .map((item) => item.payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveUserBacktest(uid: string, result: BacktestResult): Promise<void> {
  const path = `users/${uid}/backtests/${result.id}`;
  const ref = doc(db, 'users', uid, 'backtests', result.id);
  const compact = compactBacktestForCloud(result);
  const executionStatus: 'executed' | 'not_performed' | 'failed' = result.executed
    ? 'executed'
    : result.executionBackend === 'mt5_failed'
      ? 'failed'
      : 'not_performed';
  const cleanStrategyName = (result.config.strategyName || 'Strategy').slice(0, 140);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        id: result.id,
        strategyId: result.config.strategyId,
        strategyName: cleanStrategyName,
        symbol: result.config.symbol.toUpperCase().slice(0, 32),
        timeframe: result.config.timeframe,
        executionStatus,
        resultPayload: compact,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        strategyId: result.config.strategyId,
        strategyName: cleanStrategyName,
        symbol: result.config.symbol.toUpperCase().slice(0, 32),
        timeframe: result.config.timeframe,
        executionStatus,
        resultPayload: compact,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteUserBacktest(uid: string, backtestId: string): Promise<void> {
  const path = `users/${uid}/backtests/${backtestId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'backtests', backtestId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export type OptimisationArchiveWritePhase =
  | 'prepare_generation'
  | 'commit_chunks'
  | 'verify_generation'
  | 'publish_manifest'
  | 'cleanup_obsolete';

export interface OptimisationArchiveWritePhaseInfo {
  generationId: string;
  previousGenerationId: string | null;
  writeSequence: number;
  batchIndex?: number;
  totalBatches?: number;
}

export interface FirestoreArchiveOps {
  doc: typeof doc;
  collection: typeof collection;
  query: typeof query;
  where: typeof where;
  getDoc: typeof getDoc;
  getDocs: typeof getDocs;
  setDoc: typeof setDoc;
  updateDoc: typeof updateDoc;
  deleteDoc: typeof deleteDoc;
  writeBatch: typeof writeBatch;
  runTransaction: typeof runTransaction;
  serverTimestamp: typeof serverTimestamp;
  deleteField: typeof deleteField;
}

const DEFAULT_FIRESTORE_ARCHIVE_OPS: FirestoreArchiveOps = {
  doc,
  collection,
  query,
  where,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  runTransaction,
  serverTimestamp,
  deleteField,
};

export class OptimisationArchiveConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptimisationArchiveConflictError';
  }
}

const activeOptimisationWriteMutexes = new Map<string, Promise<void>>();

function runWithStrategySaveLock<T>(key: string, bypassLock: boolean, fn: () => Promise<T>): Promise<T> {
  if (bypassLock) {
    return fn();
  }
  const previous = activeOptimisationWriteMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.catch(() => undefined).then(() => gate);
  activeOptimisationWriteMutexes.set(key, chained);

  return previous
    .catch(() => undefined)
    .then(fn)
    .finally(() => {
      release();
      if (activeOptimisationWriteMutexes.get(key) === chained) {
        activeOptimisationWriteMutexes.delete(key);
      }
    });
}

function generateOptimisationGenerationId(): string {
  const ts = Date.now().toString(36);
  const randBytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(randBytes);
  } else {
    for (let i = 0; i < randBytes.length; i++) {
      randBytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `gen_${ts}_${hex}`;
}

export async function loadUserOptimisations(
  uid: string,
  options?: {
    firestoreDb?: Firestore;
    firestoreOps?: Partial<FirestoreArchiveOps>;
  }
): Promise<Record<string, OptimisationSearchSummary>> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const path = `users/${uid}/optimisations`;
  try {
    const q = ops.query(ops.collection(targetDb, path), ops.where('ownerId', '==', uid));
    const snap = await ops.getDocs(q);
    const out: Record<string, OptimisationSearchSummary> = {};
    for (const d of snap.docs) {
      const data = d.data() as Partial<UserOptimisationArchiveManifest>;
      if (!data.strategyId || !data.summaryPayload) continue;

      // Generational v3 active archive path (strictly isolated to activeGenerationId)
      if (typeof data.activeGenerationId === 'string' && data.activeGenerationId.length > 0) {
        const generationId = data.activeGenerationId;
        const genRef = ops.doc(
          targetDb,
          'users',
          uid,
          'optimisations',
          data.strategyId,
          'generations',
          generationId
        );
        const genSnap = await ops.getDoc(genRef);
        if (!genSnap.exists()) {
          throw new Error(
            `Active archive generation "${generationId}" is missing for strategy "${data.strategyId}".`
          );
        }
        const genData = genSnap.data() as Partial<UserOptimisationGenerationManifest>;
        if (genData.status !== 'published' || genData.archiveComplete !== true || !genData.summaryPayload) {
          throw new Error(
            `Active archive generation "${generationId}" for "${data.strategyId}" is not cleanly published (status=${String(genData.status)}).`
          );
        }
        if (
          typeof data.archiveFingerprint === 'string' &&
          typeof genData.archiveFingerprint === 'string' &&
          data.archiveFingerprint !== genData.archiveFingerprint
        ) {
          throw new Error(
            `Manifest archiveFingerprint mismatch between active manifest and generation "${generationId}" for "${data.strategyId}".`
          );
        }

        const genChunksPath = `users/${uid}/optimisations/${data.strategyId}/generations/${generationId}/chunks`;
        const chunkSnap = await ops.getDocs(
          ops.query(ops.collection(targetDb, genChunksPath), ops.where('ownerId', '==', uid))
        );
        const chunks = chunkSnap.docs.map((cd) => cd.data() as UserOptimisationChunkRecord);
        const reassembled = reassembleOptimisationFromCloud({
          manifestSummary: genData.summaryPayload,
          chunks,
          expectedChunkIds: Array.isArray(genData.chunkIds) ? genData.chunkIds : [],
          archiveFingerprint: genData.archiveFingerprint ?? data.archiveFingerprint,
          archiveComplete: genData.archiveComplete ?? true,
          expectedGenerationId: generationId,
        });
        if (reassembled.verificationStatus === 'corrupt') {
          throw new Error(
            reassembled.error ||
              `Cloud optimisation archive for "${data.strategyId}" (generation "${generationId}") failed SHA-256 integrity verification.`
          );
        }
        out[data.strategyId] = reassembled.summary;
        continue;
      }

      // Legacy v2 flat /chunks backward-compatibility path
      const chunkIds = Array.isArray(data.chunkIds) ? data.chunkIds : [];
      const isV2Manifest =
        data.summaryPayload.archiveVersion === 2 ||
        (typeof data.archiveFingerprint === 'string' && data.archiveFingerprint.startsWith('sha256_'));
      if (chunkIds.length > 0 || (typeof data.chunkCount === 'number' && data.chunkCount > 0) || isV2Manifest) {
        const chunksPath = `users/${uid}/optimisations/${data.strategyId}/chunks`;
        const chunkSnap = await ops.getDocs(
          ops.query(ops.collection(targetDb, chunksPath), ops.where('ownerId', '==', uid))
        );
        const chunks = chunkSnap.docs.map((cd) => cd.data() as UserOptimisationChunkRecord);
        const reassembled = reassembleOptimisationFromCloud({
          manifestSummary: data.summaryPayload,
          chunks,
          expectedChunkIds: chunkIds,
          archiveFingerprint: data.archiveFingerprint,
          archiveComplete: data.archiveComplete ?? true,
        });
        if (reassembled.verificationStatus === 'corrupt') {
          throw new Error(
            reassembled.error ||
              `Cloud optimisation archive for "${data.strategyId}" failed SHA-256 integrity verification.`
          );
        }
        out[data.strategyId] = reassembled.summary;
      } else {
        out[data.strategyId] = {
          ...data.summaryPayload,
          archiveVerified: false,
          archiveVerificationStatus: 'unverified_legacy',
        };
      }
    }
    return out;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

const FIRESTORE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export async function saveUserOptimisation(
  uid: string,
  strategyId: string,
  summary: OptimisationSearchSummary,
  options?: {
    firestoreDb?: Firestore;
    firestoreOps?: Partial<FirestoreArchiveOps>;
    generationId?: string;
    bypassInProcessLock?: boolean;
    beforePhase?: (
      phase: OptimisationArchiveWritePhase,
      info: OptimisationArchiveWritePhaseInfo
    ) => void | Promise<void>;
    onCleanupWarning?: (warning: unknown) => void;
  }
): Promise<{ generationId: string; writeSequence: number; archiveFingerprint: string }> {
  if (!FIRESTORE_DOC_ID_RE.test(uid)) {
    throw new Error(`Invalid user ID "${uid}" for cloud optimisation persistence.`);
  }
  if (!FIRESTORE_DOC_ID_RE.test(strategyId)) {
    throw new Error(
      `Invalid strategy ID "${strategyId}" for cloud optimisation persistence (allowed: [a-zA-Z0-9_-], 1..128 chars).`
    );
  }

  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const generationId = options?.generationId || generateOptimisationGenerationId();
  if (!FIRESTORE_DOC_ID_RE.test(generationId)) {
    throw new Error(`Invalid generation ID "${generationId}" for cloud optimisation persistence.`);
  }

  const lockKey = `${uid}::${strategyId}`;
  return runWithStrategySaveLock(lockKey, Boolean(options?.bypassInProcessLock), async () => {
    const path = `users/${uid}/optimisations/${strategyId}`;
    const optRef = ops.doc(targetDb, 'users', uid, 'optimisations', strategyId);
    const genRef = ops.doc(
      targetDb,
      'users',
      uid,
      'optimisations',
      strategyId,
      'generations',
      generationId
    );

    const { manifestSummary, chunks, archiveFingerprint } = chunkOptimisationForCloud(summary);
    const chunkIds = chunks.map((c) => c.chunkId);
    const evaluatedCount = Math.max(
      0,
      Number.isFinite(summary.totalExecuted) ? summary.totalExecuted : summary.runs?.length ?? 0
    );

    const genPath = `${path}/generations/${generationId}`;
    const genChunksPath = `${genPath}/chunks`;
    let generationManifestCreated = false;
    let publishedWriteSequence = 0;
    let activeOp: OperationType = OperationType.GET;
    let activePath: string = path;

    try {
      const existingManifestSnap = await runWithRetry(() => ops.getDoc(optRef));
      const existingManifestData = existingManifestSnap.exists()
        ? (existingManifestSnap.data() as Partial<UserOptimisationArchiveManifest>)
        : null;
      const expectedPrevGenId =
        typeof existingManifestData?.activeGenerationId === 'string'
          ? existingManifestData.activeGenerationId
          : null;
      const expectedPrevSeq =
        typeof existingManifestData?.writeSequence === 'number'
          ? existingManifestData.writeSequence
          : 0;
      const plannedWriteSeq = expectedPrevSeq + 1;

      const phaseBase: OptimisationArchiveWritePhaseInfo = {
        generationId,
        previousGenerationId: expectedPrevGenId,
        writeSequence: plannedWriteSeq,
      };

      // Phase 1: Stage isolated generation manifest WITHOUT touching active /optimisations/{strategyId}
      activeOp = OperationType.CREATE;
      activePath = genPath;
      await options?.beforePhase?.('prepare_generation', phaseBase);
      const stagingPayload: OptimisationSearchSummary = {
        ...manifestSummary,
        archiveComplete: false,
      };
      await runWithRetry(() =>
        ops.setDoc(genRef, {
          ownerId: uid,
          strategyId,
          generationId,
          status: 'staging',
          evaluatedCount,
          summaryPayload: stagingPayload,
          chunkCount: chunks.length,
          chunkIds,
          archiveComplete: false,
          archiveFingerprint,
          createdAt: ops.serverTimestamp(),
          updatedAt: ops.serverTimestamp(),
        })
      );
      generationManifestCreated = true;

      // Phase 2: Commit bounded chunks into isolated generation namespace
      activeOp = OperationType.WRITE;
      activePath = genChunksPath;
      const CHUNKS_PER_BATCH = 20;
      const totalBatches = Math.ceil(chunks.length / CHUNKS_PER_BATCH);
      for (let i = 0; i < chunks.length; i += CHUNKS_PER_BATCH) {
        const batchIndex = Math.floor(i / CHUNKS_PER_BATCH);
        await options?.beforePhase?.('commit_chunks', {
          ...phaseBase,
          batchIndex,
          totalBatches,
        });
        const slice = chunks.slice(i, i + CHUNKS_PER_BATCH);
        await runWithRetry(async () => {
          const batch = ops.writeBatch(targetDb);
          for (const ch of slice) {
            const chRef = ops.doc(
              targetDb,
              'users',
              uid,
              'optimisations',
              strategyId,
              'generations',
              generationId,
              'chunks',
              ch.chunkId
            );
            const body: UserOptimisationChunkRecord = stripUndefinedForFirestore({
              ownerId: uid,
              strategyId,
              generationId,
              chunkId: ch.chunkId,
              chunkIndex: ch.chunkIndex,
              chunkType: ch.chunkType,
              ...(typeof ch.startOffset === 'number' ? { startOffset: ch.startOffset } : {}),
              ...(typeof ch.endOffset === 'number' ? { endOffset: ch.endOffset } : {}),
              count: ch.count,
              ...(ch.contentSha256 ? { contentSha256: ch.contentSha256 } : {}),
              ...(ch.chunkType === 'runs' ? { runs: ch.runs || [] } : { fingerprints: ch.fingerprints || [] }),
            });
            batch.set(chRef, {
              ...body,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          }
          await batch.commit();
        });
      }

      // Phase 3: Re-read all committed generation chunks & strictly verify SHA-256 integrity BEFORE publishing
      activeOp = OperationType.LIST;
      activePath = genChunksPath;
      await options?.beforePhase?.('verify_generation', phaseBase);
      const committedSnap = await runWithRetry(() =>
        ops.getDocs(ops.query(ops.collection(targetDb, genChunksPath), ops.where('ownerId', '==', uid)))
      );
      const readBackChunks = committedSnap.docs.map((cd) => cd.data() as UserOptimisationChunkRecord);
      reassembleOptimisationFromCloud({
        manifestSummary,
        chunks: readBackChunks,
        expectedChunkIds: chunkIds,
        archiveFingerprint,
        archiveComplete: true,
        expectedGenerationId: generationId,
        strict: true,
      });

      // Phase 4: Atomically promote staging generation -> published & switch active pointer in one transaction
      activeOp = OperationType.WRITE;
      activePath = path;
      await options?.beforePhase?.('publish_manifest', phaseBase);
      publishedWriteSequence = await runWithRetry(() =>
        ops.runTransaction(targetDb, async (tx) => {
          const optSnapTx = await tx.get(optRef);
          const genSnapTx = await tx.get(genRef);

          const currentData = optSnapTx.exists()
            ? (optSnapTx.data() as Partial<UserOptimisationArchiveManifest>)
            : null;
          const actualPrevGenId =
            typeof currentData?.activeGenerationId === 'string'
              ? currentData.activeGenerationId
              : null;
          const actualPrevSeq =
            typeof currentData?.writeSequence === 'number' ? currentData.writeSequence : 0;

          if (actualPrevGenId !== expectedPrevGenId || actualPrevSeq !== expectedPrevSeq) {
            throw new OptimisationArchiveConflictError(
              `Concurrent archive modification detected for "${strategyId}" (expected sequence ${expectedPrevSeq}/gen ${expectedPrevGenId ?? 'none'}, found sequence ${actualPrevSeq}/gen ${actualPrevGenId ?? 'none'}).`
            );
          }

          if (!genSnapTx.exists()) {
            throw new Error(`Staging generation "${generationId}" disappeared before publication.`);
          }
          const genState = genSnapTx.data() as Partial<UserOptimisationGenerationManifest>;
          if (genState.status !== 'staging' || genState.archiveFingerprint !== archiveFingerprint) {
            throw new OptimisationArchiveConflictError(
              `Generation "${generationId}" is no longer in valid staging state for publication.`
            );
          }

          const nextSeq = actualPrevSeq + 1;
          tx.update(genRef, {
            status: 'published',
            archiveComplete: true,
            updatedAt: ops.serverTimestamp(),
          });

          if (!optSnapTx.exists()) {
            tx.set(optRef, {
              ownerId: uid,
              strategyId,
              activeGenerationId: generationId,
              writeSequence: nextSeq,
              evaluatedCount,
              summaryPayload: manifestSummary,
              chunkCount: chunks.length,
              chunkIds,
              archiveComplete: true,
              archiveFingerprint,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          } else {
            tx.update(optRef, {
              activeGenerationId: generationId,
              writeSequence: nextSeq,
              evaluatedCount,
              summaryPayload: manifestSummary,
              chunkCount: chunks.length,
              chunkIds,
              archiveComplete: true,
              archiveFingerprint,
              updatedAt: ops.serverTimestamp(),
            });
          }

          return nextSeq;
        })
      );

      // Phase 5: Non-fatal post-publish cleanup of superseded generations & legacy flat chunks
      try {
        await options?.beforePhase?.('cleanup_obsolete', {
          ...phaseBase,
          writeSequence: publishedWriteSequence,
        });
        const generationsPath = `users/${uid}/optimisations/${strategyId}/generations`;
        const allGenSnap = await ops.getDocs(
          ops.query(ops.collection(targetDb, generationsPath), ops.where('ownerId', '==', uid))
        );
        for (const oldGenDoc of allGenSnap.docs) {
          if (oldGenDoc.id === generationId) continue;
          const oldGenData = oldGenDoc.data() as Partial<UserOptimisationGenerationManifest>;
          if (oldGenData.status && oldGenData.status !== 'obsolete') {
            await ops
              .updateDoc(oldGenDoc.ref, {
                status: 'obsolete',
                updatedAt: ops.serverTimestamp(),
              })
              .catch(() => {});
          }
          const oldChunksPath = `users/${uid}/optimisations/${strategyId}/generations/${oldGenDoc.id}/chunks`;
          const oldChunkSnap = await ops.getDocs(
            ops.query(ops.collection(targetDb, oldChunksPath), ops.where('ownerId', '==', uid))
          );
          for (let i = 0; i < oldChunkSnap.docs.length; i += 100) {
            const delBatch = ops.writeBatch(targetDb);
            for (const chDoc of oldChunkSnap.docs.slice(i, i + 100)) {
              delBatch.delete(chDoc.ref);
            }
            await delBatch.commit();
          }
          await ops.deleteDoc(oldGenDoc.ref);
        }

        // Remove any legacy pre-generational /chunks docs once generational publish is live
        const legacyChunksPath = `users/${uid}/optimisations/${strategyId}/chunks`;
        const legacySnap = await ops.getDocs(
          ops.query(ops.collection(targetDb, legacyChunksPath), ops.where('ownerId', '==', uid))
        );
        for (let i = 0; i < legacySnap.docs.length; i += 100) {
          const delBatch = ops.writeBatch(targetDb);
          for (const chDoc of legacySnap.docs.slice(i, i + 100)) {
            delBatch.delete(chDoc.ref);
          }
          await delBatch.commit();
        }
      } catch (cleanupErr) {
        // Cleanup errors after atomic publish MUST NEVER invalidate or roll back the newly published active generation
        options?.onCleanupWarning?.(cleanupErr);
        console.warn('Non-fatal obsolete archive cleanup warning:', cleanupErr);
      }

      return {
        generationId,
        writeSequence: publishedWriteSequence,
        archiveFingerprint,
      };
    } catch (err) {
      if (generationManifestCreated && publishedWriteSequence === 0) {
        await ops
          .updateDoc(genRef, {
            status: 'obsolete',
            updatedAt: ops.serverTimestamp(),
          })
          .catch(() => {});
      }
      handleFirestoreError(err, activeOp, activePath);
    }
  });
}

// -----------------------------------------------------------------------------
// Admin-Only Roadmap & Governance State
// -----------------------------------------------------------------------------

export async function loadAdminRoadmapChecklist(): Promise<MvpRequirement[] | null> {
  const path = 'admin_config/roadmap_checklist';
  try {
    const snap = await getDoc(doc(db, 'admin_config', 'roadmap_checklist'));
    if (!snap.exists()) return null;
    const data = snap.data() as { items?: MvpRequirement[] };
    return Array.isArray(data.items) ? data.items : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function saveAdminRoadmapChecklist(
  uid: string,
  items: MvpRequirement[]
): Promise<void> {
  const path = 'admin_config/roadmap_checklist';
  const ref = doc(db, 'admin_config', 'roadmap_checklist');
  const cleanItems = stripUndefinedForFirestore(items.slice(0, 200));
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        items: cleanItems,
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        items: cleanItems,
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// -----------------------------------------------------------------------------
// Private Owner-Only Cloud User Datasets (/users/{uid}/datasets/{symbol})
// -----------------------------------------------------------------------------

export function sanitizeUserDatasetSymbol(rawSymbol: string): string {
  const cleaned = rawSymbol
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return cleaned || 'CUSTOM_SYMBOL';
}

function isCloudQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('resource-exhausted') ||
    msg.includes('quota') ||
    msg.includes('size limit') ||
    msg.includes('too large')
  );
}

function compactDatasetInfoForCloudManifest(ds: DatasetInfo, symbol: string): DatasetInfo {
  const cleanProvider = (ds.provider || 'Uploaded Dataset').slice(0, 160);
  const cleanDq = ds.dataQualityReport
    ? {
        ...ds.dataQualityReport,
        validationWarnings: (ds.dataQualityReport.validationWarnings || []).slice(0, 20),
      }
    : undefined;
  return stripUndefinedForFirestore({
    ...ds,
    symbol,
    provider: cleanProvider,
    storageScope: 'cloud_persisted' as const,
    missingPeriods: (ds.missingPeriods || []).slice(0, 100),
    ...(cleanDq ? { dataQualityReport: cleanDq } : {}),
  });
}

export interface SaveUserCloudDatasetResult {
  ok: boolean;
  manifest?: UserDatasetCloudManifest;
  committedChunks: number;
  plannedChunks: number;
  quotaExceeded?: boolean;
  error?: string;
}

export interface UserCloudDatasetRecord {
  manifest: UserDatasetCloudManifest;
  dataset: DatasetInfo;
  updatedAtMs: number;
}

export type UserCloudUploadPhase =
  | 'discover_chunks'
  | 'prepare_manifest'
  | 'commit_batch'
  | 'delete_stale'
  | 'finalize_manifest';

export interface UserCloudDatasetDeps {
  firestoreDb?: Firestore;
  batchSize?: number;
  beforePhase?: (
    phase: UserCloudUploadPhase,
    info?: { batchIndex?: number; totalBatches?: number }
  ) => void | Promise<void>;
}

export async function saveUserCloudDataset(params: {
  uid: string;
  dataset: DatasetInfo;
  ticks: TickRecord[];
  onProgress?: (committedChunks: number, plannedChunks: number) => void;
} & UserCloudDatasetDeps): Promise<SaveUserCloudDatasetResult> {
  const { uid, dataset, ticks, onProgress, firestoreDb, batchSize, beforePhase } = params;
  const targetDb = firestoreDb ?? db;
  const symbol = sanitizeUserDatasetSymbol(dataset.symbol);
  if (!uid || !ticks || ticks.length === 0) {
    return {
      ok: false,
      committedChunks: 0,
      plannedChunks: 0,
      error: 'Cannot persist an empty dataset to Cloud Firestore.',
    };
  }

  const { chunks, indexEntries } = chunkTicksColumnar({
    symbol,
    source: (dataset.provider || 'Uploaded Dataset').slice(0, 120),
    ticks,
    published: false,
    partitionBy: 'day',
    quoteProvenance: dataset.quoteProvenance,
    includeLastPrices:
      dataset.quoteProvenance === 'executed_trade_estimated_spread' ||
      ticks.some((t) => typeof t.last === 'number' && Number.isFinite(t.last) && t.last > 0),
  });

  if (chunks.length === 0) {
    return {
      ok: false,
      committedChunks: 0,
      plannedChunks: 0,
      error: `No valid monotonic ticks available to chunk for ${symbol}.`,
    };
  }

  for (const ch of chunks) {
    const check = validateArchiveChunkRecord(ch);
    if (!check.valid) {
      return {
        ok: false,
        committedChunks: 0,
        plannedChunks: chunks.length,
        error: `Chunk "${ch.chunkId}" failed integrity check: ${check.errors.join(' ')}`,
      };
    }
  }

  const fingerprint = computeCloudChunksSha256({
    symbol,
    quoteProvenance: dataset.quoteProvenance || chunks[0]?.quoteProvenance,
    chunks,
  });
  const manifestRef = doc(targetDb, 'users', uid, 'datasets', symbol);
  const chunksPath = `users/${uid}/datasets/${symbol}/chunks`;
  const cleanDataset: DatasetInfo = {
    ...compactDatasetInfoForCloudManifest(dataset, symbol),
    cloudChunkCount: chunks.length,
    cloudSyncedAt: new Date().toISOString(),
    cloudFingerprint: fingerprint,
  };

  let existingManifest: UserDatasetCloudManifest | null = null;
  let manifestExists = false;
  const existingChunkIds = new Set<string>();
  const existingChunksMeta = new Map<
    string,
    { count: number; fromUtc: number; toUtc: number; hasLast: boolean }
  >();

  try {
    const [manifestSnap, chunksSnap] = await Promise.all([
      runWithRetry(() => getDoc(manifestRef)),
      runWithRetry(async () => {
        await beforePhase?.('discover_chunks');
        return getDocs(query(collection(targetDb, chunksPath), where('ownerId', '==', uid)));
      }),
    ]);
    if (manifestSnap.exists()) {
      manifestExists = true;
      existingManifest = manifestSnap.data() as UserDatasetCloudManifest;
    }
    for (const d of chunksSnap.docs) {
      existingChunkIds.add(d.id);
      const data = d.data() as Partial<UserDatasetChunkRecord>;
      existingChunksMeta.set(d.id, {
        count: typeof data.count === 'number' ? data.count : -1,
        fromUtc: typeof data.fromUtc === 'number' ? data.fromUtc : -1,
        toUtc: typeof data.toUtc === 'number' ? data.toUtc : -1,
        hasLast: Array.isArray(data.l),
      });
    }
  } catch (err) {
    return {
      ok: false,
      committedChunks: 0,
      plannedChunks: chunks.length,
      quotaExceeded: isCloudQuotaError(err),
      error: err instanceof Error ? err.message : 'Unable to read existing cloud dataset state.',
    };
  }

  const targetIdSet = new Set(chunks.map((c) => c.chunkId));
  const staleIds = Array.from(existingChunkIds).filter((id) => !targetIdSet.has(id));
  const allExistingMatchTarget = chunks.every((c) => {
    const meta = existingChunksMeta.get(c.chunkId);
    return (
      Boolean(meta) &&
      meta!.count === c.count &&
      meta!.fromUtc === c.fromUtc &&
      meta!.toUtc === c.toUtc &&
      meta!.hasLast === Array.isArray(c.l)
    );
  });

  // If the exact same complete dataset fingerprint is already committed in Firestore with no stale/mismatched chunks, refresh metadata only
  if (
    existingManifest &&
    existingManifest.fingerprint === fingerprint &&
    existingManifest.uploadComplete === true &&
    existingManifest.chunkCount === chunks.length &&
    staleIds.length === 0 &&
    allExistingMatchTarget
  ) {
    const manifestPayload: UserDatasetCloudManifest = stripUndefinedForFirestore({
      ownerId: uid,
      symbol,
      dataset: cleanDataset,
      chunkCount: chunks.length,
      totalTicks: existingManifest.totalTicks,
      fromUtc: existingManifest.fromUtc,
      toUtc: existingManifest.toUtc,
      chunkIndex: indexEntries,
      fingerprint,
      uploadComplete: true,
      committedChunks: chunks.length,
      plannedChunks: chunks.length,
    });
    try {
      await runWithRetry(() =>
        updateDoc(manifestRef, {
          dataset: manifestPayload.dataset,
          chunkCount: manifestPayload.chunkCount,
          totalTicks: manifestPayload.totalTicks,
          fromUtc: manifestPayload.fromUtc,
          toUtc: manifestPayload.toUtc,
          chunkIndex: manifestPayload.chunkIndex,
          fingerprint: manifestPayload.fingerprint,
          uploadComplete: true,
          committedChunks: chunks.length,
          plannedChunks: chunks.length,
          updatedAt: serverTimestamp(),
        })
      );
      onProgress?.(chunks.length, chunks.length);
      return {
        ok: true,
        manifest: manifestPayload,
        committedChunks: chunks.length,
        plannedChunks: chunks.length,
      };
    } catch (err) {
      return {
        ok: false,
        committedChunks: chunks.length,
        plannedChunks: chunks.length,
        quotaExceeded: isCloudQuotaError(err),
        error: err instanceof Error ? err.message : 'Unable to update cloud dataset manifest.',
      };
    }
  }

  const isResumeSameUpload = Boolean(
    existingManifest &&
      existingManifest.fingerprint === fingerprint &&
      existingManifest.uploadComplete === false &&
      existingManifest.plannedChunks === chunks.length
  );

  const committedIndexMap = new Map(
    (isResumeSameUpload ? existingManifest?.chunkIndex || [] : [])
      .filter((entry) => targetIdSet.has(entry.chunkId) && existingChunkIds.has(entry.chunkId))
      .map((entry) => [entry.chunkId, entry])
  );

  const commitManifestCheckpoint = async (uploadComplete: boolean): Promise<UserDatasetCloudManifest> => {
    const merged = mergeArchiveChunkIndex(Array.from(committedIndexMap.values()), []);
    const payload: UserDatasetCloudManifest = stripUndefinedForFirestore({
      ownerId: uid,
      symbol,
      dataset: {
        ...cleanDataset,
        cloudChunkCount: merged.chunkCount,
        isIncomplete: Boolean(cleanDataset.isIncomplete || !uploadComplete),
      },
      chunkCount: merged.chunkCount,
      totalTicks: merged.totalTicks,
      fromUtc: merged.fromUtc || chunks[0].fromUtc,
      toUtc: merged.toUtc || chunks[chunks.length - 1].toUtc,
      chunkIndex: merged.chunkIndex,
      fingerprint,
      uploadComplete,
      committedChunks: merged.chunkCount,
      plannedChunks: chunks.length,
    });

    if (!manifestExists) {
      await runWithRetry(() =>
        setDoc(manifestRef, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      manifestExists = true;
    } else {
      await runWithRetry(() =>
        updateDoc(manifestRef, {
          dataset: payload.dataset,
          chunkCount: payload.chunkCount,
          totalTicks: payload.totalTicks,
          fromUtc: payload.fromUtc,
          toUtc: payload.toUtc,
          chunkIndex: payload.chunkIndex,
          fingerprint: payload.fingerprint,
          uploadComplete: payload.uploadComplete,
          committedChunks: payload.committedChunks,
          plannedChunks: payload.plannedChunks,
          updatedAt: serverTimestamp(),
        })
      );
    }
    return payload;
  };

  let manifestPrepared = isResumeSameUpload;

  try {
    // Before modifying chunks for a new dataset OR replacing an existing completed/different dataset,
    // explicitly mark uploadComplete: false with the new fingerprint and planned chunk count.
    if (!manifestExists || !isResumeSameUpload) {
      await beforePhase?.('prepare_manifest');
      await commitManifestCheckpoint(false);
      manifestPrepared = true;
    }

    const chunksToWrite = isResumeSameUpload
      ? chunks.filter((c) => {
          if (!committedIndexMap.has(c.chunkId)) return true;
          const meta = existingChunksMeta.get(c.chunkId);
          return !(
            meta &&
            meta.count === c.count &&
            meta.fromUtc === c.fromUtc &&
            meta.toUtc === c.toUtc &&
            meta.hasLast === Array.isArray(c.l)
          );
        })
      : chunks;

    const effectiveBatchSize = Math.max(1, Math.min(100, Math.floor(batchSize ?? 10)));
    const totalBatches = Math.ceil(chunksToWrite.length / effectiveBatchSize);

    for (let i = 0; i < chunksToWrite.length; i += effectiveBatchSize) {
      const batchIndex = Math.floor(i / effectiveBatchSize);
      const slice = chunksToWrite.slice(i, i + effectiveBatchSize);
      await beforePhase?.('commit_batch', { batchIndex, totalBatches });

      await runWithRetry(async () => {
        const batch = writeBatch(targetDb);
        for (const ch of slice) {
          const chunkRef = doc(targetDb, 'users', uid, 'datasets', symbol, 'chunks', ch.chunkId);
          const boundedSource = ch.source.slice(0, 120);
          const cleanFlags = (ch.flags || 'BID_ASK').slice(0, 40);
          const optionalLast = Array.isArray(ch.l) ? { l: ch.l } : {};
          const docBody: UserDatasetChunkRecord = stripUndefinedForFirestore({
            ownerId: uid,
            symbol,
            chunkId: ch.chunkId,
            source: boundedSource,
            ...(ch.quoteProvenance ? { quoteProvenance: ch.quoteProvenance } : {}),
            flags: cleanFlags,
            fromUtc: ch.fromUtc,
            toUtc: ch.toUtc,
            count: ch.count,
            t: ch.t,
            b: ch.b,
            a: ch.a,
            v: ch.v,
            ...optionalLast,
          });

          if (existingChunkIds.has(ch.chunkId)) {
            batch.update(chunkRef, {
              source: docBody.source,
              quoteProvenance: docBody.quoteProvenance ?? deleteField(),
              flags: docBody.flags,
              fromUtc: docBody.fromUtc,
              toUtc: docBody.toUtc,
              count: docBody.count,
              t: docBody.t,
              b: docBody.b,
              a: docBody.a,
              v: docBody.v,
              l: Array.isArray(docBody.l) ? docBody.l : deleteField(),
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(chunkRef, {
              ...docBody,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
        await batch.commit();
      });

      for (const ch of slice) {
        existingChunkIds.add(ch.chunkId);
        committedIndexMap.set(ch.chunkId, {
          chunkId: ch.chunkId,
          fromUtc: ch.fromUtc,
          toUtc: ch.toUtc,
          count: ch.count,
        });
      }

      const isFinalBatch = i + effectiveBatchSize >= chunksToWrite.length;
      if (!isFinalBatch) {
        await commitManifestCheckpoint(false);
      }
      onProgress?.(committedIndexMap.size, chunks.length);
    }

    const allPlannedCommitted =
      committedIndexMap.size === chunks.length &&
      chunks.every((c) => committedIndexMap.has(c.chunkId) && existingChunkIds.has(c.chunkId));
    if (!allPlannedCommitted) {
      throw new Error(
        `Incomplete chunk commit verification for ${symbol}: ${committedIndexMap.size}/${chunks.length} chunks committed.`
      );
    }

    // Remove stale orphaned chunk documents ONLY after the replacement dataset has been committed and verified
    if (staleIds.length > 0) {
      await beforePhase?.('delete_stale');
      for (let i = 0; i < staleIds.length; i += 100) {
        const batch = writeBatch(targetDb);
        for (const staleId of staleIds.slice(i, i + 100)) {
          committedIndexMap.delete(staleId);
          batch.delete(doc(targetDb, 'users', uid, 'datasets', symbol, 'chunks', staleId));
        }
        await runWithRetry(() => batch.commit());
      }
    }

    await beforePhase?.('finalize_manifest');
    const finalManifest = await commitManifestCheckpoint(true);
    onProgress?.(chunks.length, chunks.length);
    return {
      ok: true,
      manifest: finalManifest,
      committedChunks: finalManifest.committedChunks,
      plannedChunks: chunks.length,
    };
  } catch (err) {
    // Record honest incomplete checkpoint when manifest was created or transitioned for this upload
    if (manifestPrepared && manifestExists) {
      await commitManifestCheckpoint(false).catch(() => {});
    }
    return {
      ok: false,
      committedChunks: committedIndexMap.size,
      plannedChunks: chunks.length,
      quotaExceeded: isCloudQuotaError(err),
      error: err instanceof Error ? err.message : `Failed while uploading ${symbol} chunks to Cloud Firestore.`,
    };
  }
}

export async function loadUserCloudDatasets(
  uid: string,
  options?: { firestoreDb?: Firestore }
): Promise<UserCloudDatasetRecord[]> {
  const targetDb = options?.firestoreDb ?? db;
  const path = `users/${uid}/datasets`;
  try {
    const q = query(collection(targetDb, path), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => {
        const data = d.data() as UserDatasetCloudManifest & { updatedAt?: unknown };
        const updatedAtMs = toTimestampMs(data.updatedAt);
        const dataset: DatasetInfo = {
          ...data.dataset,
          symbol: data.symbol,
          storageScope: 'cloud_persisted',
          cloudChunkCount: data.chunkCount,
          cloudSyncedAt: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : data.dataset?.cloudSyncedAt,
          cloudFingerprint: data.fingerprint,
          isIncomplete: Boolean(data.dataset?.isIncomplete || !data.uploadComplete),
        };
        return {
          manifest: data,
          dataset,
          updatedAtMs,
        };
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchUserCloudDatasetTicksWindow(params: {
  uid: string;
  manifest: UserDatasetCloudManifest;
  dateFromUtc?: number;
  dateToUtc?: number;
  onProgress?: (loadedChunks: number, totalChunks: number) => void;
  firestoreDb?: Firestore;
}): Promise<{
  ticks: TickRecord[];
  missingChunks: string[];
  requestedChunks: number;
  uploadComplete: boolean;
}> {
  const { uid, manifest, dateFromUtc, dateToUtc, onProgress, firestoreDb } = params;
  const targetDb = firestoreDb ?? db;
  const targets =
    typeof dateFromUtc === 'number' && typeof dateToUtc === 'number'
      ? selectChunksForRange(manifest.chunkIndex || [], dateFromUtc, dateToUtc)
      : [...(manifest.chunkIndex || [])].sort(
          (a, b) => a.fromUtc - b.fromUtc || a.chunkId.localeCompare(b.chunkId)
        );

  if (targets.length === 0) {
    return {
      ticks: [],
      missingChunks: [],
      requestedChunks: 0,
      uploadComplete: Boolean(manifest.uploadComplete),
    };
  }

  const basePath = `users/${uid}/datasets/${manifest.symbol}/chunks`;
  const allTicks: TickRecord[] = [];
  const missingChunks: string[] = [];
  const CONCURRENCY = 6;

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const group = targets.slice(i, i + CONCURRENCY);
    const loaded = await Promise.all(
      group.map(async (entry) => {
        const chunkPath = `${basePath}/${entry.chunkId}`;
        try {
          const snap = await getDoc(doc(targetDb, 'users', uid, 'datasets', manifest.symbol, 'chunks', entry.chunkId));
          if (!snap.exists()) {
            missingChunks.push(entry.chunkId);
            return [] as TickRecord[];
          }
          const data = snap.data() as UserDatasetChunkRecord;
          return unpackColumnarChunk(data);
        } catch (err) {
          handleFirestoreError(err, OperationType.GET, chunkPath);
        }
      })
    );
    for (const chunkTicks of loaded) {
      for (const tick of chunkTicks) {
        if (
          typeof dateFromUtc === 'number' &&
          typeof dateToUtc === 'number' &&
          (tick.timestampUtc < dateFromUtc || tick.timestampUtc > dateToUtc)
        ) {
          continue;
        }
        allTicks.push(tick);
      }
    }
    onProgress?.(Math.min(targets.length, i + group.length), targets.length);
  }

  allTicks.sort((a, b) => a.timestampUtc - b.timestampUtc);
  const deduped: TickRecord[] = [];
  let prevTs = -1;
  let prevBid = -1;
  let prevAsk = -1;
  for (const t of allTicks) {
    if (t.timestampUtc === prevTs && t.bid === prevBid && t.ask === prevAsk) {
      continue;
    }
    deduped.push(t);
    prevTs = t.timestampUtc;
    prevBid = t.bid;
    prevAsk = t.ask;
  }

  return {
    ticks: deduped,
    missingChunks,
    requestedChunks: targets.length,
    uploadComplete: Boolean(manifest.uploadComplete),
  };
}

export async function deleteUserCloudDataset(
  uid: string,
  rawSymbol: string,
  options?: { firestoreDb?: Firestore }
): Promise<{ ok: boolean; deletedChunks: number; error?: string }> {
  const targetDb = options?.firestoreDb ?? db;
  const symbol = sanitizeUserDatasetSymbol(rawSymbol);
  const chunksPath = `users/${uid}/datasets/${symbol}/chunks`;
  try {
    const snap = await getDocs(query(collection(targetDb, chunksPath), where('ownerId', '==', uid)));
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 100) {
      const batch = writeBatch(targetDb);
      for (const d of docs.slice(i, i + 100)) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }
    await deleteDoc(doc(targetDb, 'users', uid, 'datasets', symbol));
    return { ok: true, deletedChunks: docs.length };
  } catch (err) {
    return {
      ok: false,
      deletedChunks: 0,
      error: err instanceof Error ? err.message : `Unable to remove cloud dataset "${symbol}".`,
    };
  }
}

// -----------------------------------------------------------------------------
// Batch 12.5: Admin-Controlled Prop Evaluation Profiles, Versions, Requests,
// Admin-Only Notes, Audit Trail, and Lossless User Evaluation Reports
// -----------------------------------------------------------------------------

function stripProfileForPublicFirestore(profile: PropEvaluationProfile): PropEvaluationProfile {
  const cleanAffiliate = validateOptionalHttpUrl(
    profile.affiliateUrl,
    'Affiliate link URL'
  ).sanitized;
  return stripUndefinedForFirestore({
    id: profile.id,
    name: profile.name.trim().slice(0, 160),
    description: (profile.description || '').trim().slice(0, 2000),
    ...(cleanAffiliate ? { affiliateUrl: cleanAffiliate } : profile.affiliateUrl === '' ? { affiliateUrl: '' } : {}),
    category: profile.category || 'custom_fictional',
    status: profile.status || 'draft',
    version: Math.max(1, Math.floor(profile.version ?? 1)),
    versionId: profile.versionId || `${profile.id}_v${Math.max(1, Math.floor(profile.version ?? 1))}`,
    createdAtUtc: profile.createdAtUtc || new Date().toISOString(),
    updatedAtUtc: profile.updatedAtUtc || new Date().toISOString(),
    effectiveDateUtc: profile.effectiveDateUtc ?? null,
    publishedAtUtc: profile.publishedAtUtc ?? null,
    createdByAdminId: profile.createdByAdminId || 'system_admin',
    updatedByAdminId: profile.updatedByAdminId || 'system_admin',
    ...(profile.sourceRequestId !== undefined ? { sourceRequestId: profile.sourceRequestId ?? null } : {}),
    ...(Array.isArray(profile.pendingSupersessionVersionIds)
      ? { pendingSupersessionVersionIds: profile.pendingSupersessionVersionIds.slice(0, 500) }
      : {}),
    usageCount: Math.max(0, Math.floor(profile.usageCount ?? 0)),
    isFictional: true,
    initialBalance: profile.initialBalance,
    accountCurrency: (profile.accountCurrency || 'USD').toUpperCase().slice(0, 5),
    startingBalance: profile.startingBalance ?? profile.initialBalance,
    startingEquity: profile.startingEquity ?? profile.startingBalance ?? profile.initialBalance,
    scalingFactor: profile.scalingFactor ?? 1,
    ...(profile.accountMetadata ? { accountMetadata: profile.accountMetadata.slice(0, 500) } : {}),
    maxCalendarDays: profile.maxCalendarDays ?? null,
    maxTradingDays: profile.maxTradingDays ?? null,
    dailyLossLimitPct: profile.dailyLossLimitPct,
    dailyLossBasis: profile.dailyLossBasis,
    ...(profile.dailyResetBoundaryMode ? { dailyResetBoundaryMode: profile.dailyResetBoundaryMode } : {}),
    maxOverallLossPct: profile.maxOverallLossPct,
    overallLossBasis: profile.overallLossBasis,
    overallBreachBasis: profile.overallBreachBasis || 'equity',
    ...(typeof profile.overallTrailingLockAtInitial === 'boolean'
      ? { overallTrailingLockAtInitial: profile.overallTrailingLockAtInitial }
      : {}),
    profitObjectivePct: profile.profitObjectivePct,
    ...(profile.stagedObjectives ? { stagedObjectives: profile.stagedObjectives } : {}),
    ...(profile.completionConditionMode ? { completionConditionMode: profile.completionConditionMode } : {}),
    minTradingDays: profile.minTradingDays,
    minTrades: profile.minTrades,
    maxSingleDayProfitSharePct: profile.maxSingleDayProfitSharePct ?? null,
    ...(profile.consistencyMethod ? { consistencyMethod: profile.consistencyMethod } : {}),
    recoveryRequiredAfterWarningPct: profile.recoveryRequiredAfterWarningPct ?? null,
    warningThresholdPct: profile.warningThresholdPct ?? null,
    ...(profile.tradingDayDefinition ? { tradingDayDefinition: profile.tradingDayDefinition } : {}),
    ...(profile.rulePriority ? { rulePriority: profile.rulePriority } : {}),
    ...(profile.ruleToggles ? { ruleToggles: profile.ruleToggles } : {}),
    ...(profile.ruleDescriptions ? { ruleDescriptions: profile.ruleDescriptions } : {}),
    resetTimezone: profile.resetTimezone || 'UTC',
    resetHourLocal: profile.resetHourLocal ?? 0,
    sourceTag: 'admin',
  });
}

function normalizeIsoUtcOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
}

function resolveAuditLogIdForIdempotencyKey(idempotencyKey: string): string {
  // Preserve direct `audit_${key}` IDs for short non-colliding legacy keys while
  // preventing `audit_`-prefix aliasing and 128-char truncation collisions via SHA-256.
  if (
    !idempotencyKey.startsWith('audit_') &&
    !idempotencyKey.startsWith('h_') &&
    idempotencyKey.length <= 122
  ) {
    return `audit_${idempotencyKey}`;
  }
  return `audit_h_${sha256HexSync(idempotencyKey).slice(0, 56)}`;
}

function normalizeComparableCoreProfile(
  profile: PropEvaluationProfile,
  targetVersion: number
): PropEvaluationProfile {
  return stripProfileForPublicFirestore({
    ...profile,
    status: 'draft',
    version: targetVersion,
    versionId: `${profile.id}_v${targetVersion}`,
    createdAtUtc: '1970-01-01T00:00:00.000Z',
    updatedAtUtc: '1970-01-01T00:00:00.000Z',
    publishedAtUtc: null,
    effectiveDateUtc: null,
    createdByAdminId: 'norm',
    updatedByAdminId: 'norm',
    usageCount: 0,
    sourceRequestId: null,
    pendingSupersessionVersionIds: undefined,
  });
}

function computeProfilePublishFingerprint(params: {
  adminUid: string;
  profile: PropEvaluationProfile;
  mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
  nextStatus: PropEvaluationProfileStatus;
  changeSummary?: string;
  adminNotes?: string;
  requestId?: string | null;
  expectedPreviousVersion: number | null;
  targetVersion: number;
}): string {
  const {
    adminUid,
    profile,
    mode,
    nextStatus,
    changeSummary,
    adminNotes,
    requestId,
    expectedPreviousVersion,
    targetVersion,
  } = params;
  const normalizedEffectiveDateUtc = normalizeIsoUtcOrNull(profile.effectiveDateUtc);
  const normalized = stripProfileForPublicFirestore({
    ...profile,
    status: nextStatus,
    version: targetVersion,
    versionId: `${profile.id}_v${targetVersion}`,
    createdAtUtc: '1970-01-01T00:00:00.000Z',
    updatedAtUtc: '1970-01-01T00:00:00.000Z',
    publishedAtUtc: null,
    effectiveDateUtc: normalizedEffectiveDateUtc,
    createdByAdminId: 'norm',
    updatedByAdminId: 'norm',
    usageCount: 0,
    sourceRequestId: requestId ?? profile.sourceRequestId ?? null,
    pendingSupersessionVersionIds: undefined,
  });
  return sha256HexSync(
    canonicalJsonStringify({
      adminUid,
      mode,
      nextStatus,
      expectedPreviousVersion,
      targetVersion,
      requestId: requestId ?? null,
      resolvedRequestId: requestId ?? profile.sourceRequestId ?? null,
      changeSummary: typeof changeSummary === 'string' ? changeSummary.trim().slice(0, 400) : null,
      adminNotes: typeof adminNotes === 'string' ? adminNotes.slice(0, 4000) : null,
      effectiveDateUtc: normalizedEffectiveDateUtc,
      profile: normalized,
    })
  );
}

const REQUEST_ALLOWED_TRANSITIONS: Record<
  PropEvaluationRequestStatus,
  readonly PropEvaluationRequestStatus[]
> = {
  submitted: ['submitted', 'under_review', 'more_info_required', 'approved', 'rejected'],
  under_review: ['under_review', 'more_info_required', 'approved', 'rejected'],
  more_info_required: ['more_info_required', 'under_review', 'approved', 'rejected'],
  approved: ['approved', 'under_review', 'rejected'],
  rejected: ['rejected', 'under_review'],
};

function isValidClientRequestTransition(
  prevStatus: PropEvaluationRequestStatus,
  nextStatus: PropEvaluationRequestStatus,
  completedAtUtc: string | null | undefined
): boolean {
  if (completedAtUtc) {
    return prevStatus === 'approved' && nextStatus === 'approved';
  }
  return (REQUEST_ALLOWED_TRANSITIONS[prevStatus] || []).includes(nextStatus);
}

export class ProfilePublicationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfilePublicationConflictError';
  }
}

export interface SeedEvaluationProfilesResult {
  seeded: boolean;
  createdProfileIds: string[];
  recoveredVersionProfileIds: string[];
  skippedExistingProfileIds: string[];
  failedProfiles: Array<{ profileId: string; error: string }>;
  complete: boolean;
}

export class EvaluationProfileSeedError extends Error {
  readonly report: SeedEvaluationProfilesResult;

  constructor(message: string, report: SeedEvaluationProfilesResult) {
    super(message);
    this.name = 'EvaluationProfileSeedError';
    this.report = report;
  }
}

export type CloudProfilePublishPhase =
  | 'precheck_reads'
  | 'before_transaction_commit'
  | 'stage_parent_profile'
  | 'supersede_prior_versions'
  | 'write_version_record'
  | 'write_admin_notes'
  | 'write_audit_log'
  | 'link_approved_request'
  | 'overflow_supersede_batch';

export interface CloudProfilePublishPhaseInfo {
  profileId: string;
  versionId: string;
  mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
  attempt: number;
}

export type SeedProfilePhase =
  | 'before_profile'
  | 'inside_transaction_before_write'
  | 'after_profile_commit';

export interface EvaluationCloudDeps {
  firestoreDb?: Firestore;
  firestoreOps?: Partial<FirestoreArchiveOps>;
}

const MAX_TX_PRIOR_SUPERSESSIONS = 475;
const OVERFLOW_SUPERSESSION_BATCH_SIZE = 200;

export async function isCloudEvaluationCatalogInitialized(
  options?: EvaluationCloudDeps
): Promise<boolean> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const path = 'evaluation_catalog_meta/default';
  try {
    const snap = await ops.getDoc(ops.doc(targetDb, 'evaluation_catalog_meta', 'default'));
    return snap.exists() && Boolean((snap.data() as { initialized?: boolean })?.initialized === true);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function listCloudEvaluationProfiles(
  isAdminAccess: boolean,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfile[]> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const path = 'evaluation_profiles';
  try {
    const q = isAdminAccess
      ? ops.query(ops.collection(targetDb, path))
      : ops.query(ops.collection(targetDb, path), ops.where('status', '==', 'active'));
    const snap = await ops.getDocs(q);
    return snap.docs
      .map((d) => d.data() as PropEvaluationProfile)
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function seedDefaultEvaluationProfilesIfEmpty(
  adminUid: string,
  options?: EvaluationCloudDeps & {
    beforeProfileSeed?: (profileId: string, phase: SeedProfilePhase) => void | Promise<void>;
    throwOnFailure?: boolean;
  }
): Promise<SeedEvaluationProfilesResult> {
  const emptyReport: SeedEvaluationProfilesResult = {
    seeded: false,
    createdProfileIds: [],
    recoveredVersionProfileIds: [],
    skippedExistingProfileIds: [],
    failedProfiles: [],
    complete: true,
  };
  if (!adminUid) return emptyReport;
  if (!FIRESTORE_DOC_ID_RE.test(adminUid)) {
    throw new Error(`Invalid administrator UID "${adminUid}" for evaluation profile seeding.`);
  }

  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };

  const createdProfileIds: string[] = [];
  const recoveredVersionProfileIds: string[] = [];
  const skippedExistingProfileIds: string[] = [];
  const failedProfiles: Array<{ profileId: string; error: string }> = [];

  for (const preset of DEFAULT_PROP_EVALUATION_PROFILES) {
    const profileId = preset.id;
    const v1Id = `${profileId}_v1`;
    const profileRef = ops.doc(targetDb, 'evaluation_profiles', profileId);
    const v1Ref = ops.doc(targetDb, 'evaluation_profiles', profileId, 'versions', v1Id);

    try {
      await options?.beforeProfileSeed?.(profileId, 'before_profile');
      const now = new Date().toISOString();

      const outcome = await runWithRetry(() =>
        ops.runTransaction(targetDb, async (tx) => {
          const profileSnap = await tx.get(profileRef);
          const v1Snap = await tx.get(v1Ref);

          if (!profileSnap.exists()) {
            if (v1Snap.exists()) {
              throw new Error(
                `Cannot seed evaluation profile "${profileId}": orphaned version record "${v1Id}" exists without parent profile.`
              );
            }
            await options?.beforeProfileSeed?.(profileId, 'inside_transaction_before_write');
            const cleanProfile = stripProfileForPublicFirestore({
              ...preset,
              status: 'active',
              version: 1,
              versionId: v1Id,
              createdAtUtc: preset.createdAtUtc ?? now,
              updatedAtUtc: now,
              publishedAtUtc: preset.publishedAtUtc ?? now,
              effectiveDateUtc: preset.effectiveDateUtc ?? now,
              createdByAdminId: adminUid,
              updatedByAdminId: adminUid,
              usageCount: 0,
              sourceTag: 'admin',
            });
            tx.set(profileRef, {
              ...cleanProfile,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
            tx.set(v1Ref, {
              versionId: v1Id,
              profileId,
              version: 1,
              publicationStatus: 'published',
              publishedAtUtc: now,
              createdAtUtc: now,
              publishedByAdminId: adminUid,
              changeSummary: 'Initial administrator baseline fictional profile seed',
              snapshot: cleanProfile,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
            return 'created' as const;
          }

          // Existing valid profile MUST NEVER be overwritten; only recover missing v1 when parent is genuinely at v1
          if (!v1Snap.exists()) {
            const existingData = profileSnap.data() as PropEvaluationProfile;
            const existingVersion = existingData.version ?? 1;
            if (existingVersion > 1 || (existingData.versionId && existingData.versionId !== v1Id)) {
              throw new Error(
                `Cannot fabricate historical v1 snapshot for customized profile "${profileId}" (current v${existingVersion}, versionId=${existingData.versionId ?? 'unknown'}). Manual historical recovery required.`
              );
            }
            await options?.beforeProfileSeed?.(profileId, 'inside_transaction_before_write');
            const v1Snapshot = stripProfileForPublicFirestore({
              ...existingData,
              version: 1,
              versionId: v1Id,
              createdByAdminId: existingData.createdByAdminId || adminUid,
              updatedByAdminId: existingData.updatedByAdminId || existingData.createdByAdminId || adminUid,
              sourceTag: 'admin',
            });

            const v1PubStatus: PropEvaluationProfileVersion['publicationStatus'] =
              existingData.status === 'active'
                ? 'published'
                : existingData.status === 'archived'
                  ? 'archived'
                  : 'draft';

            tx.set(v1Ref, {
              versionId: v1Id,
              profileId,
              version: 1,
              publicationStatus: v1PubStatus,
              publishedAtUtc:
                v1PubStatus === 'published'
                  ? (existingData.publishedAtUtc ?? existingData.createdAtUtc ?? now)
                  : null,
              createdAtUtc: existingData.createdAtUtc ?? now,
              publishedByAdminId: existingData.createdByAdminId || adminUid,
              changeSummary: 'Recovered missing initial v1 version record from current parent v1 state',
              snapshot: v1Snapshot,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
            return 'recovered_version' as const;
          }

          return 'skipped' as const;
        })
      );

      await options?.beforeProfileSeed?.(profileId, 'after_profile_commit');

      if (outcome === 'created') {
        createdProfileIds.push(profileId);
      } else if (outcome === 'recovered_version') {
        recoveredVersionProfileIds.push(profileId);
      } else {
        skippedExistingProfileIds.push(profileId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedProfiles.push({ profileId, error: msg });
    }
  }

  if (failedProfiles.length === 0) {
    try {
      const metaRef = ops.doc(targetDb, 'evaluation_catalog_meta', 'default');
      await runWithRetry(() =>
        ops.runTransaction(targetDb, async (tx) => {
          const metaSnap = await tx.get(metaRef);
          if (metaSnap.exists() && (metaSnap.data() as { initialized?: boolean })?.initialized === true) {
            return;
          }
          const now = new Date().toISOString();
          if (!metaSnap.exists()) {
            tx.set(metaRef, {
              initialized: true,
              updatedAtUtc: now,
              updatedByAdminId: adminUid,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          } else {
            tx.update(metaRef, {
              initialized: true,
              updatedAtUtc: now,
              updatedByAdminId: adminUid,
              createdAt: metaSnap.data().createdAt ?? ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          }
        })
      );
    } catch (err) {
      failedProfiles.push({
        profileId: 'evaluation_catalog_meta',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const report: SeedEvaluationProfilesResult = {
    seeded: createdProfileIds.length > 0 || recoveredVersionProfileIds.length > 0,
    createdProfileIds,
    recoveredVersionProfileIds,
    skippedExistingProfileIds,
    failedProfiles,
    complete: failedProfiles.length === 0,
  };

  if (failedProfiles.length > 0 && options?.throwOnFailure !== false) {
    const summary = failedProfiles.map((f) => `${f.profileId}: ${f.error}`).join('; ');
    throw new EvaluationProfileSeedError(
      `Evaluation profile default seeding incomplete (${createdProfileIds.length} created, ${recoveredVersionProfileIds.length} recovered, ${skippedExistingProfileIds.length} skipped, ${failedProfiles.length} failed): ${summary}`,
      report
    );
  }

  return report;
}

export async function listCloudEvaluationProfileVersions(
  profileId: string,
  isAdminAccess: boolean,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationProfileVersion[]> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const path = `evaluation_profiles/${profileId}/versions`;
  try {
    if (isAdminAccess) {
      const snap = await ops.getDocs(ops.query(ops.collection(targetDb, path)));
      return snap.docs
        .map((d) => d.data() as PropEvaluationProfileVersion)
        .sort((a, b) => b.version - a.version);
    }

    const parentRef = ops.doc(targetDb, 'evaluation_profiles', profileId);
    let parentSnap;
    try {
      parentSnap = await ops.getDoc(parentRef);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      if (msg.includes('permission') || msg.includes('insufficient')) {
        return [];
      }
      throw err;
    }
    if (!parentSnap.exists()) return [];
    const parentData = parentSnap.data() as PropEvaluationProfile;
    if (parentData.status !== 'active' || !parentData.versionId) {
      return [];
    }
    const verSnap = await ops.getDoc(
      ops.doc(targetDb, 'evaluation_profiles', profileId, 'versions', parentData.versionId)
    );
    if (!verSnap.exists()) return [];
    const ver = verSnap.data() as PropEvaluationProfileVersion;
    return ver.publicationStatus === 'published' ? [ver] : [];
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export interface OverflowSupersessionProfileResult {
  profileId: string;
  profileName?: string;
  supersededVersionIds: string[];
  remainingPendingIds: string[];
  clearedPending: boolean;
  batchesCommitted: number;
}

export interface BatchOverflowRecoverySummary {
  detectedProfileIds: string[];
  recoveredProfileIds: string[];
  failedProfiles: Array<{
    profileId: string;
    profileName: string;
    remainingPendingIds: string[];
    error: string;
  }>;
  totalVersionsSuperseded: number;
  results: OverflowSupersessionProfileResult[];
}

async function supersedePublishedVersionSliceTx(params: {
  targetDb: Firestore;
  ops: FirestoreArchiveOps;
  profileId: string;
  versionIds: string[];
  fallbackActiveVersionId?: string | null;
}): Promise<{
  newlySuperseded: string[];
  verifiedNonPublished: string[];
}> {
  const { targetDb, ops, profileId, versionIds, fallbackActiveVersionId } = params;
  const profileRef = ops.doc(targetDb, 'evaluation_profiles', profileId);
  const dedupedIds = Array.from(
    new Set(versionIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  );
  if (dedupedIds.length === 0) {
    return { newlySuperseded: [], verifiedNonPublished: [] };
  }

  for (let raceAttempt = 0; raceAttempt < 4; raceAttempt++) {
    let attemptedWriteIds: string[] = [];
    try {
      return await runWithRetry(() =>
        ops.runTransaction(targetDb, async (tx) => {
          attemptedWriteIds = [];
          const parentSnap = await tx.get(profileRef);
          const parentData = parentSnap.exists() ? (parentSnap.data() as PropEvaluationProfile) : null;
          const freshActiveVersionId = parentData
            ? parentData.versionId || `${parentData.id}_v${parentData.version ?? 1}`
            : (fallbackActiveVersionId ?? null);

          const candidates = dedupedIds.filter((vid) => vid !== freshActiveVersionId);
          const verSnaps = [];
          for (const vid of candidates) {
            const verRef = ops.doc(targetDb, 'evaluation_profiles', profileId, 'versions', vid);
            verSnaps.push(await tx.get(verRef));
          }

          const newlySuperseded: string[] = [];
          const verifiedNonPublished: string[] = [];

          for (let i = 0; i < candidates.length; i++) {
            const verId = candidates[i];
            const verSnap = verSnaps[i];
            if (!verSnap.exists()) {
              verifiedNonPublished.push(verId);
              continue;
            }
            const verData = verSnap.data() as PropEvaluationProfileVersion;
            if (verData.publicationStatus === 'published') {
              attemptedWriteIds.push(verId);
              tx.update(verSnap.ref, {
                publicationStatus: 'superseded',
                updatedAt: ops.serverTimestamp(),
              });
              newlySuperseded.push(verId);
              verifiedNonPublished.push(verId);
            } else {
              verifiedNonPublished.push(verId);
            }
          }

          return { newlySuperseded, verifiedNonPublished };
        })
      );
    } catch (err) {
      const code = String((err as { code?: string })?.code ?? '').toLowerCase();
      const msg = String((err as { message?: string })?.message ?? '');
      const isPermDenied = code.includes('permission-denied') || /PERMISSION_DENIED/i.test(msg);
      if (isPermDenied && attemptedWriteIds.length > 0 && raceAttempt < 3) {
        // Verify via admin-only version reads whether a concurrent recovery worker
        // already superseded one of our attempted candidates between tx.get and commit.
        let concurrentProgressionConfirmed = false;
        try {
          for (const vid of attemptedWriteIds) {
            const checkSnap = await ops.getDoc(
              ops.doc(targetDb, 'evaluation_profiles', profileId, 'versions', vid)
            );
            if (!checkSnap.exists()) {
              concurrentProgressionConfirmed = true;
              break;
            }
            const st = (checkSnap.data() as PropEvaluationProfileVersion).publicationStatus;
            if (st === 'superseded' || st === 'archived') {
              concurrentProgressionConfirmed = true;
              break;
            }
          }
        } catch {
          // Non-admin read or unreachable doc — never mask genuine PERMISSION_DENIED
          concurrentProgressionConfirmed = false;
        }
        if (concurrentProgressionConfirmed) {
          await new Promise((r) => setTimeout(r, 40 * (raceAttempt + 1)));
          continue;
        }
      }
      throw err;
    }
  }

  return { newlySuperseded: [], verifiedNonPublished: [] };
}

export async function recoverPendingEvaluationProfileSupersessions(
  params: {
    adminUid: string;
    profileId: string;
    batchSize?: number;
    beforeBatch?: (versionIds: string[]) => void | Promise<void>;
    beforeCleanupTx?: (info: {
      profileId: string;
      verifiedSupersededIds: string[];
      remainingCandidateIds: string[];
    }) => void | Promise<void>;
  } & EvaluationCloudDeps
): Promise<OverflowSupersessionProfileResult> {
  const {
    adminUid,
    profileId,
    batchSize,
    beforeBatch,
    beforeCleanupTx,
    firestoreDb,
    firestoreOps,
  } = params;
  if (!FIRESTORE_DOC_ID_RE.test(adminUid)) {
    throw new Error(`Invalid administrator UID "${adminUid}".`);
  }
  if (!FIRESTORE_DOC_ID_RE.test(profileId)) {
    throw new Error(`Invalid evaluation profile ID "${profileId}".`);
  }
  const effectiveBatchSize = Math.max(
    1,
    Math.min(
      OVERFLOW_SUPERSESSION_BATCH_SIZE,
      Math.floor(typeof batchSize === 'number' && Number.isFinite(batchSize) ? batchSize : OVERFLOW_SUPERSESSION_BATCH_SIZE)
    )
  );

  const targetDb = firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(firestoreOps || {}) };
  const profileRef = ops.doc(targetDb, 'evaluation_profiles', profileId);

  const parentSnap = await ops.getDoc(profileRef);
  if (!parentSnap.exists()) {
    throw new Error(`Evaluation profile "${profileId}" does not exist.`);
  }
  const parent = parentSnap.data() as PropEvaluationProfile;
  const initialVersion = parent.version ?? 1;
  const activeVersionId = parent.versionId || `${parent.id}_v${initialVersion}`;
  const initialPendingIds = Array.isArray(parent.pendingSupersessionVersionIds)
    ? Array.from(
        new Set(
          parent.pendingSupersessionVersionIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        )
      )
    : [];

  const publishedSnap = await ops.getDocs(
    ops.query(
      ops.collection(targetDb, 'evaluation_profiles', profileId, 'versions'),
      ops.where('publicationStatus', '==', 'published')
    )
  );
  const toSupersedeSet = new Set<string>();
  for (const d of publishedSnap.docs) {
    if (d.id !== activeVersionId) {
      toSupersedeSet.add(d.id);
    }
  }

  // Track IDs we have verified are already non-published (excluding activeVersionId)
  // vs IDs still requiring a supersession transaction write.
  const verifiedProcessedSet = new Set<string>();
  for (const pid of initialPendingIds) {
    if (pid === activeVersionId || toSupersedeSet.has(pid)) {
      continue;
    }
    const verSnap = await ops.getDoc(
      ops.doc(targetDb, 'evaluation_profiles', profileId, 'versions', pid)
    );
    if (!verSnap.exists()) {
      verifiedProcessedSet.add(pid);
    } else {
      const st = (verSnap.data() as PropEvaluationProfileVersion).publicationStatus;
      if (st === 'published') {
        toSupersedeSet.add(pid);
      } else {
        verifiedProcessedSet.add(pid);
      }
    }
  }

  const toSupersede = Array.from(toSupersedeSet).sort();
  const supersededVersionIds: string[] = [];
  let batchesCommitted = 0;

  for (let i = 0; i < toSupersede.length; i += effectiveBatchSize) {
    const slice = toSupersede.slice(i, i + effectiveBatchSize);
    await beforeBatch?.(slice);
    const sliceRes = await supersedePublishedVersionSliceTx({
      targetDb,
      ops,
      profileId,
      versionIds: slice,
      fallbackActiveVersionId: activeVersionId,
    });
    if (sliceRes.newlySuperseded.length > 0) {
      batchesCommitted += 1;
    }
    for (const verId of sliceRes.newlySuperseded) {
      supersededVersionIds.push(verId);
    }
    for (const verId of sliceRes.verifiedNonPublished) {
      verifiedProcessedSet.add(verId);
    }
  }

  // Post-batch re-verification: any prior version still reported as 'published' MUST stay pending
  // and must never be removed by this worker's cleanup transaction.
  const postPublishedSnap = await ops.getDocs(
    ops.query(
      ops.collection(targetDb, 'evaluation_profiles', profileId, 'versions'),
      ops.where('publicationStatus', '==', 'published')
    )
  );
  const stillPublishedSet = new Set<string>();
  for (const d of postPublishedSnap.docs) {
    if (d.id !== activeVersionId) {
      stillPublishedSet.add(d.id);
      verifiedProcessedSet.delete(d.id);
    }
  }

  await beforeCleanupTx?.({
    profileId,
    verifiedSupersededIds: Array.from(verifiedProcessedSet),
    remainingCandidateIds: Array.from(stillPublishedSet),
  });

  let clearedPending = false;
  let remainingPendingIds: string[] = [];

  const cleanupResult = await runWithRetry(() =>
    ops.runTransaction(targetDb, async (tx) => {
      const freshParent = await tx.get(profileRef);
      if (!freshParent.exists()) {
        return { cleared: false, remaining: [] as string[] };
      }
      const freshData = freshParent.data() as PropEvaluationProfile;
      const freshActiveVersionId = freshData.versionId || `${freshData.id}_v${freshData.version ?? 1}`;
      const freshPending = Array.isArray(freshData.pendingSupersessionVersionIds)
        ? Array.from(
            new Set(
              freshData.pendingSupersessionVersionIds.filter(
                (id): id is string => typeof id === 'string' && id.length > 0
              )
            )
          )
        : [];
      if (freshPending.length === 0) {
        return { cleared: false, remaining: [] as string[] };
      }

      // Remove ONLY IDs that this recovery pass verified as superseded (and that are not still published).
      // Any IDs added concurrently by another publish or unverified by this pass stay preserved.
      const nextRemaining = freshPending.filter((pid) => {
        if (pid === freshActiveVersionId) return false;
        if (stillPublishedSet.has(pid)) return true;
        if (freshData.version !== initialVersion && pid === activeVersionId) {
          // Concurrent version bump turned our old activeVersionId into a superseded candidate; never drop it
          return true;
        }
        return !verifiedProcessedSet.has(pid);
      });

      if (nextRemaining.length === freshPending.length) {
        // Nothing verified by this pass can be safely removed; do not clobber concurrent pending state
        return { cleared: false, remaining: nextRemaining };
      }

      tx.update(profileRef, {
        pendingSupersessionVersionIds: nextRemaining,
        updatedAtUtc: new Date().toISOString(),
        updatedByAdminId: adminUid,
        updatedAt: ops.serverTimestamp(),
      });
      return { cleared: nextRemaining.length === 0, remaining: nextRemaining };
    })
  );

  clearedPending = cleanupResult.cleared;
  remainingPendingIds = cleanupResult.remaining;

  return {
    profileId,
    profileName: parent.name,
    supersededVersionIds,
    remainingPendingIds,
    clearedPending,
    batchesCommitted,
  };
}

export async function recoverAllPendingEvaluationProfileSupersessions(
  params: {
    adminUid: string;
    profiles?: PropEvaluationProfile[];
    batchSize?: number;
    beforeProfile?: (profileId: string) => void | Promise<void>;
    beforeBatch?: (profileId: string, versionIds: string[]) => void | Promise<void>;
    beforeCleanupTx?: (info: {
      profileId: string;
      verifiedSupersededIds: string[];
      remainingCandidateIds: string[];
    }) => void | Promise<void>;
  } & EvaluationCloudDeps
): Promise<BatchOverflowRecoverySummary> {
  const {
    adminUid,
    profiles,
    batchSize,
    beforeProfile,
    beforeBatch,
    beforeCleanupTx,
    firestoreDb,
    firestoreOps,
  } = params;
  if (!FIRESTORE_DOC_ID_RE.test(adminUid)) {
    throw new Error(`Invalid administrator UID "${adminUid}".`);
  }

  const targetDb = firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(firestoreOps || {}) };

  const sourceProfiles =
    profiles ?? (await listCloudEvaluationProfiles(true, { firestoreDb: targetDb, firestoreOps: ops }));
  const pendingProfiles = sourceProfiles.filter(
    (p) => Array.isArray(p.pendingSupersessionVersionIds) && p.pendingSupersessionVersionIds.length > 0
  );

  const detectedProfileIds = pendingProfiles.map((p) => p.id);
  const recoveredProfileIds: string[] = [];
  const failedProfiles: BatchOverflowRecoverySummary['failedProfiles'] = [];
  const results: OverflowSupersessionProfileResult[] = [];
  let totalVersionsSuperseded = 0;

  for (const prof of pendingProfiles) {
    try {
      await beforeProfile?.(prof.id);
      const res = await recoverPendingEvaluationProfileSupersessions({
        adminUid,
        profileId: prof.id,
        batchSize,
        beforeBatch: beforeBatch ? (vIds) => beforeBatch(prof.id, vIds) : undefined,
        beforeCleanupTx,
        firestoreDb: targetDb,
        firestoreOps: ops,
      });
      results.push(res);
      totalVersionsSuperseded += res.supersededVersionIds.length;
      if (res.remainingPendingIds.length === 0) {
        recoveredProfileIds.push(prof.id);
      } else {
        failedProfiles.push({
          profileId: prof.id,
          profileName: prof.name || prof.id,
          remainingPendingIds: res.remainingPendingIds,
          error: `${res.remainingPendingIds.length} pending supersession ID(s) still require recovery.`,
        });
      }
    } catch (err) {
      let currentRemaining = prof.pendingSupersessionVersionIds ?? [];
      try {
        const freshSnap = await ops.getDoc(ops.doc(targetDb, 'evaluation_profiles', prof.id));
        if (freshSnap.exists()) {
          const freshData = freshSnap.data() as PropEvaluationProfile;
          if (Array.isArray(freshData.pendingSupersessionVersionIds)) {
            currentRemaining = freshData.pendingSupersessionVersionIds;
          }
        }
      } catch {
        // Ignore secondary read failure when reporting original recovery error
      }
      failedProfiles.push({
        profileId: prof.id,
        profileName: prof.name || prof.id,
        remainingPendingIds: currentRemaining,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    detectedProfileIds,
    recoveredProfileIds,
    failedProfiles,
    totalVersionsSuperseded,
    results,
  };
}

export async function saveCloudEvaluationProfile(
  params: {
    adminUid: string;
    profile: PropEvaluationProfile;
    mode: 'create' | 'edit_draft' | 'replace_version' | 'duplicate';
    changeSummary?: string;
    adminNotes?: string;
    requestId?: string | null;
    previousProfile?: PropEvaluationProfile | null;
    idempotencyKey?: string;
    beforePhase?: (
      phase: CloudProfilePublishPhase,
      info: CloudProfilePublishPhaseInfo
    ) => void | Promise<void>;
  } & EvaluationCloudDeps
): Promise<{
  profile: PropEvaluationProfile;
  versionRecord: PropEvaluationProfileVersion;
  auditLog: PropEvaluationAuditLogEntry;
}> {
  const {
    adminUid,
    profile,
    mode,
    changeSummary,
    adminNotes,
    requestId,
    previousProfile,
    idempotencyKey,
    beforePhase,
    firestoreDb,
    firestoreOps,
  } = params;

  if (!FIRESTORE_DOC_ID_RE.test(adminUid)) {
    throw new Error(`Invalid administrator UID "${adminUid}" for evaluation profile publication.`);
  }
  if (!FIRESTORE_DOC_ID_RE.test(profile.id)) {
    throw new Error(`Invalid evaluation profile ID "${profile.id}".`);
  }
  if (idempotencyKey !== undefined && !FIRESTORE_DOC_ID_RE.test(idempotencyKey)) {
    throw new Error(`Invalid idempotency key "${idempotencyKey}".`);
  }
  if (requestId && !FIRESTORE_DOC_ID_RE.test(requestId)) {
    throw new Error(`Invalid request ID "${requestId}".`);
  }

  const check = validatePropEvaluationProfile(profile);
  if (!check.valid) {
    throw new Error(`Invalid evaluation profile configuration: ${check.errors.join(' ')}`);
  }

  const targetDb = firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(firestoreOps || {}) };
  const profileRef = ops.doc(targetDb, 'evaluation_profiles', profile.id);
  const metaRef = ops.doc(targetDb, 'evaluation_catalog_meta', 'default');

  const now = new Date().toISOString();
  const nextStatus: PropEvaluationProfileStatus = profile.status || 'draft';
  const resolvedRequestId = requestId ?? profile.sourceRequestId ?? null;

  // Establish fixed optimistic concurrency baseline BEFORE entering runTransaction
  // so automatic Firestore transaction retries cannot silently rebase onto concurrent admin writes.
  let expectedBaseline: {
    exists: boolean;
    version: number;
    updatedAtUtc: string | null;
    status: PropEvaluationProfileStatus | null;
  };

  if (mode === 'create' || mode === 'duplicate') {
    expectedBaseline = {
      exists: false,
      version: 0,
      updatedAtUtc: null,
      status: null,
    };
  } else if (previousProfile) {
    if (mode === 'edit_draft' && previousProfile.status === 'active') {
      throw new Error(
        'Cannot edit an active profile in place. Use "Replace Configuration (New Version)" so historical versions and reports stay intact.'
      );
    }
    expectedBaseline = {
      exists: true,
      version: previousProfile.version ?? 1,
      updatedAtUtc: previousProfile.updatedAtUtc ?? null,
      status: previousProfile.status ?? null,
    };
  } else {
    const preSnap = await ops.getDoc(profileRef);
    if (!preSnap.exists()) {
      throw new Error(`Evaluation profile "${profile.id}" does not exist in Firestore.`);
    }
    const preData = preSnap.data() as PropEvaluationProfile;
    if (mode === 'edit_draft' && preData.status === 'active' && !idempotencyKey) {
      throw new Error(
        'Cannot edit an active profile in place. Use "Replace Configuration (New Version)" so historical versions and reports stay intact.'
      );
    }
    expectedBaseline = {
      exists: true,
      version: preData.version ?? 1,
      updatedAtUtc: preData.updatedAtUtc ?? null,
      status: preData.status ?? null,
    };
  }

  const expectedPreviousVersion = expectedBaseline.exists ? expectedBaseline.version : null;
  const targetVersion =
    mode === 'replace_version'
      ? expectedBaseline.version + 1
      : mode === 'create' || mode === 'duplicate'
        ? 1
        : expectedBaseline.version;

  const operationFingerprint = computeProfilePublishFingerprint({
    adminUid,
    profile,
    mode,
    nextStatus,
    changeSummary,
    adminNotes,
    requestId,
    expectedPreviousVersion,
    targetVersion,
  });

  // Pre-query currently published versions to supply candidate DocumentReferences to the transaction
  // (Firestore client transactions only support tx.get(DocumentReference), never queries).
  const candidatePriorPublishedIds: string[] = [];
  if (mode === 'replace_version' || nextStatus === 'active') {
    const priorSnap = await ops.getDocs(
      ops.query(
        ops.collection(targetDb, 'evaluation_profiles', profile.id, 'versions'),
        ops.where('publicationStatus', '==', 'published')
      )
    );
    for (const d of priorSnap.docs) {
      if (!candidatePriorPublishedIds.includes(d.id)) {
        candidatePriorPublishedIds.push(d.id);
      }
    }
  }

  const logId = idempotencyKey
    ? resolveAuditLogIdForIdempotencyKey(idempotencyKey)
    : `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const auditRef = ops.doc(targetDb, 'evaluation_profile_audit_logs', logId);
  const noteId = `profile_${profile.id}`;
  const noteRef = ops.doc(targetDb, 'evaluation_profile_admin_notes', noteId);
  const reqRef = requestId ? ops.doc(targetDb, 'evaluation_profile_requests', requestId) : null;

  let attempt = 0;

  try {
    const txOutcome = await runWithRetry(() =>
      ops.runTransaction(targetDb, async (tx) => {
        attempt += 1;
        const provisionalVersion = targetVersion;
        const provisionalPhaseInfo: CloudProfilePublishPhaseInfo = {
          profileId: profile.id,
          versionId: `${profile.id}_v${provisionalVersion}`,
          mode,
          attempt,
        };

        await beforePhase?.('precheck_reads', provisionalPhaseInfo);

        // ------------------------------------------------------------------
        // PHASE A: ALL TRANSACTION READS BEFORE ANY WRITES
        // ------------------------------------------------------------------
        const parentSnap = await tx.get(profileRef);
        const existingAuditSnap = idempotencyKey ? await tx.get(auditRef) : null;
        const metaSnap = await tx.get(metaRef);

        // Fail-closed idempotent retry verification: require complete, verifiable
        // audit metadata + exact match on profile, mode, adminUid, version, request, status, and fingerprint.
        if (existingAuditSnap?.exists()) {
          const committedAudit = existingAuditSnap.data() as PropEvaluationAuditLogEntry;
          if (
            typeof committedAudit.operationFingerprint !== 'string' ||
            committedAudit.operationFingerprint.trim().length === 0
          ) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" refers to an unverifiable legacy audit record without operationFingerprint. Fail-closed: use a fresh idempotency key; historical audit logs cannot be altered.`
            );
          }
          if (
            typeof committedAudit.operationMode !== 'string' ||
            committedAudit.operationMode.trim().length === 0
          ) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" refers to an unverifiable legacy audit record without operationMode metadata.`
            );
          }
          if (typeof committedAudit.adminUid !== 'string' || committedAudit.adminUid.trim().length === 0) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" refers to an unverifiable audit record without adminUid metadata.`
            );
          }
          if (typeof committedAudit.newVersion !== 'number' || !Number.isFinite(committedAudit.newVersion)) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" refers to an unverifiable audit record without newVersion metadata.`
            );
          }
          if (committedAudit.profileId !== profile.id) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" is already bound to profile "${committedAudit.profileId}", not "${profile.id}".`
            );
          }
          if (committedAudit.operationMode !== mode) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" cannot be reused across different modes (committed "${committedAudit.operationMode}" vs requested "${mode}").`
            );
          }
          if (committedAudit.adminUid !== adminUid) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" is bound to administrator "${committedAudit.adminUid}", not "${adminUid}".`
            );
          }

          const canRetryReplaceWithoutPrevious =
            !previousProfile &&
            mode === 'replace_version' &&
            typeof committedAudit.previousVersion === 'number' &&
            committedAudit.newVersion === expectedBaseline.version &&
            (profile.version === undefined || profile.version === committedAudit.previousVersion);
          const effectivePrevVersion = canRetryReplaceWithoutPrevious
            ? committedAudit.previousVersion!
            : expectedPreviousVersion;
          const effectiveTargetVersion = canRetryReplaceWithoutPrevious
            ? committedAudit.newVersion
            : targetVersion;

          if (
            committedAudit.newVersion !== effectiveTargetVersion ||
            (committedAudit.previousVersion ?? null) !== effectivePrevVersion
          ) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" version collision (committed v${String(committedAudit.previousVersion ?? 'null')}->v${committedAudit.newVersion} vs requested v${String(effectivePrevVersion)}->v${effectiveTargetVersion}).`
            );
          }
          if ((committedAudit.requestId ?? null) !== (requestId ?? null)) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" request linkage mismatch (committed "${committedAudit.requestId ?? 'none'}" vs requested "${requestId ?? 'none'}").`
            );
          }
          if (committedAudit.publicationStatus !== nextStatus) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" matches publication status "${committedAudit.publicationStatus}", not "${nextStatus}".`
            );
          }
          if (!parentSnap.exists()) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" matches an audit log, but parent profile "${profile.id}" is missing.`
            );
          }
          const committedProfile = parentSnap.data() as PropEvaluationProfile;
          const committedVerId = `${profile.id}_v${committedAudit.newVersion}`;
          if (
            committedProfile.version !== committedAudit.newVersion ||
            committedProfile.versionId !== committedVerId
          ) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" was bound to "${committedVerId}", but profile "${profile.id}" is currently at "${committedProfile.versionId ?? `v${committedProfile.version ?? 'unknown'}`}".`
            );
          }
          if (committedProfile.status !== committedAudit.publicationStatus) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" matched audit status "${committedAudit.publicationStatus}", but profile "${profile.id}" is currently "${committedProfile.status}".`
            );
          }

          const committedVerRef = ops.doc(
            targetDb,
            'evaluation_profiles',
            profile.id,
            'versions',
            committedVerId
          );
          const committedVerSnap = await tx.get(committedVerRef);
          if (!committedVerSnap.exists()) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" matched audit log, but committed version "${committedVerId}" is missing.`
            );
          }
          const committedVer = committedVerSnap.data() as PropEvaluationProfileVersion;
          const expectedCommittedVerPub: PropEvaluationProfileVersion['publicationStatus'] =
            committedAudit.publicationStatus === 'active'
              ? 'published'
              : committedAudit.publicationStatus === 'archived'
                ? 'archived'
                : 'draft';
          if (committedVer.publicationStatus !== expectedCommittedVerPub) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" version "${committedVerId}" is "${committedVer.publicationStatus}", expected "${expectedCommittedVerPub}".`
            );
          }

          const primaryReplayFingerprint = computeProfilePublishFingerprint({
            adminUid,
            profile,
            mode,
            nextStatus,
            changeSummary,
            adminNotes,
            requestId,
            expectedPreviousVersion: effectivePrevVersion,
            targetVersion: effectiveTargetVersion,
          });
          let fingerprintMatched =
            committedAudit.operationFingerprint === primaryReplayFingerprint;
          if (!fingerprintMatched) {
            const committedTimestampIso = normalizeIsoUtcOrNull(committedAudit.timestampUtc);
            const callerEffectiveIso = normalizeIsoUtcOrNull(profile.effectiveDateUtc);
            const committedEffectiveIso = normalizeIsoUtcOrNull(committedProfile.effectiveDateUtc);
            if (
              committedTimestampIso !== null &&
              callerEffectiveIso !== null &&
              callerEffectiveIso === committedTimestampIso &&
              committedEffectiveIso === committedTimestampIso
            ) {
              const unsetEffectiveFingerprint = computeProfilePublishFingerprint({
                adminUid,
                profile: { ...profile, effectiveDateUtc: null },
                mode,
                nextStatus,
                changeSummary,
                adminNotes,
                requestId,
                expectedPreviousVersion: effectivePrevVersion,
                targetVersion: effectiveTargetVersion,
              });
              fingerprintMatched =
                committedAudit.operationFingerprint === unsetEffectiveFingerprint;
            }
          }
          if (!fingerprintMatched) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" was reused with altered publication payload or parameters.`
            );
          }

          const coreFromReplay = canonicalJsonStringify(
            normalizeComparableCoreProfile(profile, committedAudit.newVersion)
          );
          const coreFromParent = canonicalJsonStringify(
            normalizeComparableCoreProfile(committedProfile, committedAudit.newVersion)
          );
          const coreFromSnapshot = canonicalJsonStringify(
            normalizeComparableCoreProfile(committedVer.snapshot, committedAudit.newVersion)
          );
          if (coreFromParent !== coreFromReplay || coreFromSnapshot !== coreFromReplay) {
            throw new ProfilePublicationConflictError(
              `Idempotency key "${logId}" failed replay verification because stored profile or version snapshot state has diverged.`
            );
          }

          return {
            profile: committedProfile,
            versionRecord: committedVer,
            auditLog: committedAudit,
            overflowPriorIds: [] as string[],
            idempotentHit: true,
          };
        }

        const existingParent = parentSnap.exists()
          ? (parentSnap.data() as PropEvaluationProfile)
          : null;

        if (!expectedBaseline.exists) {
          if (existingParent) {
            throw new ProfilePublicationConflictError(
              `Evaluation profile ID "${profile.id}" already exists in Firestore (concurrently created at v${existingParent.version ?? 1}).`
            );
          }
        } else {
          if (!existingParent) {
            throw new ProfilePublicationConflictError(
              `Evaluation profile "${profile.id}" was removed concurrently before this update.`
            );
          }
          if (mode === 'edit_draft' && existingParent.status === 'active') {
            throw new Error(
              'Cannot edit an active profile in place. Use "Replace Configuration (New Version)" so historical versions and reports stay intact.'
            );
          }
          const actualVersion = existingParent.version ?? 1;
          const actualUpdatedAt = existingParent.updatedAtUtc ?? null;
          const actualStatus = existingParent.status ?? null;
          if (
            actualVersion !== expectedBaseline.version ||
            (expectedBaseline.updatedAtUtc &&
              actualUpdatedAt &&
              actualUpdatedAt !== expectedBaseline.updatedAtUtc) ||
            (expectedBaseline.status && actualStatus && actualStatus !== expectedBaseline.status)
          ) {
            throw new ProfilePublicationConflictError(
              `Concurrent administrator modification detected on "${profile.id}" (expected v${expectedBaseline.version} @ ${expectedBaseline.updatedAtUtc ?? 'unknown'}, found v${actualVersion} @ ${actualUpdatedAt ?? 'unknown'}). Reload and review before publishing.`
            );
          }
        }

        let nextVersion = existingParent ? existingParent.version ?? 1 : 1;
        const prevVersion: number | null = existingParent ? existingParent.version ?? 1 : null;
        let action: PropEvaluationAuditAction = 'profile_created';

        if (mode === 'replace_version') {
          nextVersion = (existingParent?.version ?? 0) + 1;
          action = 'profile_version_replaced';
        } else if (mode === 'duplicate') {
          nextVersion = 1;
          action = 'profile_duplicated';
        } else if (mode === 'edit_draft') {
          action = 'profile_updated_draft';
        }

        const versionId = `${profile.id}_v${nextVersion}`;
        const phaseInfo: CloudProfilePublishPhaseInfo = {
          profileId: profile.id,
          versionId,
          mode,
          attempt,
        };

        const publicationStatus: PropEvaluationProfileVersion['publicationStatus'] =
          nextStatus === 'active'
            ? 'published'
            : nextStatus === 'archived'
              ? 'archived'
              : 'draft';

        const versionRef = ops.doc(
          targetDb,
          'evaluation_profiles',
          profile.id,
          'versions',
          versionId
        );
        const targetVerSnap = await tx.get(versionRef);

        // Build deduplicated list of prior published versions to supersede (prioritizing active parent's versionId)
        const orderedPriorIds: string[] = [];
        if (
          (mode === 'replace_version' || nextStatus === 'active') &&
          existingParent?.versionId &&
          existingParent.versionId !== versionId
        ) {
          orderedPriorIds.push(existingParent.versionId);
        }
        if (mode === 'replace_version' || nextStatus === 'active') {
          for (const cid of candidatePriorPublishedIds) {
            if (cid !== versionId && !orderedPriorIds.includes(cid)) {
              orderedPriorIds.push(cid);
            }
          }
          if (Array.isArray(existingParent?.pendingSupersessionVersionIds)) {
            for (const pid of existingParent.pendingSupersessionVersionIds) {
              if (pid !== versionId && !orderedPriorIds.includes(pid)) {
                orderedPriorIds.push(pid);
              }
            }
          }
        }

        // Reserve transaction headroom for parent (1) + version (1) + meta (1) + note (<=1) + audit (1) + request (<=1)
        const txPriorIds = orderedPriorIds.slice(0, MAX_TX_PRIOR_SUPERSESSIONS);
        const overflowPriorIds = orderedPriorIds.slice(MAX_TX_PRIOR_SUPERSESSIONS);

        const priorVerSnaps = [];
        for (const pVerId of txPriorIds) {
          const pRef = ops.doc(targetDb, 'evaluation_profiles', profile.id, 'versions', pVerId);
          priorVerSnaps.push(await tx.get(pRef));
        }

        const noteSnap = typeof adminNotes === 'string' ? await tx.get(noteRef) : null;
        const reqSnap = reqRef ? await tx.get(reqRef) : null;
        if (reqRef) {
          if (!reqSnap || !reqSnap.exists()) {
            throw new Error(
              `Approved evaluation profile request "${requestId}" was not found and cannot be linked.`
            );
          }
          const reqData = reqSnap.data() as PropEvaluationProfileRequest;
          if (reqData.status !== 'approved') {
            throw new Error(
              `Evaluation profile request "${requestId}" has status "${reqData.status}" and must be approved before linking or publishing.`
            );
          }
        }

        // Enforce strict historical immutability before staging writes
        if (mode === 'replace_version' && targetVerSnap.exists()) {
          throw new ProfilePublicationConflictError(
            `Target version snapshot "${versionId}" already exists; historical snapshots are strictly immutable.`
          );
        }
        if (
          mode === 'edit_draft' &&
          targetVerSnap.exists() &&
          (targetVerSnap.data() as PropEvaluationProfileVersion).publicationStatus !== 'draft'
        ) {
          throw new ProfilePublicationConflictError(
            `Version "${versionId}" is not a draft and cannot be modified in place. Use "Replace Configuration (New Version)" instead.`
          );
        }

        const baseSavedProfile = stripProfileForPublicFirestore({
          ...profile,
          status: nextStatus,
          version: nextVersion,
          versionId,
          createdAtUtc: existingParent?.createdAtUtc ?? now,
          updatedAtUtc: now,
          publishedAtUtc: nextStatus === 'active' ? now : existingParent?.publishedAtUtc ?? null,
          effectiveDateUtc:
            normalizeIsoUtcOrNull(profile.effectiveDateUtc) ??
            (nextStatus === 'active' ? now : null),
          createdByAdminId: existingParent?.createdByAdminId ?? adminUid,
          updatedByAdminId: adminUid,
          sourceRequestId: resolvedRequestId ?? existingParent?.sourceRequestId ?? null,
          pendingSupersessionVersionIds: undefined,
          usageCount: existingParent?.usageCount ?? 0,
          sourceTag: 'admin',
        });

        const parentWritePayload: PropEvaluationProfile =
          overflowPriorIds.length > 0
            ? {
                ...baseSavedProfile,
                pendingSupersessionVersionIds: overflowPriorIds.slice(0, 500),
              }
            : Array.isArray(existingParent?.pendingSupersessionVersionIds) &&
                existingParent.pendingSupersessionVersionIds.length > 0
              ? {
                  ...baseSavedProfile,
                  pendingSupersessionVersionIds: [],
                }
              : baseSavedProfile;

        const versionRecord: PropEvaluationProfileVersion = stripUndefinedForFirestore({
          versionId,
          profileId: baseSavedProfile.id,
          version: nextVersion,
          publicationStatus,
          publishedAtUtc: nextStatus === 'active' ? now : null,
          createdAtUtc:
            targetVerSnap.exists()
              ? (targetVerSnap.data() as PropEvaluationProfileVersion).createdAtUtc ?? now
              : now,
          publishedByAdminId: adminUid,
          changeSummary: (changeSummary || action).slice(0, 400),
          snapshot: baseSavedProfile,
        });

        const changedParameters = diffProfileChangedParameters(
          existingParent,
          baseSavedProfile
        ).slice(0, 80);
        const auditLog: PropEvaluationAuditLogEntry = stripUndefinedForFirestore({
          id: logId,
          adminUid,
          action,
          profileId: baseSavedProfile.id,
          profileName: baseSavedProfile.name,
          previousVersion: mode === 'create' || mode === 'duplicate' ? null : prevVersion,
          newVersion: nextVersion,
          changedParameters,
          timestampUtc: now,
          publicationStatus: nextStatus,
          operationFingerprint,
          operationMode: mode,
          ...(requestId ? { requestId } : {}),
          ...(changeSummary ? { note: changeSummary.slice(0, 400) } : {}),
        });

        // ------------------------------------------------------------------
        // PHASE B: ATOMIC TRANSACTION WRITES (ALL OR NOTHING)
        // ------------------------------------------------------------------
        await beforePhase?.('before_transaction_commit', phaseInfo);

        await beforePhase?.('stage_parent_profile', phaseInfo);
        if (!parentSnap.exists()) {
          tx.set(profileRef, {
            ...parentWritePayload,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else {
          tx.update(profileRef, {
            ...parentWritePayload,
            createdAt: parentSnap.data().createdAt ?? ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }

        await beforePhase?.('supersede_prior_versions', phaseInfo);
        for (const priorSnap of priorVerSnaps) {
          if (!priorSnap.exists()) continue;
          const vData = priorSnap.data() as PropEvaluationProfileVersion;
          if (vData.publicationStatus === 'published' && priorSnap.id !== versionId) {
            tx.update(priorSnap.ref, {
              publicationStatus: 'superseded',
              updatedAt: ops.serverTimestamp(),
            });
          }
        }

        await beforePhase?.('write_version_record', phaseInfo);
        if (!targetVerSnap.exists()) {
          tx.set(versionRef, {
            ...versionRecord,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else {
          tx.update(versionRef, {
            ...versionRecord,
            createdAt: targetVerSnap.data().createdAt ?? ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }

        if (!metaSnap.exists()) {
          tx.set(metaRef, {
            initialized: true,
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else {
          tx.update(metaRef, {
            initialized: true,
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
            createdAt: metaSnap.data().createdAt ?? ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }

        if (typeof adminNotes === 'string') {
          await beforePhase?.('write_admin_notes', phaseInfo);
          const noteBody: PropEvaluationAdminNoteRecord = {
            id: noteId,
            targetType: 'profile',
            targetId: baseSavedProfile.id,
            adminNotes: adminNotes.slice(0, 4000),
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
          };
          if (!noteSnap || !noteSnap.exists()) {
            tx.set(noteRef, {
              ...noteBody,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          } else {
            tx.update(noteRef, {
              ...noteBody,
              createdAt: noteSnap.data().createdAt ?? ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          }
        }

        await beforePhase?.('write_audit_log', phaseInfo);
        tx.set(auditRef, {
          ...auditLog,
          createdAt: ops.serverTimestamp(),
        });

        if (reqRef && reqSnap?.exists() && nextStatus === 'active') {
          await beforePhase?.('link_approved_request', phaseInfo);
          tx.update(reqRef, {
            linkedProfileId: baseSavedProfile.id,
            linkedVersionId: baseSavedProfile.versionId ?? null,
            completedAtUtc: now,
            updatedAtUtc: now,
            updatedAt: ops.serverTimestamp(),
          });
        }

        return {
          profile: parentWritePayload,
          versionRecord,
          auditLog,
          overflowPriorIds,
          idempotentHit: false,
        };
      })
    );

    // Bounded recoverable fallback for >475 legacy simultaneously-published prior versions:
    // ONLY executed strictly AFTER the new active version transaction succeeded.
    if (txOutcome.overflowPriorIds.length > 0) {
      const overflowInfo: CloudProfilePublishPhaseInfo = {
        profileId: txOutcome.profile.id,
        versionId: txOutcome.versionRecord.versionId,
        mode,
        attempt,
      };
      for (let i = 0; i < txOutcome.overflowPriorIds.length; i += OVERFLOW_SUPERSESSION_BATCH_SIZE) {
        await beforePhase?.('overflow_supersede_batch', overflowInfo);
        await supersedePublishedVersionSliceTx({
          targetDb,
          ops,
          profileId: txOutcome.profile.id,
          versionIds: txOutcome.overflowPriorIds.slice(i, i + OVERFLOW_SUPERSESSION_BATCH_SIZE),
          fallbackActiveVersionId: txOutcome.versionRecord.versionId,
        });
      }
      // Clear pendingSupersessionVersionIds based on live verified remaining pending state
      const recoveryRes = await recoverPendingEvaluationProfileSupersessions({
        adminUid,
        profileId: txOutcome.profile.id,
        firestoreDb: targetDb,
        firestoreOps: ops,
      });
      txOutcome.profile = {
        ...txOutcome.profile,
        pendingSupersessionVersionIds: recoveryRes.remainingPendingIds,
      };
    }

    return {
      profile: txOutcome.profile,
      versionRecord: txOutcome.versionRecord,
      auditLog: txOutcome.auditLog,
    };
  } catch (err) {
    if (err instanceof ProfilePublicationConflictError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `evaluation_profiles/${profile.id}`);
  }
}

export async function transitionCloudProfileStatus(
  params: {
    adminUid: string;
    profile: PropEvaluationProfile;
    nextStatus: PropEvaluationProfileStatus;
    requestId?: string | null;
  } & EvaluationCloudDeps
): Promise<PropEvaluationProfile> {
  const { adminUid, profile, nextStatus, requestId, firestoreDb, firestoreOps } = params;
  if (!FIRESTORE_DOC_ID_RE.test(adminUid)) {
    throw new Error(`Invalid administrator UID "${adminUid}".`);
  }
  if (!FIRESTORE_DOC_ID_RE.test(profile.id)) {
    throw new Error(`Invalid profile ID "${profile.id}".`);
  }
  if (requestId && !FIRESTORE_DOC_ID_RE.test(requestId)) {
    throw new Error(`Invalid request ID "${requestId}".`);
  }
  if (nextStatus === 'active') {
    const check = validatePropEvaluationProfile(profile);
    if (!check.valid) {
      throw new Error(`Cannot activate invalid profile: ${check.errors.join(' ')}`);
    }
  }

  const targetDb = firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(firestoreOps || {}) };
  const profileRef = ops.doc(targetDb, 'evaluation_profiles', profile.id);
  const metaRef = ops.doc(targetDb, 'evaluation_catalog_meta', 'default');
  const now = new Date().toISOString();
  const logId = `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const auditRef = ops.doc(targetDb, 'evaluation_profile_audit_logs', logId);
  const expectedVersion = profile.version ?? 1;
  const expectedUpdatedAtUtc = profile.updatedAtUtc ?? null;

  try {
    return await runWithRetry(() =>
      ops.runTransaction(targetDb, async (tx) => {
        const snap = await tx.get(profileRef);
        const existing = snap.exists() ? (snap.data() as PropEvaluationProfile) : null;
        const metaSnap = await tx.get(metaRef);
        if (existing) {
          if (
            (existing.version ?? 1) !== expectedVersion ||
            (expectedUpdatedAtUtc && existing.updatedAtUtc && existing.updatedAtUtc !== expectedUpdatedAtUtc)
          ) {
            throw new ProfilePublicationConflictError(
              `Concurrent profile update detected on "${profile.id}" while changing status.`
            );
          }
        }

        const currentStatus = existing?.status ?? profile.status;
        if (currentStatus === 'archived' && nextStatus !== 'archived') {
          throw new Error(
            `Cannot directly reactivate or change status of archived profile "${profile.id}". Use "Replace Configuration (New Version)" instead.`
          );
        }

        const base = existing ?? profile;
        const verId = base.versionId || `${base.id}_v${base.version ?? 1}`;
        const verRef = ops.doc(targetDb, 'evaluation_profiles', base.id, 'versions', verId);
        const verSnap = await tx.get(verRef);

        const resolvedReqId =
          nextStatus === 'active' ? (requestId ?? base.sourceRequestId ?? null) : null;
        const reqRef = resolvedReqId
          ? ops.doc(targetDb, 'evaluation_profile_requests', resolvedReqId)
          : null;
        const reqSnap = reqRef ? await tx.get(reqRef) : null;
        if (reqRef) {
          if (!reqSnap || !reqSnap.exists()) {
            throw new Error(
              `Approved evaluation profile request "${resolvedReqId}" was not found and cannot be completed.`
            );
          }
          const reqData = reqSnap.data() as PropEvaluationProfileRequest;
          if (reqData.status !== 'approved') {
            throw new Error(
              `Evaluation profile request "${resolvedReqId}" has status "${reqData.status}" and must be approved before activation linking.`
            );
          }
        }

        // When updating an existing profile doc, preserve its exact stored keys so Case 3 rules stay strict
        const updated: PropEvaluationProfile = existing
          ? {
              ...existing,
              status: nextStatus,
              updatedAtUtc: now,
              updatedByAdminId: adminUid,
              publishedAtUtc: nextStatus === 'active' ? now : existing.publishedAtUtc ?? null,
              effectiveDateUtc: existing.effectiveDateUtc ?? (nextStatus === 'active' ? now : null),
              sourceTag: existing.sourceTag || 'admin',
            }
          : stripProfileForPublicFirestore({
              ...base,
              status: nextStatus,
              version: base.version ?? 1,
              versionId: verId,
              updatedAtUtc: now,
              createdByAdminId: base.createdByAdminId || adminUid,
              updatedByAdminId: adminUid,
              publishedAtUtc: nextStatus === 'active' ? now : base.publishedAtUtc ?? null,
              effectiveDateUtc: base.effectiveDateUtc ?? (nextStatus === 'active' ? now : null),
              sourceTag: 'admin',
            });

        const existingVerPub = verSnap.exists()
          ? (verSnap.data() as PropEvaluationProfileVersion).publicationStatus
          : null;

        if (!snap.exists()) {
          tx.set(profileRef, {
            ...updated,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else {
          tx.update(profileRef, {
            ...updated,
            createdAt: snap.data().createdAt ?? ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }

        if (!verSnap.exists()) {
          const initialPub: PropEvaluationProfileVersion['publicationStatus'] =
            nextStatus === 'active'
              ? 'published'
              : nextStatus === 'archived'
                ? 'archived'
                : 'draft';
          const snapshotBody = stripProfileForPublicFirestore(updated);
          tx.set(verRef, {
            versionId: verId,
            profileId: updated.id,
            version: updated.version ?? 1,
            publicationStatus: initialPub,
            publishedAtUtc: nextStatus === 'active' ? now : null,
            createdAtUtc: updated.createdAtUtc ?? now,
            publishedByAdminId: adminUid,
            changeSummary: `Status transition -> ${nextStatus}`,
            snapshot: snapshotBody,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else if (existingVerPub === 'draft') {
          const nextPubStatus: PropEvaluationProfileVersion['publicationStatus'] =
            nextStatus === 'active'
              ? 'published'
              : nextStatus === 'archived'
                ? 'archived'
                : 'draft';
          tx.update(verRef, {
            publicationStatus: nextPubStatus,
            publishedAtUtc: nextStatus === 'active' ? now : verSnap.data().publishedAtUtc ?? null,
            snapshot: stripProfileForPublicFirestore(updated),
            updatedAt: ops.serverTimestamp(),
          });
        } else if (nextStatus === 'archived' && existingVerPub !== 'archived') {
          // Preserve immutable snapshot/publishedByAdminId; only transition publicationStatus -> archived
          tx.update(verRef, {
            publicationStatus: 'archived',
            updatedAt: ops.serverTimestamp(),
          });
        }

        if (!metaSnap.exists()) {
          tx.set(metaRef, {
            initialized: true,
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        } else {
          tx.update(metaRef, {
            initialized: true,
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
            createdAt: metaSnap.data().createdAt ?? ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }

        if (reqRef && reqSnap?.exists() && nextStatus === 'active') {
          const reqData = reqSnap.data() as PropEvaluationProfileRequest;
          tx.update(reqRef, {
            linkedProfileId: updated.id,
            linkedVersionId: verId,
            completedAtUtc: reqData.completedAtUtc ?? now,
            updatedAtUtc: now,
            updatedAt: ops.serverTimestamp(),
          });
        }

        const action: PropEvaluationAuditAction =
          nextStatus === 'active'
            ? 'profile_activated'
            : nextStatus === 'inactive'
              ? 'profile_deactivated'
              : nextStatus === 'archived'
                ? 'profile_archived'
                : 'profile_updated_draft';

        const auditLog: PropEvaluationAuditLogEntry = stripUndefinedForFirestore({
          id: logId,
          adminUid,
          action,
          profileId: updated.id,
          profileName: updated.name,
          previousVersion: base.version ?? 1,
          newVersion: updated.version ?? 1,
          changedParameters: ['status'],
          timestampUtc: now,
          publicationStatus: nextStatus,
          ...(resolvedReqId ? { requestId: resolvedReqId } : {}),
        });
        tx.set(auditRef, {
          ...auditLog,
          createdAt: ops.serverTimestamp(),
        });

        return updated;
      })
    );
  } catch (err) {
    if (err instanceof ProfilePublicationConflictError) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `evaluation_profiles/${profile.id}`);
  }
}

export async function submitCloudProfileRequest(
  params: {
    uid: string;
    displayName: string;
    email: string;
    requestedName: string;
    reason: string;
    websiteReference?: string;
    additionalInfo?: string;
  } & EvaluationCloudDeps
): Promise<PropEvaluationProfileRequest> {
  const check = validateProfileRequestInput({
    requestedName: params.requestedName,
    reason: params.reason,
    websiteReference: params.websiteReference,
    additionalInfo: params.additionalInfo,
  });
  if (!check.valid) {
    throw new Error(check.errors.join(' '));
  }

  const targetDb = params.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(params.firestoreOps || {}) };
  const now = new Date().toISOString();
  const id = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const authEmail = params.email || auth.currentUser?.email || 'user@mevo.local';
  const payload: PropEvaluationProfileRequest = {
    id,
    ownerId: params.uid,
    requesterDisplayName: (params.displayName || authEmail.split('@')[0] || 'Trader').slice(0, 140),
    requesterEmail: authEmail.slice(0, 254),
    requestedName: params.requestedName.trim().slice(0, 140),
    reason: params.reason.trim().slice(0, 1000),
    websiteReference: check.sanitizedWebsite,
    additionalInfo: (params.additionalInfo || '').trim().slice(0, 2000),
    submittedAtUtc: now,
    updatedAtUtc: now,
    status: 'submitted',
    statusMessageToUser: '',
    linkedProfileId: null,
    linkedVersionId: null,
    completedAtUtc: null,
  };

  try {
    await ops.setDoc(ops.doc(targetDb, 'evaluation_profile_requests', id), {
      ...payload,
      createdAt: ops.serverTimestamp(),
      updatedAt: ops.serverTimestamp(),
    });
    return sanitizeRequestForOrdinaryUser(payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `evaluation_profile_requests/${id}`);
  }
}

export async function listCloudProfileRequests(params: {
  uid: string;
  isAdminAccess: boolean;
} & EvaluationCloudDeps): Promise<PropEvaluationProfileRequest[]> {
  const targetDb = params.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(params.firestoreOps || {}) };
  const path = 'evaluation_profile_requests';
  try {
    const q = params.isAdminAccess
      ? ops.query(ops.collection(targetDb, path))
      : ops.query(ops.collection(targetDb, path), ops.where('ownerId', '==', params.uid));
    const snap = await ops.getDocs(q);
    return snap.docs
      .map((d) => sanitizeRequestForOrdinaryUser(d.data() as PropEvaluationProfileRequest))
      .sort((a, b) => b.submittedAtUtc.localeCompare(a.submittedAtUtc));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function updateCloudProfileRequestStatus(
  params: {
    adminUid: string;
    requestId: string;
    nextStatus: PropEvaluationRequestStatus;
    statusMessageToUser?: string;
    adminNotes?: string;
    linkedProfileId?: string | null;
    linkedVersionId?: string | null;
    markCompleted?: boolean;
  } & EvaluationCloudDeps
): Promise<PropEvaluationProfileRequest> {
  const {
    adminUid,
    requestId,
    nextStatus,
    statusMessageToUser,
    adminNotes,
    linkedProfileId,
    linkedVersionId,
    markCompleted,
    firestoreDb,
    firestoreOps,
  } = params;

  const targetDb = firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(firestoreOps || {}) };
  const reqRef = ops.doc(targetDb, 'evaluation_profile_requests', requestId);
  const noteId = `request_${requestId}`;
  const noteRef = ops.doc(targetDb, 'evaluation_profile_admin_notes', noteId);
  const logId = `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const auditRef = ops.doc(targetDb, 'evaluation_profile_audit_logs', logId);

  try {
    return await runWithRetry(() =>
      ops.runTransaction(targetDb, async (tx) => {
        const reqSnap = await tx.get(reqRef);
        if (!reqSnap.exists()) {
          throw new Error(`Evaluation profile request "${requestId}" not found.`);
        }
        const existing = reqSnap.data() as PropEvaluationProfileRequest;

        if (!isValidClientRequestTransition(existing.status, nextStatus, existing.completedAtUtc)) {
          throw new Error(
            `Invalid request status transition from "${existing.status}"${existing.completedAtUtc ? ' (already completed)' : ''} to "${nextStatus}".`
          );
        }

        const effectiveLinkedProfileId =
          linkedProfileId !== undefined ? linkedProfileId : existing.linkedProfileId ?? null;
        const effectiveLinkedVersionId =
          linkedVersionId !== undefined ? linkedVersionId : existing.linkedVersionId ?? null;

        if (effectiveLinkedVersionId && !effectiveLinkedProfileId) {
          throw new Error(
            `Request "${requestId}" cannot set linkedVersionId "${effectiveLinkedVersionId}" without linkedProfileId.`
          );
        }

        if ((effectiveLinkedProfileId || effectiveLinkedVersionId) && nextStatus !== 'approved') {
          throw new Error(
            `Requests can only link an evaluation profile/version when status is "approved" (received "${nextStatus}").`
          );
        }

        if (markCompleted || existing.completedAtUtc) {
          if (nextStatus !== 'approved') {
            throw new Error(
              `Request "${requestId}" cannot be marked completed unless status is "approved".`
            );
          }
          if (!effectiveLinkedProfileId || !effectiveLinkedVersionId) {
            throw new Error(
              `Request "${requestId}" cannot be marked completed without linkedProfileId and linkedVersionId pointing to a saved profile version.`
            );
          }
        }

        const noteSnap = typeof adminNotes === 'string' ? await tx.get(noteRef) : null;
        const linkedProfileRef = effectiveLinkedProfileId
          ? ops.doc(targetDb, 'evaluation_profiles', effectiveLinkedProfileId)
          : null;
        const linkedProfileSnap = linkedProfileRef ? await tx.get(linkedProfileRef) : null;
        if (effectiveLinkedProfileId && (!linkedProfileSnap || !linkedProfileSnap.exists())) {
          throw new Error(
            `Cannot link request "${requestId}" to missing evaluation profile "${effectiveLinkedProfileId}".`
          );
        }
        const linkedVersionRef =
          effectiveLinkedProfileId && effectiveLinkedVersionId
            ? ops.doc(
                targetDb,
                'evaluation_profiles',
                effectiveLinkedProfileId,
                'versions',
                effectiveLinkedVersionId
              )
            : null;
        const linkedVersionSnap = linkedVersionRef ? await tx.get(linkedVersionRef) : null;
        if (
          effectiveLinkedProfileId &&
          effectiveLinkedVersionId &&
          (!linkedVersionSnap || !linkedVersionSnap.exists())
        ) {
          throw new Error(
            `Cannot link request "${requestId}" to missing evaluation profile version "${effectiveLinkedVersionId}".`
          );
        }
        if ((markCompleted || existing.completedAtUtc) && linkedProfileSnap && linkedVersionSnap) {
          const lpData = linkedProfileSnap.data() as PropEvaluationProfile;
          const lvData = linkedVersionSnap.data() as PropEvaluationProfileVersion;
          if (lpData.status !== 'active') {
            throw new Error(
              `Request "${requestId}" cannot be marked completed unless linked profile "${effectiveLinkedProfileId}" is active (current: "${lpData.status}").`
            );
          }
          if (lpData.versionId !== effectiveLinkedVersionId) {
            throw new Error(
              `Request "${requestId}" linkedVersionId "${effectiveLinkedVersionId}" must match active profile version "${lpData.versionId ?? 'unknown'}".`
            );
          }
          if (lvData.publicationStatus !== 'published') {
            throw new Error(
              `Request "${requestId}" linked version "${effectiveLinkedVersionId}" must have publicationStatus "published" (current: "${lvData.publicationStatus}").`
            );
          }
        }

        const now = new Date().toISOString();
        const updated: PropEvaluationProfileRequest = stripUndefinedForFirestore({
          ...existing,
          status: nextStatus,
          statusMessageToUser:
            statusMessageToUser !== undefined
              ? statusMessageToUser.trim().slice(0, 1000)
              : existing.statusMessageToUser ?? '',
          linkedProfileId: effectiveLinkedProfileId,
          linkedVersionId: effectiveLinkedVersionId,
          completedAtUtc: markCompleted ? (existing.completedAtUtc ?? now) : existing.completedAtUtc ?? null,
          updatedAtUtc: now,
        });

        tx.update(reqRef, {
          ...updated,
          createdAt: reqSnap.data().createdAt ?? ops.serverTimestamp(),
          updatedAt: ops.serverTimestamp(),
        });

        if (typeof adminNotes === 'string') {
          const noteBody: PropEvaluationAdminNoteRecord = {
            id: noteId,
            targetType: 'request',
            targetId: requestId,
            adminNotes: adminNotes.slice(0, 4000),
            updatedAtUtc: now,
            updatedByAdminId: adminUid,
          };
          if (!noteSnap || !noteSnap.exists()) {
            tx.set(noteRef, {
              ...noteBody,
              createdAt: ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          } else {
            tx.update(noteRef, {
              ...noteBody,
              createdAt: noteSnap.data().createdAt ?? ops.serverTimestamp(),
              updatedAt: ops.serverTimestamp(),
            });
          }
        }

        const action: PropEvaluationAuditAction = markCompleted
          ? 'request_completed'
          : nextStatus === 'approved'
            ? 'request_approved'
            : nextStatus === 'rejected'
              ? 'request_rejected'
              : nextStatus === 'more_info_required'
                ? 'request_more_info'
                : 'request_reviewed';

        tx.set(auditRef, {
          id: logId,
          adminUid,
          action,
          profileId: updated.linkedProfileId || requestId,
          profileName: updated.requestedName,
          previousVersion: null,
          newVersion: null,
          changedParameters: ['request_status'],
          timestampUtc: now,
          publicationStatus: nextStatus,
          requestId,
          ...(statusMessageToUser ? { note: statusMessageToUser.slice(0, 400) } : {}),
          createdAt: ops.serverTimestamp(),
        });

        return sanitizeRequestForOrdinaryUser(updated);
      })
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `evaluation_profile_requests/${requestId}`);
  }
}

export async function listCloudEvaluationAdminNotes(): Promise<
  Record<string, PropEvaluationAdminNoteRecord>
> {
  const path = 'evaluation_profile_admin_notes';
  try {
    const snap = await getDocs(query(collection(db, path)));
    const map: Record<string, PropEvaluationAdminNoteRecord> = {};
    for (const d of snap.docs) {
      map[d.id] = d.data() as PropEvaluationAdminNoteRecord;
    }
    return map;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function listCloudEvaluationAuditLogs(): Promise<PropEvaluationAuditLogEntry[]> {
  const path = 'evaluation_profile_audit_logs';
  try {
    const snap = await getDocs(query(collection(db, path)));
    return snap.docs
      .map((d) => d.data() as PropEvaluationAuditLogEntry)
      .sort((a, b) => b.timestampUtc.localeCompare(a.timestampUtc));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

const EVAL_TIMELINE_POINTS_PER_CHUNK = 1200;

export async function saveCloudUserEvaluationReport(
  uid: string,
  report: PropEvaluationBatchReport,
  options?: EvaluationCloudDeps & {
    beforeChunkBatchCommit?: (batchIndex: number, totalBatches: number) => void | Promise<void>;
    beforeCleanupDelete?: (info: { phase: 'chunks' | 'manifest'; chunkIds: string[] }) => void | Promise<void>;
  }
): Promise<void> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const reportRef = ops.doc(targetDb, 'users', uid, 'evaluation_reports', report.id);
  const path = `users/${uid}/evaluation_reports/${report.id}`;

  try {
    const existingSnap = await ops.getDoc(reportRef);
    const totalPoints = report.results.reduce(
      (sum, r) => sum + (Array.isArray(r.timeline) ? r.timeline.length : 0),
      0
    );
    const estimatedBytes = new TextEncoder().encode(JSON.stringify(report)).length;
    const needsChunking = estimatedBytes > 650_000 || totalPoints > 2500;
    const genTag = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    interface PendingChunk {
      chunkId: string;
      profileId: string;
      chunkIndex: number;
      timelineSlice: PropEvaluationTimelinePoint[];
    }
    const pendingChunks: PendingChunk[] = [];
    const storedReport: PropEvaluationBatchReport = stripUndefinedForFirestore({
      ...report,
      results: report.results.map((res) => {
        const pts = Array.isArray(res.timeline) ? res.timeline : [];
        if (!needsChunking || pts.length === 0) {
          return res;
        }
        let idx = 0;
        const safeProf = res.profileId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
        for (let offset = 0; offset < pts.length; offset += EVAL_TIMELINE_POINTS_PER_CHUNK) {
          pendingChunks.push({
            chunkId: `${safeProf}_${genTag}_p${idx}`,
            profileId: res.profileId,
            chunkIndex: idx,
            timelineSlice: pts.slice(offset, offset + EVAL_TIMELINE_POINTS_PER_CHUNK),
          });
          idx += 1;
        }
        return {
          ...res,
          timeline: [],
        };
      }),
    });

    const activeChunkIds = pendingChunks.map((ch) => ch.chunkId);
    const docBody = {
      ownerId: uid,
      id: report.id,
      strategyId: report.strategyId,
      sourceBacktestResultId: report.sourceBacktestResultId ?? null,
      sourceConfigFingerprint: report.sourceConfigFingerprint,
      datasetFingerprint: report.datasetFingerprint,
      evaluatedAtUtc: report.evaluatedAtUtc,
      chunkCount: pendingChunks.length,
      activeChunkIds,
      reportPayload: storedReport,
    };

    const committedChunkIds: string[] = [];
    const CHUNK_WRITE_BATCH_SIZE = 10;
    const totalChunkBatches = Math.ceil(pendingChunks.length / CHUNK_WRITE_BATCH_SIZE);

    const writeChunkBatches = async () => {
      for (let i = 0; i < pendingChunks.length; i += CHUNK_WRITE_BATCH_SIZE) {
        const batchIdx = Math.floor(i / CHUNK_WRITE_BATCH_SIZE);
        await options?.beforeChunkBatchCommit?.(batchIdx, totalChunkBatches);
        const slice = pendingChunks.slice(i, i + CHUNK_WRITE_BATCH_SIZE);
        const batch = ops.writeBatch(targetDb);
        for (const ch of slice) {
          const chRef = ops.doc(
            targetDb,
            'users',
            uid,
            'evaluation_reports',
            report.id,
            'chunks',
            ch.chunkId
          );
          batch.set(chRef, {
            ownerId: uid,
            reportId: report.id,
            chunkId: ch.chunkId,
            profileId: ch.profileId,
            chunkIndex: ch.chunkIndex,
            timelineSlice: ch.timelineSlice,
            createdAt: ops.serverTimestamp(),
            updatedAt: ops.serverTimestamp(),
          });
        }
        await batch.commit();
        for (const ch of slice) {
          committedChunkIds.push(ch.chunkId);
        }
      }
    };

    const cleanupStagedChunks = async (
      chunkIdsToDelete: string[],
      deleteManifest: boolean
    ): Promise<string[]> => {
      const cleanupFailures: string[] = [];
      if (chunkIdsToDelete.length > 0) {
        for (let i = 0; i < chunkIdsToDelete.length; i += 100) {
          const sliceIds = chunkIdsToDelete.slice(i, i + 100);
          try {
            await options?.beforeCleanupDelete?.({ phase: 'chunks', chunkIds: sliceIds });
            const delBatch = ops.writeBatch(targetDb);
            for (const cid of sliceIds) {
              delBatch.delete(
                ops.doc(targetDb, 'users', uid, 'evaluation_reports', report.id, 'chunks', cid)
              );
            }
            await delBatch.commit();
          } catch (cleanupErr) {
            const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
            cleanupFailures.push(`chunks [${sliceIds.join(', ')}]: ${msg}`);
          }
        }
      }
      if (deleteManifest) {
        try {
          await options?.beforeCleanupDelete?.({ phase: 'manifest', chunkIds: [] });
          await ops.deleteDoc(reportRef);
        } catch (manifestErr) {
          const msg = manifestErr instanceof Error ? manifestErr.message : String(manifestErr);
          cleanupFailures.push(`manifest "${path}": ${msg}`);
        }
      }
      return cleanupFailures;
    };

    if (!existingSnap.exists()) {
      // Parent must exist first to satisfy chunk create rules; roll back committed chunks + parent if any batch fails
      await ops.setDoc(reportRef, {
        ...docBody,
        createdAt: ops.serverTimestamp(),
        updatedAt: ops.serverTimestamp(),
      });
      if (pendingChunks.length > 0) {
        try {
          await writeChunkBatches();
        } catch (chunkErr) {
          const origMsg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
          const cleanupFailures = await cleanupStagedChunks(committedChunkIds, true);
          if (cleanupFailures.length > 0) {
            throw new Error(
              `Failed while saving evaluation report "${report.id}" (${origMsg}). Rollback cleanup incomplete (${cleanupFailures.join('; ')}); recovery required for staged chunks/manifest.`
            );
          }
          throw chunkErr;
        }
      }
    } else {
      // Update flow: stage NEW unique chunks first without touching chunks referenced by the active manifest,
      // atomically update manifest/activeChunkIds, then delete obsolete chunks.
      const existingChunksSnap = await ops.getDocs(
        ops.query(
          ops.collection(targetDb, 'users', uid, 'evaluation_reports', report.id, 'chunks'),
          ops.where('ownerId', '==', uid)
        )
      );
      const staleChunkRefs = existingChunksSnap.docs
        .filter((d) => !activeChunkIds.includes(d.id))
        .map((d) => d.ref);

      try {
        if (pendingChunks.length > 0) {
          await writeChunkBatches();
        }
        await ops.updateDoc(reportRef, {
          sourceBacktestResultId: docBody.sourceBacktestResultId,
          sourceConfigFingerprint: docBody.sourceConfigFingerprint,
          datasetFingerprint: docBody.datasetFingerprint,
          evaluatedAtUtc: docBody.evaluatedAtUtc,
          reportPayload: docBody.reportPayload,
          chunkCount: docBody.chunkCount,
          activeChunkIds: docBody.activeChunkIds,
          updatedAt: ops.serverTimestamp(),
        });
      } catch (updateErr) {
        const origMsg = updateErr instanceof Error ? updateErr.message : String(updateErr);
        const cleanupFailures = await cleanupStagedChunks(committedChunkIds, false);
        if (cleanupFailures.length > 0) {
          throw new Error(
            `Failed while updating evaluation report "${report.id}" (${origMsg}). New staged chunk cleanup incomplete (${cleanupFailures.join('; ')}); recovery required.`
          );
        }
        throw updateErr;
      }

      for (let i = 0; i < staleChunkRefs.length; i += 100) {
        const batch = ops.writeBatch(targetDb);
        for (const staleRef of staleChunkRefs.slice(i, i + 100)) {
          batch.delete(staleRef);
        }
        await batch.commit();
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function loadCloudUserEvaluationReports(
  uid: string,
  strategyId?: string,
  options?: EvaluationCloudDeps
): Promise<PropEvaluationBatchReport[]> {
  const targetDb = options?.firestoreDb ?? db;
  const ops: FirestoreArchiveOps = { ...DEFAULT_FIRESTORE_ARCHIVE_OPS, ...(options?.firestoreOps || {}) };
  const path = `users/${uid}/evaluation_reports`;
  try {
    const q = strategyId
      ? ops.query(
          ops.collection(targetDb, path),
          ops.where('ownerId', '==', uid),
          ops.where('strategyId', '==', strategyId)
        )
      : ops.query(ops.collection(targetDb, path), ops.where('ownerId', '==', uid));
    const snap = await ops.getDocs(q);
    const reports: PropEvaluationBatchReport[] = [];

    for (const d of snap.docs) {
      const data = d.data() as {
        chunkCount?: unknown;
        activeChunkIds?: unknown;
        reportPayload?: PropEvaluationBatchReport;
      };
      if (!data.reportPayload) continue;
      let payload = data.reportPayload;
      const expectedChunkCount = data.chunkCount === undefined ? 0 : data.chunkCount;
      if (
        typeof expectedChunkCount !== 'number' ||
        !Number.isInteger(expectedChunkCount) ||
        expectedChunkCount < 0 ||
        expectedChunkCount > 5000
      ) {
        throw new Error(
          `Corrupt cloud evaluation report "${d.id}": invalid chunkCount (${String(data.chunkCount)}).`
        );
      }

      if (expectedChunkCount > 0 || (Array.isArray(data.activeChunkIds) && data.activeChunkIds.length > 0)) {
        const chunkDocs: Array<{
          profileId: string;
          chunkIndex: number;
          timelineSlice: PropEvaluationTimelinePoint[];
        }> = [];

        if (Array.isArray(data.activeChunkIds) && data.activeChunkIds.length > 0) {
          if (data.activeChunkIds.length !== expectedChunkCount) {
            throw new Error(
              `Inconsistent cloud evaluation report "${d.id}": chunkCount (${expectedChunkCount}) does not match activeChunkIds length (${data.activeChunkIds.length}).`
            );
          }
          const uniqueIds = new Set<string>();
          for (const cid of data.activeChunkIds) {
            if (typeof cid !== 'string' || !FIRESTORE_DOC_ID_RE.test(cid) || uniqueIds.has(cid)) {
              throw new Error(
                `Corrupt cloud evaluation report "${d.id}": invalid or duplicate activeChunkId "${String(cid)}".`
              );
            }
            uniqueIds.add(cid);
          }

          const validatedIds = data.activeChunkIds as string[];
          for (let i = 0; i < validatedIds.length; i += 6) {
            const sliceIds = validatedIds.slice(i, i + 6);
            const snaps = await Promise.all(
              sliceIds.map((cid) =>
                ops.getDoc(
                  ops.doc(targetDb, 'users', uid, 'evaluation_reports', d.id, 'chunks', cid)
                )
              )
            );
            for (let j = 0; j < snaps.length; j++) {
              if (!snaps[j].exists()) {
                throw new Error(
                  `Incomplete cloud evaluation report "${d.id}": missing chunk "${sliceIds[j]}".`
                );
              }
              chunkDocs.push(
                snaps[j].data() as {
                  profileId: string;
                  chunkIndex: number;
                  timelineSlice: PropEvaluationTimelinePoint[];
                }
              );
            }
          }
        } else {
          const chSnap = await ops.getDocs(
            ops.query(
              ops.collection(targetDb, 'users', uid, 'evaluation_reports', d.id, 'chunks'),
              ops.where('ownerId', '==', uid)
            )
          );
          if (chSnap.docs.length !== expectedChunkCount) {
            throw new Error(
              `Incomplete cloud evaluation report "${d.id}": expected ${expectedChunkCount} chunk(s), found ${chSnap.docs.length}.`
            );
          }
          for (const chDoc of chSnap.docs) {
            chunkDocs.push(
              chDoc.data() as {
                profileId: string;
                chunkIndex: number;
                timelineSlice: PropEvaluationTimelinePoint[];
              }
            );
          }
        }

        const knownProfileIds = new Set(payload.results.map((r) => r.profileId));
        const chunksByProfile = new Map<string, { idx: number; pts: PropEvaluationTimelinePoint[] }[]>();
        for (const ch of chunkDocs) {
          if (
            typeof ch.profileId !== 'string' ||
            !knownProfileIds.has(ch.profileId) ||
            typeof ch.chunkIndex !== 'number' ||
            !Number.isInteger(ch.chunkIndex) ||
            ch.chunkIndex < 0 ||
            !Array.isArray(ch.timelineSlice)
          ) {
            throw new Error(
              `Corrupt chunk metadata detected in cloud evaluation report "${d.id}".`
            );
          }
          const arr = chunksByProfile.get(ch.profileId) || [];
          arr.push({ idx: ch.chunkIndex, pts: ch.timelineSlice });
          chunksByProfile.set(ch.profileId, arr);
        }

        for (const [profId, slices] of chunksByProfile.entries()) {
          slices.sort((a, b) => a.idx - b.idx);
          for (let k = 0; k < slices.length; k++) {
            if (slices[k].idx !== k) {
              throw new Error(
                `Incomplete or duplicate chunk sequence in cloud evaluation report "${d.id}" for profile "${profId}" (expected index ${k}, found ${slices[k].idx}).`
              );
            }
          }
        }

        payload = {
          ...payload,
          results: payload.results.map((r) => {
            const slices = chunksByProfile.get(r.profileId);
            if (!slices || slices.length === 0) return r;
            return {
              ...r,
              timeline: slices.flatMap((s) => s.pts),
            };
          }),
        };
      }
      reports.push(payload);
    }

    return reports.sort((a, b) => b.evaluatedAtUtc.localeCompare(a.evaluatedAtUtc));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

