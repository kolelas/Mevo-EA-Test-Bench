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
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type {
  AuthUserProfile,
  BacktestResult,
  MarketArchiveChunkRecord,
  MarketArchiveSummary,
  OptimisationSearchSummary,
  StrategyDefinition,
  TickRecord,
} from './types/quant';
import {
  compactBacktestForCloud,
  compactOptimisationForCloud,
  mergeArchiveChunkIndex,
  selectChunksForRange,
  unpackColumnarChunk,
} from './engine/tickArchive';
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

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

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

export async function fetchMarketArchiveTicksForRange(params: {
  archive: MarketArchiveSummary;
  dateFromUtc: number;
  dateToUtc: number;
  adminAccess?: boolean;
  onProgress?: (loadedChunks: number, totalChunks: number) => void;
}): Promise<TickRecord[]> {
  const { archive, dateFromUtc, dateToUtc, adminAccess = false, onProgress } = params;
  const targets = selectChunksForRange(archive.chunkIndex || [], dateFromUtc, dateToUtc);
  if (targets.length === 0) return [];

  const path = `market_archives/${archive.symbol}/chunks`;
  const allTicks: TickRecord[] = [];
  const CONCURRENCY = 6;

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const group = targets.slice(i, i + CONCURRENCY);
    const loaded = await Promise.all(
      group.map(async (entry) => {
        const chunkPath = `${path}/${entry.chunkId}`;
        try {
          const snap = await getDoc(doc(db, path, entry.chunkId));
          if (!snap.exists()) return [] as TickRecord[];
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
  return allTicks;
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

  let existingSnap;
  try {
    existingSnap = await getDoc(manifestRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, manifestPath);
  }

  const existingData = existingSnap.exists()
    ? (existingSnap.data() as MarketArchiveSummary)
    : null;
  const existingIndex = existingData?.chunkIndex || [];
  const existingChunkIds = new Set(existingIndex.map((c) => c.chunkId));

  const incomingIndex = chunks.map((c) => ({
    chunkId: c.chunkId,
    fromUtc: c.fromUtc,
    toUtc: c.toUtc,
    count: c.count,
  }));

  const merged = mergeArchiveChunkIndex(existingIndex, incomingIndex);
  const fullSummary: MarketArchiveSummary = {
    ...baseManifest,
    symbol,
    provider: baseManifest.provider.slice(0, 120),
    description: (baseManifest.description || '').slice(0, 500),
    fromUtc: merged.fromUtc || Date.now(),
    toUtc: merged.toUtc || Date.now(),
    totalTicks: merged.totalTicks,
    chunkCount: merged.chunkCount,
    chunkIndex: merged.chunkIndex,
  };

  // Master Gate: Ensure parent /market_archives/{symbol} exists before chunk writes
  try {
    if (!existingSnap.exists()) {
      await setDoc(manifestRef, {
        ...fullSummary,
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(manifestRef, {
        provider: fullSummary.provider,
        archiveSource: fullSummary.archiveSource,
        provenanceType: fullSummary.provenanceType,
        assetClass: fullSummary.assetClass,
        description: fullSummary.description,
        published: fullSummary.published,
        avgSpreadPips: fullSummary.avgSpreadPips,
        pipSize: fullSummary.pipSize,
        contractSize: fullSummary.contractSize,
        fromUtc: fullSummary.fromUtc,
        toUtc: fullSummary.toUtc,
        totalTicks: fullSummary.totalTicks,
        chunkCount: fullSummary.chunkCount,
        chunkIndex: fullSummary.chunkIndex,
        instrumentSpec: fullSummary.instrumentSpec,
        ...(fullSummary.dataQuality ? { dataQuality: fullSummary.dataQuality } : {}),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, manifestPath);
  }

  // Write chunks in batches of 40 so requests remain fast and well below payload limits
  const BATCH_SIZE = 40;
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const slice = chunks.slice(i, i + BATCH_SIZE);
    const batch = writeBatch(db);
    for (const chunk of slice) {
      const chunkRef = doc(db, 'market_archives', symbol, 'chunks', chunk.chunkId);
      const boundedSource = chunk.source.slice(0, 120);
      if (existingChunkIds.has(chunk.chunkId)) {
        batch.update(chunkRef, {
          published: chunk.published,
          source: boundedSource,
          fromUtc: chunk.fromUtc,
          toUtc: chunk.toUtc,
          count: chunk.count,
          t: chunk.t,
          b: chunk.b,
          a: chunk.a,
          v: chunk.v,
          updatedBy: uid,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(chunkRef, {
          ...chunk,
          source: boundedSource,
          updatedBy: uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        existingChunkIds.add(chunk.chunkId);
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `${manifestPath}/chunks`);
    }
  }

  return fullSummary;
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
// User-Scoped Workspaces (Strategies, Backtests, Optimisations)
// -----------------------------------------------------------------------------

export async function loadUserStrategies(uid: string): Promise<StrategyDefinition[]> {
  const path = `users/${uid}/strategies`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data() as StrategyDefinition & { ownerId?: string };
      return {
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
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveUserStrategy(uid: string, strategy: StrategyDefinition): Promise<void> {
  const path = `users/${uid}/strategies/${strategy.id}`;
  const ref = doc(db, 'users', uid, 'strategies', strategy.id);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        id: strategy.id,
        name: strategy.name.slice(0, 140),
        engine: strategy.engine,
        version: (strategy.version || '1.0').slice(0, 40),
        description: (strategy.description || '').slice(0, 600),
        code: strategy.code.slice(0, 120_000),
        params: (strategy.params || []).slice(0, 64),
        compiledValid: Boolean(strategy.compiledValid),
        diagnostics: (strategy.diagnostics || []).slice(0, 100),
        ...(typeof strategy.usesDll === 'boolean' ? { usesDll: strategy.usesDll } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name: strategy.name.slice(0, 140),
        engine: strategy.engine,
        version: (strategy.version || '1.0').slice(0, 40),
        description: (strategy.description || '').slice(0, 600),
        code: strategy.code.slice(0, 120_000),
        params: (strategy.params || []).slice(0, 64),
        compiledValid: Boolean(strategy.compiledValid),
        diagnostics: (strategy.diagnostics || []).slice(0, 100),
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
    const q = query(collection(db, path), where('ownerId', '==', uid), orderBy('updatedAt', 'desc'));
    const snap = await getDocs(q);
    return snap.docs.map((d) => (d.data() as { resultPayload: BacktestResult }).resultPayload);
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
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        id: result.id,
        strategyId: result.config.strategyId,
        strategyName: result.config.strategyName.slice(0, 140),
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
        strategyName: result.config.strategyName.slice(0, 140),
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
  const evaluatedCount = Number.isFinite(summary.totalExecuted)
    ? summary.totalExecuted
    : summary.runs?.length ?? 0;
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
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        items: items.slice(0, 200),
        updatedBy: uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        items: items.slice(0, 200),
        updatedBy: uid,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}
