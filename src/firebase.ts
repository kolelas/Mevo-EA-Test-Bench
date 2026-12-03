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
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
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
  UserProjectConfigRecord,
} from './types/quant';
import {
  chunkTicksColumnar,
  compactBacktestForCloud,
  compactOptimisationForCloud,
  mergeArchiveChunkIndex,
  selectChunksForRange,
  stripUndefinedForFirestore,
  unpackColumnarChunk,
  validateArchiveChunkRecord,
} from './engine/tickArchive';
import { removeChunkFromIndex } from './engine/archiveManagement';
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
              ...optionalLast,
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

export async function loadUserOptimisations(
  uid: string
): Promise<Record<string, OptimisationSearchSummary>> {
  const path = `users/${uid}/optimisations`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    const out: Record<string, OptimisationSearchSummary> = {};
    for (const d of snap.docs) {
      const data = d.data() as {
        strategyId: string;
        summaryPayload: OptimisationSearchSummary;
      };
      if (data.strategyId && data.summaryPayload) {
        out[data.strategyId] = data.summaryPayload;
      }
    }
    return out;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveUserOptimisation(
  uid: string,
  strategyId: string,
  summary: OptimisationSearchSummary
): Promise<void> {
  const path = `users/${uid}/optimisations/${strategyId}`;
  const ref = doc(db, 'users', uid, 'optimisations', strategyId);
  const compact = compactOptimisationForCloud(summary);
  const evaluatedCount = Math.max(
    0,
    Number.isFinite(summary.totalExecuted) ? summary.totalExecuted : summary.runs?.length ?? 0
  );
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        strategyId,
        evaluatedCount,
        summaryPayload: compact,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        evaluatedCount,
        summaryPayload: compact,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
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

export async function saveUserCloudDataset(params: {
  uid: string;
  dataset: DatasetInfo;
  ticks: TickRecord[];
  onProgress?: (committedChunks: number, plannedChunks: number) => void;
}): Promise<SaveUserCloudDatasetResult> {
  const { uid, dataset, ticks, onProgress } = params;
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

  const fingerprint = (
    dataset.dataQualityReport?.fingerprint ||
    `${symbol}:${ticks.length}:${chunks[0].fromUtc}:${chunks[chunks.length - 1].toUtc}`
  ).slice(0, 128);
  const manifestRef = doc(db, 'users', uid, 'datasets', symbol);
  const chunksPath = `users/${uid}/datasets/${symbol}/chunks`;
  const cleanDataset = {
    ...compactDatasetInfoForCloudManifest(dataset, symbol),
    cloudChunkCount: chunks.length,
    cloudSyncedAt: new Date().toISOString(),
  };

  let existingManifest: UserDatasetCloudManifest | null = null;
  let manifestExists = false;
  const existingChunkIds = new Set<string>();

  try {
    const [manifestSnap, chunksSnap] = await Promise.all([
      getDoc(manifestRef),
      getDocs(query(collection(db, chunksPath), where('ownerId', '==', uid))).catch(() => null),
    ]);
    if (manifestSnap.exists()) {
      manifestExists = true;
      existingManifest = manifestSnap.data() as UserDatasetCloudManifest;
    }
    if (chunksSnap) {
      for (const d of chunksSnap.docs) {
        existingChunkIds.add(d.id);
      }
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

  const isResumeSameUpload = Boolean(
    existingManifest &&
      existingManifest.fingerprint === fingerprint &&
      existingManifest.uploadComplete === false &&
      existingManifest.plannedChunks === chunks.length
  );

  // If the exact same complete dataset fingerprint is already committed in Firestore, refresh metadata only
  if (
    existingManifest &&
    existingManifest.fingerprint === fingerprint &&
    existingManifest.uploadComplete === true &&
    existingManifest.chunkCount === chunks.length &&
    chunks.every((c) => existingChunkIds.has(c.chunkId))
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

  const committedIndexMap = new Map(
    (isResumeSameUpload ? existingManifest?.chunkIndex || [] : []).map((entry) => [
      entry.chunkId,
      entry,
    ])
  );

  const commitManifestCheckpoint = async (uploadComplete: boolean): Promise<UserDatasetCloudManifest> => {
    const merged = mergeArchiveChunkIndex(Array.from(committedIndexMap.values()), []);
    const payload: UserDatasetCloudManifest = stripUndefinedForFirestore({
      ownerId: uid,
      symbol,
      dataset: {
        ...cleanDataset,
        cloudChunkCount: merged.chunkCount,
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

  try {
    if (!manifestExists) {
      await commitManifestCheckpoint(false);
    }

    const chunksToWrite = isResumeSameUpload
      ? chunks.filter((c) => !existingChunkIds.has(c.chunkId))
      : chunks;

    const BATCH_SIZE = 10;
    for (let i = 0; i < chunksToWrite.length; i += BATCH_SIZE) {
      const slice = chunksToWrite.slice(i, i + BATCH_SIZE);
      await runWithRetry(async () => {
        const batch = writeBatch(db);
        for (const ch of slice) {
          const chunkRef = doc(db, 'users', uid, 'datasets', symbol, 'chunks', ch.chunkId);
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
              ...(docBody.quoteProvenance ? { quoteProvenance: docBody.quoteProvenance } : {}),
              flags: docBody.flags,
              fromUtc: docBody.fromUtc,
              toUtc: docBody.toUtc,
              count: docBody.count,
              t: docBody.t,
              b: docBody.b,
              a: docBody.a,
              v: docBody.v,
              ...(docBody.l ? { l: docBody.l } : {}),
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

      const isFinalBatch = i + BATCH_SIZE >= chunksToWrite.length;
      if (!isFinalBatch) {
        await commitManifestCheckpoint(false);
      }
      onProgress?.(committedIndexMap.size, chunks.length);
    }

    // Remove stale orphaned chunk documents if symbol was replaced with different date partitions
    const targetIdSet = new Set(chunks.map((c) => c.chunkId));
    const staleIds = Array.from(existingChunkIds).filter((id) => !targetIdSet.has(id));
    for (let i = 0; i < staleIds.length; i += 100) {
      const batch = writeBatch(db);
      for (const staleId of staleIds.slice(i, i + 100)) {
        committedIndexMap.delete(staleId);
        batch.delete(doc(db, 'users', uid, 'datasets', symbol, 'chunks', staleId));
      }
      await batch.commit();
    }

    const finalManifest = await commitManifestCheckpoint(true);
    onProgress?.(chunks.length, chunks.length);
    return {
      ok: true,
      manifest: finalManifest,
      committedChunks: finalManifest.committedChunks,
      plannedChunks: chunks.length,
    };
  } catch (err) {
    // Attempt best-effort manifest checkpoint so interrupted state is visibly recorded
    if (manifestExists) {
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

export async function loadUserCloudDatasets(uid: string): Promise<UserCloudDatasetRecord[]> {
  const path = `users/${uid}/datasets`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid));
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
}): Promise<{
  ticks: TickRecord[];
  missingChunks: string[];
  requestedChunks: number;
  uploadComplete: boolean;
}> {
  const { uid, manifest, dateFromUtc, dateToUtc, onProgress } = params;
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
          const snap = await getDoc(doc(db, 'users', uid, 'datasets', manifest.symbol, 'chunks', entry.chunkId));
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
  rawSymbol: string
): Promise<{ ok: boolean; deletedChunks: number; error?: string }> {
  const symbol = sanitizeUserDatasetSymbol(rawSymbol);
  const chunksPath = `users/${uid}/datasets/${symbol}/chunks`;
  try {
    const snap = await getDocs(query(collection(db, chunksPath), where('ownerId', '==', uid)));
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 100) {
      const batch = writeBatch(db);
      for (const d of docs.slice(i, i + 100)) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }
    await deleteDoc(doc(db, 'users', uid, 'datasets', symbol));
    return { ok: true, deletedChunks: docs.length };
  } catch (err) {
    return {
      ok: false,
      deletedChunks: 0,
      error: err instanceof Error ? err.message : `Unable to remove cloud dataset "${symbol}".`,
    };
  }
}
