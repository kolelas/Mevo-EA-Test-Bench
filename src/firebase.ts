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
import { computeCloudChunksSha256 } from './engine/contentHash';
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
      user.email.toLowerCase() === ADMIN_EMAIL
  );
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

export async function ensureUserProfile(user: User): Promise<AuthUserProfile> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const role: 'admin' | 'user' = isAdminUser(user) ? 'admin' : 'user';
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
      role: role === 'admin' ? 'admin' : existing.role === 'admin' ? 'admin' : 'user',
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
